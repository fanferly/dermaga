// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Client, utils } = require('ssh2');
const constants = require('ssh2/lib/protocol/constants.js');
const { fingerprint, keyType } = require('./hostkeys');
const { CWD_COMMAND, parseCwd, unknown, unsupported } = require('./cwd');
const { HIGH_WATER, LOW_WATER } = require('./flow');
const { isNetworkPath, networkHost, startCdCommand } = require('./paths');

const CONNECT_TIMEOUT = 20000;
const CWD_TIMEOUT = 3000;
const CWD_MAX_OUTPUT = 16 * 1024;
const EXEC_MAX_OUTPUT = 16 * 1024;
const CANCEL_WAIT = 3000;
/* The "cd" for the start folder waits until the shell has been quiet this long, but not for ever. */
const START_QUIET = 300;
const START_LATEST = 3000;
/* What the terminal answers by itself, which is not the user typing. */
const TERMINAL_REPLY = /^(?:\x1b(?:\[[?>]?[\d;]*[cRn]|\[[IO]|\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\))+$/;
/* Limits on the sign-in questions of a server, per connection. */
const MAX_PROMPTS = 10;
const MAX_ROUNDS = 10;
/* Control characters except tab and new line, and the ones that reorder text. */
const UNSAFE_TEXT = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const serverText = (value, max) => Array.from(String(value || '').replace(UNSAFE_TEXT, '')).slice(0, max).join('');
const PPK_HINT = 'This PuTTY key format is not supported. Open it in PuTTYgen, then Conversions > Export OpenSSH key, and select the exported file.';
const LEGACY = {
  kex: ['diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1'],
  serverHostKey: ['ssh-rsa'],
  cipher: ['aes128-cbc', 'aes192-cbc', 'aes256-cbc'],
  hmac: ['hmac-sha1'],
};

class Cancelled extends Error {
  constructor(message = 'Connection cancelled') { super(message); this.cancelled = true; }
}

/* Offer the previously trusted key type first; legacy algorithms are only ever added. */
function algorithms(server, known) {
  const out = {};
  if (server.legacyAlgorithms) for (const [k, v] of Object.entries(LEGACY)) out[k] = { append: v };
  if (known) {
    const preferred = known.type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [known.type];
    const base = [...constants.DEFAULT_SERVER_HOST_KEY];
    if (server.legacyAlgorithms && !base.includes('ssh-rsa')) base.push('ssh-rsa');
    const first = preferred.filter((a) => constants.SUPPORTED_SERVER_HOST_KEY.includes(a));
    out.serverHostKey = [...first, ...base.filter((a) => !first.includes(a))];
  }
  return Object.keys(out).length ? out : undefined;
}

function describeError(err, server) {
  const msg = String(err && err.message || err);
  if (/no matching|handshake failed/i.test(msg) && !server.legacyAlgorithms && server.kind !== 'wsl') {
    return `${msg}. This may be an old server: try "Allow old, weaker encryption" in its settings.`;
  }
  const codes = {
    ECONNREFUSED: 'Connection refused',
    ENOTFOUND: 'Host not found',
    EHOSTUNREACH: 'Host unreachable',
    ENETUNREACH: 'Network unreachable',
    ETIMEDOUT: 'Connection timed out',
    ECONNRESET: 'Connection reset by the server',
  };
  return codes[err && err.code] || msg;
}

class Session extends EventEmitter {
  /*
   * prompt(kind, data) resolves with the user's answer, or null when cancelled.
   * networkKeys {has(path), add(path)} remembers the key files on other computers the user allowed.
   */
  constructor({ server, prompt, hostkeys, secrets, wsl = null, networkKeys = new Set(), platform = process.platform }) {
    super();
    this.networkKeys = networkKeys;
    this.platform = platform;
    this.server = { ...server };
    this.prompt = prompt;
    this.hostkeys = hostkeys;
    this.secrets = secrets;
    this.wsl = wsl;
    this._link = null;
    this._opening = null;
    this.status = 'closed';
    this.cols = 80;
    this.rows = 24;
    this.client = null;
    this.stream = null;
    this.unacked = 0;
    this.paused = false;
    this.generation = 0;
    this._sftp = null;
    this._cwdRunning = null;
    this._cwdNext = null;
    this._cwdReason = '';
    this._canExec = null;
  }

  setStatus(status, message = '') {
    this.status = status;
    this.emit('status', status, message);
  }

  async connect() {
    if (this.status === 'connecting' || this.status === 'connected') return;
    const generation = ++this.generation;
    this.setStatus('connecting');
    try {
      await this._signIn(generation);
      await this._openShell(generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this._drop();
      this.setStatus(err.cancelled ? 'closed' : 'error', describeError(err, this.server));
    }
  }

  async _signIn(generation) {
    const alive = () => { if (generation !== this.generation) throw new Cancelled(); };
    if (this.server.kind === 'wsl') return this._connectWsl(generation, alive);
    const creds = await this._credentials();
    alive();
    for (;;) {
      try {
        await this._attempt(creds, generation);
        break;
      } catch (err) {
        alive();
        if (!err.authFailed || creds.key) throw err;
        /* A test of the form says that the given password is wrong rather than asking again. */
        if (this.askAgain === false) throw err;
        const answer = await this.prompt('password', this._who({ failed: true, canRemember: this._canRemember() }));
        alive();
        if (!answer) throw new Cancelled('Authentication failed');
        creds.password = answer.value;
        creds.remember = answer.remember ? 'password' : null;
      }
    }
    alive();
    if (creds.remember === 'password') this.secrets.set(this.server.id, 'password', creds.password);
    if (creds.remember === 'passphrase') this.secrets.set(this.server.id, 'passphrase', creds.passphrase);
    return undefined;
  }

  /*
   * Signs in without a shell, for a test or for looking around: sftp() then works. Rejects
   * with what would be shown under the terminal; close() ends it at any time.
   */
  async signIn() {
    const generation = ++this.generation;
    this.status = 'connecting';
    try {
      await this._signIn(generation);
      if (generation !== this.generation) throw new Cancelled();
      this.status = 'connected';
    } catch (err) {
      if (generation === this.generation) this.close();
      throw Object.assign(new Error(describeError(err, this.server)), { cancelled: !!err.cancelled });
    }
  }

  _who(extra) {
    const { name, host, port, distro } = this.server;
    return { name, host, port, distro, username: this.username, ...extra };
  }

  _canRemember() {
    return this.server.auth !== 'ask' && this.secrets.available();
  }

  async _credentials() {
    const s = this.server;
    this.username = s.username;
    if (!this.username) {
      const answer = await this.prompt('username', this._who({}));
      if (!answer || !answer.value) throw new Cancelled();
      this.username = answer.value;
    }
    if (s.auth === 'key') return this._loadKey();
    const saved = s.auth === 'password' ? this.secrets.get(s.id, 'password') : null;
    if (saved !== null) return { password: saved };
    const answer = await this.prompt('password', this._who({ canRemember: this._canRemember() }));
    if (!answer) throw new Cancelled();
    return { password: answer.value, remember: answer.remember ? 'password' : null };
  }

  async _loadKey() {
    const file = this.server.keyPath.replace(/^~(?=$|[\\/])/, os.homedir());
    /* Asked before the file system sees the path: looking at it already contacts that computer. */
    if (isNetworkPath(file, this.platform) && !this.networkKeys.has(file)) {
      const allowed = await this.prompt('network-key', this._who({ computer: networkHost(file), path: file }));
      if (allowed !== true) throw new Cancelled('The key file on another computer was not opened');
      this.networkKeys.add(file);
    }
    let data;
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('not a key file');
      data = await fs.promises.readFile(file);
    } catch (e) {
      throw new Error(`Cannot read key file "${path.basename(file)}" (${e.code || e.message})`);
    }
    const head = data.toString('latin1', 0, 80);
    if (/^PuTTY-User-Key-File-/.test(head) && !/^PuTTY-User-Key-File-2: ssh-(rsa|dss)\r?\n/.test(head)) throw new Error(PPK_HINT);
    let passphrase = this.secrets.get(this.server.id, 'passphrase') ?? undefined;
    let parsed = utils.parseKey(data, passphrase);
    let remember = null;
    let asked = false;
    const encrypted = () => {
      const bare = utils.parseKey(data);
      return bare instanceof Error && /passphrase/i.test(bare.message);
    };
    while (parsed instanceof Error) {
      if (!encrypted()) throw new Error(`Cannot use this key file: ${parsed.message}`);
      const answer = await this.prompt('passphrase', this._who({ failed: asked, keyName: path.basename(file), canRemember: this.secrets.available() }));
      if (!answer) throw new Cancelled();
      asked = true;
      passphrase = answer.value;
      remember = answer.remember ? 'passphrase' : null;
      parsed = utils.parseKey(data, passphrase || undefined);
    }
    return { key: Array.isArray(parsed) ? parsed[0] : parsed, passphrase, remember };
  }

  _attempt(creds, generation) {
    const server = this.server;
    const username = this.username;
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;
      let settled = false;
      let failure = null;
      let timer = null;
      let waiting = 0;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => done(new Error('Connection timed out')), CONNECT_TIMEOUT);
      };
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { client.end(); client.destroy(); reject(err); } else resolve();
      };
      /* The connect timer does not run while the user is reading a dialog. */
      const ask = async (kind, data) => {
        waiting++;
        clearTimeout(timer);
        try { return await this.prompt(kind, data); } finally { if (--waiting === 0 && !settled) arm(); }
      };
      const stale = () => settled || generation !== this.generation;

      const hostVerifier = (key, verify) => {
        const type = keyType(key);
        const fp = fingerprint(key);
        const known = this.hostkeys.get(server.host, server.port);
        if (known && known.fingerprint === fp) return verify(true);
        if (known) {
          failure = new Error('Host key has CHANGED. Connection refused.');
          this.prompt('hostkey-changed', this._who({ type, fingerprint: fp, oldType: known.type, oldFingerprint: known.fingerprint }))
            .then((answer) => { if (answer && answer.remove === true) this.hostkeys.remove(server.host, server.port); });
          return verify(false);
        }
        ask('hostkey', this._who({ type, fingerprint: fp })).then((trusted) => {
          if (stale()) return;
          if (trusted === true) {
            this.hostkeys.set(server.host, server.port, type, fp);
            verify(true);
          } else {
            failure = new Cancelled('Host key was not trusted');
            verify(false);
          }
        });
        return undefined;
      };

      const tried = new Set();
      let autoFilled = false;
      let rounds = 0;
      const refuse = (message) => { failure = new Error(message); done(failure); };
      const keyboard = async (name, instructions, lang, prompts, finish) => {
        if (stale()) return;
        if (++rounds > MAX_ROUNDS) return refuse(`The server asked for answers more than ${MAX_ROUNDS} times, so the connection was stopped`);
        if (prompts.length > MAX_PROMPTS) return refuse(`The server asked ${prompts.length} questions at once (at most ${MAX_PROMPTS} are accepted), so the connection was stopped`);
        const only = prompts.length === 1 ? prompts[0] : null;
        if (only && !only.echo && !autoFilled && creds.password !== undefined &&
            /password/i.test(only.prompt) && !/one[- ]?time|otp|code|token|new password/i.test(only.prompt)) {
          autoFilled = true;
          return finish([creds.password]);
        }
        const answers = await ask('keyboard', this._who({
          title: serverText(name, 200),
          instructions: serverText(instructions, 2000),
          prompts: prompts.map((p) => ({ prompt: serverText(p.prompt, 300), echo: !!p.echo })),
        }));
        if (stale()) return;
        if (!answers) return done(new Cancelled());
        return finish(answers.slice(0, prompts.length));
      };

      const authHandler = (left, partial) => {
        if (left === null) return { type: 'none', username };
        const use = (type) => left.includes(type) && !tried.has(type) && tried.add(type);
        if (creds.key && use('publickey')) return { type: 'publickey', username, key: creds.key };
        if (creds.password !== undefined && use('password')) {
          return { type: 'password', username, password: creds.password };
        }
        /* One password attempt per connection, unless the server asks for a further step. */
        if ((partial || !tried.has('password')) && (partial || !creds.key) && use('keyboard-interactive')) {
          return { type: 'keyboard-interactive', username, prompt: keyboard };
        }
        return false;
      };

      client.on('ready', () => done());
      client.on('error', (err) => {
        if (failure) return done(failure);
        if (err.level === 'client-authentication') {
          const e = new Error(creds.key ? 'The server rejected this key' : 'Authentication failed');
          e.authFailed = true;
          return done(e);
        }
        this._lastError = describeError(err, server);
        return done(err);
      });
      client.on('close', () => {
        done(failure || new Error('The server closed the connection'));
        if (this.client === client && this.status === 'connected') this._ended(this._lastError || 'Connection lost');
      });

      this._lastError = '';
      try {
        arm();
        client.connect({
          host: server.host,
          port: server.port,
          username,
          hostVerifier,
          authHandler,
          readyTimeout: 0,
          keepaliveInterval: 20000,
          keepaliveCountMax: 3,
          algorithms: algorithms(server, this.hostkeys.get(server.host, server.port)),
        });
      } catch (err) {
        done(err);
      }
    });
  }

  /* Text of this app in the terminal, before there is a shell. */
  _say(text) {
    this.emit('data', Buffer.from(text.replace(/\r?\n/g, '\r\n')));
  }

  async _connectWsl(generation, alive) {
    const { distro } = this.server;
    if (!this.wsl) throw new Error('WSL connections only work on Windows.');
    this.username = this.server.username || await this.wsl.defaultUser(distro);
    alive();
    /* Made for this connection only; the private key never leaves memory. */
    const keys = utils.generateKeyPairSync('ed25519');
    const abort = new AbortController();
    this._opening = abort;
    const open = () => this.wsl.open({ distro, user: this.username, publicKey: keys.public, signal: abort.signal });
    let link;
    try {
      link = await open();
    } catch (err) {
      alive();
      if (err.reason !== 'nosshd') throw err;
      await this._installSshd(err, alive);
      link = await open();
    }
    if (generation !== this.generation) { link.close(); throw new Cancelled(); }
    this._link = link;
    this.setStatus('connecting');
    await this._attemptWsl(link, keys.private);
  }

  async _installSshd(missing, alive) {
    const { distro } = this.server;
    const family = [missing.osId, ...missing.like];
    if (!family.includes('debian') && !family.includes('ubuntu')) {
      const name = family.includes('arch') ? 'openssh' : 'openssh-server';
      throw new Error(`openssh-server is not installed in "${distro}". Install the package "${name}" with the distribution's package manager, then press Reconnect.`);
    }
    if (this.noInstall) throw new Error(`openssh-server is not installed in "${distro}". Connect to it once to install it.`);
    const agreed = await this.prompt('wsl-install', this._who({}));
    alive();
    if (agreed !== true) throw new Cancelled(`openssh-server is not installed in "${distro}". Nothing was changed.`);
    this.setStatus('connecting', `Installing openssh-server in ${distro}…`);
    this._say(`Installing openssh-server in ${distro}\n`);
    const job = this.wsl.install(distro, (chunk) => this._say(chunk.toString('utf8').replace(/^DERMAGA-.*\n?/gm, '')));
    this._installJob = job;
    try {
      const { warning } = await job.done;
      alive();
      if (warning) this._say('\nWarning: the new ssh service could not be switched off. It may be listening on a network port.\n');
      this._say('\nopenssh-server is installed.\n\n');
    } finally {
      job.stop();
    }
  }

  _attemptWsl(link, privateKey) {
    const username = this.username;
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;
      let settled = false;
      let mismatch = false;
      const timer = setTimeout(() => done(new Error('Connection timed out')), CONNECT_TIMEOUT);
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { client.end(); client.destroy(); link.close(); reject(err); } else resolve();
      };
      const refused = () => {
        if (mismatch) return new Error('The host key does not match the one made for this connection. Connection refused.');
        const said = link.log();
        return said ? `The SSH server in WSL ended the connection: ${said}` : 'The SSH server in WSL ended the connection';
      };
      const failure = () => { const r = refused(); return r instanceof Error ? r : new Error(r); };
      let offered = false;
      client.on('ready', () => done());
      client.on('error', (err) => {
        this._lastError = describeError(err, this.server);
        done(failure());
      });
      client.on('close', () => {
        done(failure());
        if (this.client === client && this.status === 'connected') this._ended(this._lastError || 'Connection lost');
      });
      this._lastError = '';
      try {
        client.connect({
          sock: link.sock,
          username,
          /* Only the key the script has just made; nothing is remembered. */
          hostVerifier: (key) => { mismatch = fingerprint(key) !== link.hostKey; return !mismatch; },
          authHandler: () => {
            if (offered) return false;
            offered = true;
            return { type: 'publickey', username, key: privateKey };
          },
          readyTimeout: 0,
          keepaliveInterval: 20000,
          keepaliveCountMax: 3,
        });
      } catch (err) {
        done(err);
      }
    });
  }

  _openShell(generation) {
    return new Promise((resolve, reject) => {
      this.client.shell({ term: 'xterm-256color', cols: this.cols, rows: this.rows }, (err, stream) => {
        if (err) return reject(new Error(`Could not open a shell: ${err.message}`));
        if (generation !== this.generation) return reject(new Cancelled());
        this.stream = stream;
        this.unacked = 0;
        this.paused = false;
        let exitNote = 'Connection lost';
        const onData = (chunk) => {
          this.unacked += chunk.length;
          this.emit('data', chunk);
          if (!this.paused && this.unacked > HIGH_WATER) {
            this.paused = true;
            stream.pause();
            stream.stderr.pause();
          }
        };
        stream.on('data', onData);
        stream.stderr.on('data', onData);
        stream.on('error', () => {});
        stream.on('exit', (code, signal) => { exitNote = signal ? `Session ended (${signal})` : `Session ended (exit ${code})`; });
        stream.on('close', () => { if (this.stream === stream) this._ended(exitNote); });
        this.setStatus('connected');
        this._startFolder(stream);
        return resolve();
      });
    });
  }

  /* Types the "cd" for the start folder into a new shell, unless the user got there first. */
  _startFolder(stream) {
    const { startInTerminal, startDir } = this.server;
    this._typed = false;
    if (!startInTerminal || !startDir) return;
    let command;
    try {
      command = startCdCommand(startDir);
    } catch (e) {
      this._say(`The terminal did not go to the start folder: ${e.message}\n`);
      return;
    }
    let quiet = null;
    const send = () => {
      done();
      if (this.stream === stream && !this._typed) stream.write(command);
    };
    const heard = () => { clearTimeout(quiet); quiet = setTimeout(send, START_QUIET); };
    const latest = setTimeout(send, START_LATEST);
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(latest);
      stream.removeListener('data', heard);
      stream.removeListener('close', done);
    };
    stream.on('data', heard);
    stream.on('close', done);
  }

  _ended(message) {
    const generation = ++this.generation;
    this._drop();
    this.setStatus('closed', message);
    if (this.server.kind !== 'wsl' || !this.wsl || !/^(Connection lost|read |write )/.test(message)) return;
    const { distro } = this.server;
    this.wsl.running(distro).then((running) => {
      if (running === false && generation === this.generation && this.status === 'closed') {
        this.setStatus('closed', `The WSL distribution "${distro}" stopped. Press Reconnect to start it again.`);
      }
    });
  }

  _drop() {
    const client = this.client;
    const link = this._link;
    this._opening?.abort();
    this._opening = null;
    this._link = null;
    this._installJob?.stop();
    this._installJob = null;
    this.client = null;
    this.stream = null;
    this._sftp = null;
    this._cwdReason = '';
    this._canExec = null;
    if (client) {
      client.end();
      setTimeout(() => client.destroy(), 2000).unref?.();
    }
    /* Closing its input ends "sshd -i", which removes its temporary folder. */
    link?.close();
  }

  write(data) {
    if (this.stream && this.status === 'connected') {
      if (!this._typed && !TERMINAL_REPLY.test(String(data))) this._typed = true;
      this.stream.write(data);
    }
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    if (this.stream) this.stream.setWindow(rows, cols, 0, 0);
  }

  /* The window reports how many bytes the terminal has processed. */
  ack(bytes) {
    this.unacked = Math.max(0, this.unacked - bytes);
    if (this.paused && this.unacked < LOW_WATER && this.stream) {
      this.paused = false;
      this.stream.resume();
      this.stream.stderr.resume();
    }
  }

  /* Opened on first use, on the same SSH connection. A failure leaves the terminal alone. */
  sftp() {
    if (this.status !== 'connected' || !this.client) return Promise.reject(new Error('Not connected'));
    if (this._sftp) return this._sftp;
    const client = this.client;
    const opening = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The server did not answer the file transfer request')), CONNECT_TIMEOUT);
      client.sftp((err, sftp) => {
        clearTimeout(timer);
        if (err) return reject(new Error(`File access (SFTP) is not available: ${err.message}`));
        sftp.on('error', () => {});
        sftp.on('close', () => { if (this._sftp === opening) this._sftp = null; });
        return resolve(sftp);
      });
    });
    this._sftp = opening;
    opening.catch(() => { if (this._sftp === opening) this._sftp = null; });
    return opening;
  }

  /*
   * The folder of the terminal's shell: {supported, path|null} or {supported:false, reason}.
   * One query runs at a time; calls made meanwhile share a single follow-up.
   */
  terminalCwd() {
    if (this._cwdRunning) {
      this._cwdNext ||= this._cwdRunning.then(() => { this._cwdNext = null; return this.terminalCwd(); });
      return this._cwdNext;
    }
    const running = this._queryCwd().finally(() => { this._cwdRunning = null; });
    this._cwdRunning = running;
    return running;
  }

  _queryCwd() {
    const client = this.client;
    if (this.status !== 'connected' || !client) return Promise.resolve(unknown());
    if (this._cwdReason) return Promise.resolve(unsupported(this._cwdReason));
    return new Promise((resolve) => {
      let channel = null;
      let done = false;
      let size = 0;
      const chunks = [];
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        channel?.close();
        /* An answer from a connection that has ended says nothing about the server. */
        if (this.client !== client) return resolve(unknown());
        if (!result.supported) this._cwdReason = result.reason;
        return resolve(result);
      };
      const timer = setTimeout(() => finish(unknown()), CWD_TIMEOUT);
      try {
        client.exec(CWD_COMMAND, (err, stream) => {
          if (done) return stream?.close();
          if (err) return finish(unsupported('the server refused to run the folder query'));
          channel = stream;
          stream.on('error', () => {});
          stream.stderr.resume();
          stream.on('data', (chunk) => {
            size += chunk.length;
            if (size > CWD_MAX_OUTPUT) finish(unsupported('the server did not answer the folder query'));
            else chunks.push(chunk);
          });
          stream.on('close', () => finish(parseCwd(Buffer.concat(chunks))));
          return stream.end();
        });
      } catch {
        finish(unknown());
      }
    });
  }

  /*
   * Input stays open unless closeInput: ssh2 drops a signal once input has been closed.
   * Run one command without a terminal. Resolves with {code, signal, stdout, stderr}, or
   * {cancelled, stillRunning} after abort. Rejects with .refused when the server says no.
   */
  exec(command, signal, { closeInput = false } = {}) {
    const client = this.client;
    if (this.status !== 'connected' || !client) return Promise.reject(new Error('Not connected'));
    if (signal?.aborted) return Promise.resolve({ cancelled: true, stillRunning: false });
    return new Promise((resolve, reject) => {
      let channel = null;
      let done = false;
      let exit = null;
      let timer = null;
      const out = { stdout: [], stderr: [] };
      const size = { stdout: 0, stderr: 0 };
      const collect = (key) => (chunk) => {
        if (size[key] < EXEC_MAX_OUTPUT) out[key].push(chunk);
        size[key] += chunk.length;
      };
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.removeListener('close', lost);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      const lost = () => finish(new Error('Connection lost while the server was working'));
      /* The request is already on its way, so a channel that opens later is signalled too. */
      const terminate = () => { try { channel?.signal('TERM'); } catch { /* already gone */ } };
      const abort = () => {
        terminate();
        clearTimeout(timer);
        timer = setTimeout(() => { channel?.close(); finish(null, { cancelled: true, stillRunning: true }); }, CANCEL_WAIT);
      };
      client.once('close', lost);
      signal?.addEventListener('abort', abort);
      const refused = (message) => Object.assign(new Error(`The server refused to run the command${message ? `: ${message}` : ''}`), { refused: true });
      try {
        client.exec(command, (err, stream) => {
          if (done) return stream?.close();
          if (err) return finish(refused(err.message));
          channel = stream;
          stream.on('error', () => {});
          if (signal?.aborted) terminate();
          stream.on('data', collect('stdout'));
          stream.stderr.on('data', collect('stderr'));
          stream.on('exit', (code, sig) => { exit = { code, signal: sig }; });
          const result = () => finish(null, { code: null, signal: null, ...exit, stdout: Buffer.concat(out.stdout).toString(), stderr: Buffer.concat(out.stderr).toString() });
          stream.on('close', () => {
            if (signal?.aborted) return finish(null, { cancelled: true, stillRunning: false });
            if (exit) return result();
            /* No exit status: give a lost connection a moment to show itself. */
            timer = setTimeout(result, 500);
            return undefined;
          });
          if (closeInput) stream.end();
          return undefined;
        });
      } catch (e) {
        finish(refused(e.message));
      }
    });
  }

  /* Whether commands really run: a forced command may accept the request and do nothing. */
  async canExec() {
    if (this._canExec === null) {
      try {
        const result = await this.exec('printf DERMAGA-OK', AbortSignal.timeout(CONNECT_TIMEOUT), { closeInput: true });
        this._canExec = !result.cancelled && result.stdout.endsWith('DERMAGA-OK');
      } catch (e) {
        if (!e.refused) throw e;
        this._canExec = false;
      }
    }
    return this._canExec;
  }

  close() {
    this.generation++;
    this._drop();
    if (this.status !== 'closed') this.setStatus('closed', 'Disconnected');
  }
}

module.exports = { Session, algorithms, describeError, PPK_HINT, HIGH_WATER, LOW_WATER };
