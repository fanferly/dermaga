// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Talking to WSL through wsl.exe: the list of distributions, a connection made of the
 * pipes of "sshd -i", and installing openssh-server. wsl.exe is always started with an
 * argument array and no shell; the scripts are constants, names are separate arguments.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Duplex } = require('stream');
const { fingerprint } = require('./hostkeys');
const { isDistroName, isWslUser } = require('./store');

const script = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/\r/g, '');
const CONNECT_SCRIPT = script('wsl-connect.sh');
const INSTALL_SCRIPT = script('wsl-install.sh');
/*
 * No quote, backslash or line break, so neither Windows argument quoting nor wsl.exe has
 * anything to change. With an empty IFS and no globbing, eval gets the script unaltered.
 */
const loader = (text) => `set -f;IFS=;eval $(echo ${Buffer.from(text).toString('base64')}|base64 -d)`;

const START_TIMEOUT = 90000;
const LIST_TIMEOUT = 30000;
const INSTALL_TIMEOUT = 15 * 60000;
const KILL_AFTER = 5000;
const KEEP = 64 * 1024;
const NOT_INSTALLED = 'WSL is not installed on this computer.';

class WslError extends Error {
  constructor(message, extra) { super(message); Object.assign(this, extra); }
}

/* wsl.exe writes its own messages in UTF-16LE; text from Linux is UTF-8 and has no NUL. */
function decode(buffer) {
  const text = buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf8');
  return text.replace(/[\uFEFF\0]/g, '').replace(/\r/g, '');
}
/* Output of our scripts is UTF-8; a UTF-16 warning of wsl.exe may sit in front of it. */
const linux = (buffer) => buffer.toString('utf8').replace(/[\0\r\uFFFD]/g, '');
const brief = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('DERMAGA-')).join(' ').slice(0, 400);

const tail = (kept, chunk) => Buffer.concat([kept, chunk]).subarray(-KEEP);

function checkDistro(distro) {
  if (!isDistroName(distro)) throw new WslError('The WSL distribution name is not valid.');
}

