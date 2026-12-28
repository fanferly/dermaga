// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * A terminal on this computer, through node-pty. It has the same shape as an SSH session:
 * 'data' and 'status' events, connect, write, resize, ack, close and terminalCwd.
 * It runs with the rights of the user who started the program.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createTree, statOf } = require('./ptree');
const { shellEnv } = require('./shells');
const { HIGH_WATER, LOW_WATER } = require('./flow');

/* The native module and its helper programs live outside the archive of a packaged app. */
const loadPty = () => require(require.resolve('node-pty').replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked'));

const EXIT_WAIT = 1500;
const BUSY_RECHECK = 300;
const OSC_KEEP = 4096;

/*
 * The folder a shell on Windows reports on its own (OSC 9;9 or OSC 7). Output is not to be
 * trusted, so only a folder on a drive is taken: never a network path.
 */
function parseOscCwd(text) {
  let found = null;
  const pattern = /\x1b\](?:9;9;("?)([^\x07\x1b"]*)\1|7;file:\/\/[^/\x07\x1b]*\/([^\x07\x1b]*))(?:\x07|\x1b\\)/g;
  for (let m; (m = pattern.exec(text));) {
    let value = m[2];
    if (value === undefined) { try { value = decodeURIComponent(m[3]); } catch { continue; } }
    value = value.replace(/\//g, '\\');
    if (/^[a-z]:\\[^\x00-\x1f\x7f<>:"|?*]*$/i.test(value)) found = path.win32.normalize(value);
  }
  return found;
}

/* The folder of the shell in front on Linux: a shell started from the first one counts. */
function linuxCwd(pid) {
  const link = (p) => { try { return fs.readlinkSync(`/proc/${p}/cwd`).replace(/ \(deleted\)$/, ''); } catch { return null; } };
  let found = link(pid);
  for (let p = statOf(pid)?.tpgid, n = 0; p > 1 && p !== pid && n < 20; n++) {
    const s = statOf(p);
    if (!s) break;
    if (/^(bash|sh|dash|zsh|ksh|ksh93|mksh|ash|fish|csh|tcsh)$/.test(s.comm) && link(p)) { found = link(p); break; }
    p = s.ppid;
  }
  return found && !/[\x00-\x1f\x7f]/.test(found) ? found : null;
}

class LocalSession extends EventEmitter {
  constructor({ shell, home = os.homedir(), env = process.env, platform = process.platform, pty, tree }) {
    super();
    this.shell = shell;
    this.server = { kind: 'local', name: shell.name };
    this.home = home;
    this.env = env;
    this.platform = platform;
    this.pty = null;
    this._load = pty ? () => pty : loadPty;
    this.tree = tree || createTree(platform);
    this.status = 'closed';
    this.exitCode = null;
    this.cols = 80;
    this.rows = 24;
    this.unacked = 0;
    this.paused = false;
    /* Every shell this tab has started: a closed one may have left programs behind. */
    this.runs = [];
    this._cwd = null;
  }

  setStatus(status, message = '') {
    this.status = status;
    this.emit('status', status, message);
  }

  sftp() {
    return Promise.reject(new Error('A local terminal has no server files.'));
  }

  connect() {
    if (this.pty) return;
    this.setStatus('connecting');
    let pty;
    try {
      pty = this._load().spawn(this.shell.file, this.shell.args, {
        name: 'xterm-256color', cols: this.cols, rows: this.rows, cwd: this.home, env: shellEnv(this.env, this.platform),
        ...(this.platform === 'win32' ? { useConptyDll: true } : { encoding: null }),
      });
    } catch (e) {
      this.setStatus('error', `Could not start ${this.shell.name}: ${e.message}`);
      return;
    }
    this.pty = pty;
    this.exitCode = null;
    this.unacked = 0;
    this.paused = false;
    this._osc = '';
    this._cwd = this.home;
    const run = { pid: pty.pid, started: Date.now(), stamp: this.tree.stampOf(pty.pid) };
    this.runs.push(run);
    let timer = null;
    const ended = (code, signal) => {
      clearTimeout(timer);
      if (this.pty !== pty) return;
      this.pty = null;
      this.exitCode = code ?? null;
      this._release(pty);
      this.setStatus('closed', signal ? `Process ended (signal ${signal})` : `Process ended (exit ${code ?? 'unknown'})`);
    };
    pty.onData((chunk) => {
      if (this.pty !== pty) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (this.platform === 'win32' && (this.shell.family === 'powershell' || this.shell.family === 'cmd')) this._watchFolder(data);
      this.unacked += data.length;
      if (!this.paused && this.unacked > HIGH_WATER) { this.paused = true; pty.pause(); }
      this.emit('data', data);
    });
    pty.onExit(({ exitCode, signal }) => {
      /* On Windows the output can close a moment before the exit code is known. */
      if (exitCode === undefined) setTimeout(() => ended(pty._agent?.exitCode), 200);
      else ended(exitCode, signal);
    });
    /* Also on Windows: the end of the process is reported even if the output stays open. */
    const agent = pty._agent;
    if (agent?._$onProcessExit) {
      const report = agent._$onProcessExit.bind(agent);
      agent._$onProcessExit = (code) => {
        report(code);
        timer = setTimeout(() => ended(code), EXIT_WAIT);
      };
    }
    this.setStatus('connected');
  }

  _watchFolder(data) {
    this._osc = (this._osc + data.toString('latin1')).slice(-OSC_KEEP);
    if (!this._osc.includes('\x1b]')) return;
    const found = parseOscCwd(Buffer.from(this._osc, 'latin1').toString('utf8'));
    if (found) this._cwd = found;
  }

  write(data) {
    if (!this.pty || this.status !== 'connected') return;
    try { this.pty.write(data); } catch { /* it has just ended */ }
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    try { this.pty?.resize(cols, rows); } catch { /* it has just ended */ }
  }

  ack(bytes) {
    this.unacked = Math.max(0, this.unacked - bytes);
    if (this.paused && this.unacked < LOW_WATER) {
      this.paused = false;
      try { this.pty?.resume(); } catch { /* it has just ended */ }
    }
  }

  /* {supported, path|null} or {supported:false, reason}, as for a server. */
  async terminalCwd() {
    if (this.shell.family === 'wsl') return { supported: false, reason: 'a WSL terminal cannot be followed' };
    if (!this.pty) return { supported: true, path: null };
    if (this.platform === 'linux') return { supported: true, path: linuxCwd(this.pty.pid) };
    if (this.platform === 'win32') return { supported: true, path: this._cwd };
    return { supported: false, reason: 'not available on this system' };
  }

  /* Whether closing would cut a program off. When that cannot be told, the answer is yes. */
  async busy() {
    /* Programs inside a distribution cannot be seen from Windows. */
    if (this.shell.family === 'wsl' && this.pty) return true;
    try {
      const members = async () => (await Promise.all(this.runs.map((run) => this.tree.members(run)))).flat();
      const found = await members();
      if (!found.length || this.platform !== 'linux') return found.length > 0;
      /* A login shell runs short helpers while it starts: only what stays counts. */
      await new Promise((resolve) => { setTimeout(resolve, BUSY_RECHECK); });
      const before = new Set(found.map((p) => p.pid));
      return (await members()).some((p) => before.has(p.pid));
    } catch {
      return !!this.pty;
    }
  }

  hasProcesses() {
    return this.runs.length > 0;
  }

  /* Releases the pseudo-terminal; on Windows also the thread that reads its output. */
  _release(pty) {
    try { if (this.platform === 'win32') pty.kill(); else pty.destroy(); } catch { /* already gone */ }
    try { pty._agent?._conoutSocketWorker?.dispose(); } catch { /* not there on this system */ }
  }

  /* Ends the shell and everything started in it. Resolves when that is done. */
  close() {
    if (this._closing) return this._closing;
    const pty = this.pty;
    this.pty = null;
    const runs = this.runs.slice();
    this._closing = (async () => {
      for (const run of runs) await this.tree.end(run).catch(() => {});
      if (pty) this._release(pty);
      this.runs = this.runs.filter((run) => !runs.includes(run));
      this._closing = null;
    })();
    if (this.status !== 'closed') this.setStatus('closed', 'Closed');
    return this._closing;
  }

  /* The program itself is ending: no time to wait. */
  endNow() {
    for (const run of this.runs) {
      try { this.tree.endNow(run); } catch { /* already gone */ }
    }
    if (this.pty) this._release(this.pty);
    this.pty = null;
    this.runs = [];
  }
}

module.exports = { LocalSession, parseOscCwd, linuxCwd, loadPty };