function createWsl({ exe, startTimeout = START_TIMEOUT }) {
  function start(args) {
    return spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, cwd: os.homedir() });
  }
  const spawnError = (e) => new WslError(e.code === 'ENOENT' ? NOT_INSTALLED : `Could not start wsl.exe (${e.code || e.message})`);

  function run(args, timeout = LIST_TIMEOUT) {
    return new Promise((resolve, reject) => {
      const child = start(args);
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      const timer = setTimeout(() => { child.kill(); reject(new WslError('WSL did not answer in time.')); }, timeout);
      child.stdout.on('data', (d) => { stdout = tail(stdout, d); });
      child.stderr.on('data', (d) => { stderr = tail(stderr, d); });
      child.stdin.on('error', () => {});
      child.on('error', (e) => { clearTimeout(timer); reject(spawnError(e)); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      child.stdin.end();
    });
  }

  const names = (buffer) => decode(buffer).split('\n').map((l) => l.trim()).filter(Boolean);

  /* {distros, skipped}: Docker's own distributions are not for signing in to. */
  async function list() {
    const r = await run(['-l', '-q']);
    if (r.code !== 0) {
      const said = brief(`${decode(r.stdout)}\n${decode(r.stderr)}`);
      throw new WslError(`Could not list the WSL distributions. ${said || NOT_INSTALLED}`);
    }
    const all = names(r.stdout);
    const distros = all.filter((n) => isDistroName(n) && !/^docker-desktop/i.test(n));
    return { distros, skipped: all.length - distros.length };
  }

  /* null when that cannot be told. */
  async function running(distro) {
    try {
      const r = await run(['-l', '--running', '-q'], 10000);
      return names(r.stdout).includes(distro);
    } catch {
      return null;
    }
  }

  /* Why did wsl.exe end without running our script? */
  async function explain(distro, said) {
    let known;
    try { known = await list(); } catch (e) { return e; }
    if (!known.distros.includes(distro)) return new WslError(`The WSL distribution "${distro}" no longer exists.`);
    return new WslError(`Could not start the WSL distribution "${distro}".${said ? ` ${said}` : ' It stopped without a message.'}`);
  }

  async function defaultUser(distro) {
    checkDistro(distro);
    const r = await run(['-d', distro, '--exec', '/usr/bin/id', '-un'], startTimeout);
    const user = decode(r.stdout).trim().split('\n').pop();
    if (r.code !== 0) throw await explain(distro, brief(`${decode(r.stdout)}\n${decode(r.stderr)}`));
    if (!isWslUser(user)) throw new WslError(`Could not read the default user of "${distro}".`);
    return user;
  }

  /*
   * Starts "sshd -i" and resolves with {sock, hostKey, log, close} once it is ready.
   * sock carries the SSH bytes; hostKey is the fingerprint the script reported.
   */
  function open({ distro, user, publicKey, signal }) {
    checkDistro(distro);
    if (!isWslUser(user)) throw new WslError('The WSL user name is not valid.');
    const [type, key] = publicKey.split(' ');
    return new Promise((resolve, reject) => {
      const child = start(['-d', distro, '-u', 'root', '--exec', '/bin/sh', '-c', loader(CONNECT_SCRIPT), 'sh', user, type, key]);
      let early = [];
      let earlySize = 0;
      let stderr = Buffer.alloc(0);
      let sock = null;
      let settled = false;
      let exited = false;
      let killer = null;
      const close = () => {
        if (!child.stdin.writableEnded) child.stdin.end();
        child.stdout.resume();
        if (!exited && !killer) {
          killer = setTimeout(() => child.kill(), KILL_AFTER);
          killer.unref?.();
        }
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        close();
        reject(error);
      };
      const abort = () => fail(new WslError('Connection cancelled', { cancelled: true }));
      const timer = setTimeout(() => fail(new WslError(`The WSL distribution "${distro}" did not start in time.`)), startTimeout);

      /* Anything before the SSH greeting is a message of wsl.exe, not part of the connection. */
      let greeted = false;
      let lead = Buffer.alloc(0);
      const feed = (chunk) => {
        if (!greeted) {
          lead = tail(lead, chunk);
          const at = lead.indexOf('SSH-');
          if (at < 0) return true;
          greeted = true;
          chunk = lead.subarray(at);
          lead = null;
        }
        return sock.push(chunk);
      };
      const ready = (hostLine) => {
        const blob = Buffer.from(hostLine.split(' ')[1] || '', 'base64');
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        sock = new Duplex({
          allowHalfOpen: false,
          read() { child.stdout.resume(); },
          write(chunk, _encoding, callback) { child.stdin.write(chunk, callback); },
          final(callback) { close(); callback(); },
          destroy(error, callback) { close(); callback(error); },
        });
        for (const chunk of early) feed(chunk);
        early = null;
        if (child.stdout.readableEnded) sock.push(null);
        resolve({ sock, hostKey: fingerprint(blob), log: () => brief(linux(stderr)), close });
      };

      child.on('error', (e) => { exited = true; fail(spawnError(e)); });
      child.stdin.on('error', () => {});
      child.stdout.on('data', (chunk) => {
        if (sock) {
          if (!sock.destroyed && !feed(chunk)) child.stdout.pause();
        } else if (!settled && (earlySize += chunk.length) <= KEEP) early.push(chunk);
      });
      child.stdout.on('end', () => { if (sock && !sock.destroyed) sock.push(null); });
      child.stderr.on('data', (chunk) => {
        stderr = tail(stderr, chunk);
        if (settled) return;
        /* The markers are ASCII, so they are found whatever wsl.exe wrote around them. */
        const found = /DERMAGA-READY (ssh-ed25519 [A-Za-z0-9+/=]+)[^\n]*\n/.exec(stderr.toString('latin1'));
        if (found) ready(found[1]);
      });
      child.on('close', (code) => {
        exited = true;
        clearTimeout(killer);
        if (settled) return;
        const said = stderr.toString('latin1');
        const marker = /DERMAGA-ERR ([a-z]+)([^\n]*)/.exec(said);
        if (marker) {
          const [, reason, rest] = marker;
          const [osId = '', ...like] = rest.trim().split(/\s+/);
          const messages = {
            nouser: `The user "${user}" does not exist in "${distro}".`,
            notroot: `Could not become root in "${distro}".`,
            tmp: `Could not create a temporary folder in /run of "${distro}".`,
            keygen: `Could not make a host key in "${distro}".`,
            config: `The SSH server in "${distro}" rejected its settings. ${brief(linux(stderr))}`,
            nosshd: `openssh-server is not installed in "${distro}".`,
          };
          fail(new WslError(messages[reason] || `WSL setup failed (${reason}).`, { reason, osId, like }));
          return;
        }
        const output = `${decode(stderr)}\n${decode(Buffer.concat(early))}`;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        explain(distro, brief(output) || (code ? `wsl.exe ended with code ${code}.` : '')).then(reject, reject);
      });
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort);
    });
  }

  /* One installation per distribution; every tab that waits for it sees the same output. */
  const installs = new Map();
  function install(distro, onOutput) {
    checkDistro(distro);
    let job = installs.get(distro);
    if (!job) {
      const listeners = new Set();
      job = { listeners };
      job.done = new Promise((resolve, reject) => {
        const child = start(['-d', distro, '-u', 'root', '--exec', '/bin/sh', '-c', loader(INSTALL_SCRIPT), 'sh']);
        let said = Buffer.alloc(0);
        const timer = setTimeout(() => { child.kill(); reject(new WslError('The installation took too long. Check the distribution before trying again.')); }, INSTALL_TIMEOUT);
        const output = (chunk) => {
          said = tail(said, chunk);
          for (const listener of listeners) listener(chunk);
        };
        child.stdin.on('error', () => {});
        child.stdout.on('data', output);
        child.stderr.on('data', output);
        child.on('error', (e) => { clearTimeout(timer); reject(spawnError(e)); });
        child.on('close', (code) => {
          clearTimeout(timer);
          const text = said.toString('latin1');
          const warning = text.includes('DERMAGA-WARN ssh-on');
          if (text.includes('DERMAGA-DONE')) return resolve({ warning });
          if (/DERMAGA-ERR noapt/.test(text)) return reject(new WslError(`"${distro}" has no apt-get. Install the package openssh-server there, then press Reconnect.`));
          const status = /DERMAGA-ERR install (\d+)/.exec(text)?.[1] ?? code;
          const lines = linux(said).split('\n');
          const errors = [...new Set(lines.filter((l) => /^(E:|W:|Err)/.test(l)))].slice(-3);
          const reason = errors.join(' ') || brief(lines.slice(-4).join('\n'));
          return reject(new WslError(`Installing openssh-server failed (code ${status}). ${reason.slice(0, 300)}`));
        });
        child.stdin.end();
      }).finally(() => installs.delete(distro));
      installs.set(distro, job);
    }
    job.listeners.add(onOutput);
    return { done: job.done, stop: () => job.listeners.delete(onOutput) };
  }

  return { exe, list, running, defaultUser, open, install };
}

/* The real program by its full path, never by a search of PATH. */
const systemWsl = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');

module.exports = { createWsl, systemWsl, decode, loader, WslError, CONNECT_SCRIPT, INSTALL_SCRIPT };
