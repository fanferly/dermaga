// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Editing server files in an external program.
 *
 * Each edit has its own folder:  <root>/<random>/meta.json
 *                                <root>/<random>/file/<name>     what the editor opens
 *                                <root>/<random>/sent-<random>   bytes of an upload in progress
 *
 * The rule that everything else follows: a folder is removed without asking only when the
 * local file is byte for byte what the server is known to have.
 */
const fs = require('fs');
const nodePath = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { call } = require('./files');
const { sftpRead, sftpWrite, pipeline } = require('./transfers');
const { writeJson, isObject } = require('./store');
const { safeLocalName, posix } = require('./paths');

const fsp = fs.promises;
const LARGE = 10 * 1024 * 1024;
const MAX_EDIT = 100 * 1024 * 1024;
const VERIFY_MAX = 32 * 1024 * 1024;
const hashOf = (data) => crypto.createHash('sha256').update(data).digest('hex');
const random = () => crypto.randomBytes(8).toString('hex');
const two = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
const megabytes = (bytes) => `${Math.ceil(bytes / (1024 * 1024))} MB`;
const signature = (st) => `${st.size}:${st.mtimeMs}:${st.ino}`;

const statOrNull = (sftp, path) => call(sftp, 'stat', path).catch((e) => { if (e.code === 2) return null; throw e; });

async function readRemote(sftp, path, size) {
  const handle = await call(sftp, 'open', path, 'r');
  try {
    const data = Buffer.alloc(size);
    let done = 0;
    await pipeline({}, size, async (position, length) => {
      let got = 0;
      while (got < length) {
        const n = await sftpRead(sftp, handle, data, position + got, length - got, position + got);
        if (!n) throw new Error('The file on the server changed while it was being read');
        got += n;
      }
      done += got;
    });
    return data.subarray(0, done);
  } finally {
    await call(sftp, 'close', handle).catch(() => {});
  }
}

function looksBinary(head) {
  if (head.length >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff))) return false;
  return head.includes(0);
}

function localName(remotePath) {
  const safe = safeLocalName(posix.basename(remotePath));
  if (safe.length <= 120) return safe;
  const ext = nodePath.extname(safe).slice(0, 20);
  return safe.slice(0, 120 - ext.length) + ext;
}

/* A WSL connection is the distribution and the user; it has no host or port. */
const targetKey = (t) => (t.kind === 'wsl' ? ['wsl', t.distro, t.username] : [t.host, t.port, t.username]);
const sameTarget = (a, b) => JSON.stringify(targetKey(a)) === JSON.stringify(targetKey(b));

class EditManager extends EventEmitter {
  /*
   * connect(target, tabId) resolves with an SFTP channel to that server.
   * ask(tabId, kind, data) shows a question and resolves with the answer (null: dismissed).
   * trash(path) moves to the Recycle Bin.
   */
  constructor({ root, connect, ask, trash, pollMs = 2000, stableMs = 500, largeBytes = LARGE, maxBytes = MAX_EDIT }) {
    super();
    Object.assign(this, { root, connect, ask, trash, pollMs, stableMs, largeBytes, maxBytes });
    this.edits = new Map();
    this.opening = new Map();
  }

  /* ---------- information ---------- */
  view(e) {
    return {
      id: e.id,
      tabId: e.tabId,
      name: e.name,
      server: e.meta.serverName || '',
      serverId: e.meta.target?.serverId || '',
      remotePath: e.meta.remotePath || '',
      state: e.state,
      note: e.note,
      uploadedAt: e.uploadedAt,
      canRetry: !!e.meta.remotePath && (e.state === 'not-uploaded' || e.state === 'conflict'),
    };
  }

  list() { return [...this.edits.values()].map((e) => this.view(e)); }

  _changed() { this.emit('change', this.list()); }

  _set(e, state, note = '') {
    e.state = state;
    e.note = note;
    if (!e.gone) this._changed();
  }

  file(id) {
    const e = this.edits.get(id);
    if (!e) throw new Error('This file is no longer being edited');
    return nodePath.join(e.dir, 'file', e.name);
  }

  /* Is this remote path, or something inside it, being edited on that server? */
  editing(target, path) {
    for (const e of this.edits.values()) {
      const p = e.meta.remotePath;
      if (p && sameTarget(e.meta.target, target) && (p === path || p.startsWith(`${path}/`))) return true;
    }
    return false;
  }

  _find(target, path) {
    for (const e of this.edits.values()) if (e.meta.remotePath === path && sameTarget(e.meta.target, target)) return e;
    return null;
  }

  /* ---------- opening ---------- */
  /* Resolves with {id, reused}, or null when the user declined. Opening twice reuses the copy. */
  open(request) {
    const key = JSON.stringify([targetKey(request.target), request.remotePath]);
    let running = this.opening.get(key);
    if (!running) {
      running = this._open(request).finally(() => this.opening.delete(key));
      this.opening.set(key, running);
    }
    return running;
  }

  async _open({ tabId, target, serverName, remotePath }) {
    const existing = this._find(target, remotePath);
    if (existing) {
      existing.tabId = tabId;
      this._changed();
      return { id: existing.id, reused: true };
    }
    const sftp = await this.connect(target, tabId);
    const before = await call(sftp, 'stat', remotePath);
    if ((before.mode & 0o170000) !== 0o100000) throw new Error('Only regular files can be edited');
    const name = localName(remotePath);
    if (before.size > this.maxBytes) {
      throw new Error(`"${name}" is ${megabytes(before.size)}; files over ${megabytes(this.maxBytes)} cannot be edited. Use Download instead.`);
    }
    const head = before.size ? await this._head(sftp, remotePath, Math.min(before.size, 8192)) : Buffer.alloc(0);
    const binary = looksBinary(head);
    const large = before.size > this.largeBytes;
    if ((binary || large) && (await this.ask(tabId, 'edit-open', { name, size: before.size, binary, large })) !== true) return null;

    const id = random();
    const dir = nodePath.join(this.root, id);
    try {
      await fsp.mkdir(nodePath.join(dir, 'file'), { recursive: true, mode: 0o700 });
      const data = await readRemote(sftp, remotePath, before.size);
      const after = await call(sftp, 'stat', remotePath);
      if (after.size !== before.size || after.mtime !== before.mtime) throw new Error('The file changed on the server while it was downloaded. Try again.');
      const download = nodePath.join(dir, 'download.tmp');
      await fsp.writeFile(download, data, { mode: 0o600 });
      const hash = hashOf(data);
      const meta = {
        version: 1, target, serverName, remotePath, name,
        remote: { size: before.size, mtime: before.mtime },
        baseHash: hash, safeHash: hash, sent: [], after: null,
      };
      writeJson(nodePath.join(dir, 'meta.json'), meta);
      await fsp.rename(download, nodePath.join(dir, 'file', name));
      const e = this._add(id, dir, name, meta, tabId, 'editing');
      this._watch(e);
      this._changed();
      return { id, reused: false };
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async _head(sftp, path, length) {
    const handle = await call(sftp, 'open', path, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const n = await sftpRead(sftp, handle, buffer, 0, length, 0);
      return buffer.subarray(0, n);
    } finally {
      await call(sftp, 'close', handle).catch(() => {});
    }
  }

  _add(id, dir, name, meta, tabId, state, note = '') {
    const e = { id, dir, name, meta, tabId, state, note, uploadedAt: null, declined: null, running: null, again: false, forced: false, gone: false, timer: null, watcher: null, poll: null, seen: '' };
    this.edits.set(id, e);
    return e;
  }

  _save(e) { writeJson(nodePath.join(e.dir, 'meta.json'), e.meta); }

  /* ---------- watching ---------- */
  /* The folder is watched, not the file, so "save to a temporary file and rename" is seen. */
  _watch(e) {
    const path = nodePath.join(e.dir, 'file', e.name);
    try { e.seen = signature(fs.statSync(path)); } catch { e.seen = ''; }
    try {
      e.watcher = fs.watch(nodePath.join(e.dir, 'file'), () => this._schedule(e));
      e.watcher.on('error', () => {});
    } catch { /* the poll below is enough */ }
    e.poll = setInterval(async () => {
      const st = await fsp.stat(path).catch(() => null);
      if (st && !e.gone && signature(st) !== e.seen) {
        e.seen = signature(st);
        this._schedule(e);
      }
    }, this.pollMs);
    e.poll.unref?.();
  }

  _unwatch(e) {
    clearTimeout(e.timer);
    clearInterval(e.poll);
    e.watcher?.close();
    e.timer = null;
  }

  /* Every event restarts the wait, so a save is read only after it has settled. */
  _schedule(e) {
    if (e.gone || !e.meta.remotePath) return;
    clearTimeout(e.timer);
    e.timer = setTimeout(() => { e.timer = null; this._run(e); }, this.stableMs);
  }

  /* One upload at a time per file; saves made meanwhile become a single follow-up. */
  _run(e, forced = false) {
    if (forced) { e.forced = true; e.declined = null; }
    if (e.running) { e.again = true; return e.running; }
    e.running = (async () => {
      do {
        e.again = false;
        const force = e.forced;
        e.forced = false;
        try {
          await this._sync(e, force);
        } catch (err) {
          this._set(e, 'not-uploaded', err.message || String(err));
        }
      } while (e.again && !e.gone);
    })().finally(() => { e.running = null; });
    return e.running;
  }

  /* The local file, only if it did not change while being read. One over the limit is not read. */
  async _read(e) {
    const path = nodePath.join(e.dir, 'file', e.name);
    const size = (await fsp.stat(path).catch(() => null))?.size;
    if (size > this.maxBytes) {
      throw new Error(`The local copy is ${megabytes(size)}; files over ${megabytes(this.maxBytes)} are not uploaded from the editor. Use Upload instead.`);
    }
    try {
      const before = await fsp.stat(path);
      const data = await fsp.readFile(path);
      const after = await fsp.stat(path);
      if (signature(before) !== signature(after) || data.length !== after.size) return null;
      e.seen = signature(after);
      return { data, hash: hashOf(data) };
    } catch {
      return null;
    }
  }

  _dirty(e, local) {
    return !local || local.hash !== e.meta.safeHash || e.meta.sent.length > 0;
  }

  /* Did the server file get this way through our own unfinished upload? */
  async _ourPartial(e, sftp, st) {
    if (!e.meta.sent.length) return false;
    const attempts = [];
    for (const name of e.meta.sent) {
      const sent = await fsp.readFile(nodePath.join(e.dir, name)).catch(() => null);
      if (sent && st.size <= sent.length) attempts.push(sent);
    }
    const after = e.meta.after;
    const recorded = !!after && after.size === st.size && after.mtime === st.mtime;
    if (!attempts.length && !recorded) return false;
    const remote = await readRemote(sftp, e.meta.remotePath, st.size);
    if (recorded && after.hash === hashOf(remote)) return true;
    /* Writes are sent in order, so a cut-off upload leaves the beginning of what was sent. */
    return attempts.some((sent) => sent.subarray(0, remote.length).equals(remote));
  }

  /* 'same' or how the server file differs from what we last knew. */
  async _compare(e, sftp, st) {
    if (st && (await this._ourPartial(e, sftp, st))) return 'same';
    if (!st) return 'deleted';
    const { meta } = e;
    if (st.size !== meta.remote.size || st.mtime !== meta.remote.mtime) return 'changed';
    /* The time has a resolution of one second, so look at the content too. */
    if (st.size <= VERIFY_MAX && hashOf(await readRemote(sftp, meta.remotePath, st.size)) !== meta.baseHash) return 'changed';
    return 'same';
  }

  async _sync(e, forced) {
    if (e.gone) return;
    let local = await this._read(e);
    if (!local) {
      /* Missing or still being written, for example in the middle of a rename. */
      if (forced) throw new Error('The local copy cannot be read right now. Save it again in the editor, then retry.');
      /* Locked or still growing: look again. A missing file is noticed when it comes back. */
      if (await fsp.stat(nodePath.join(e.dir, 'file', e.name)).catch(() => null)) this._schedule(e);
      return;
    }
    if (!this._dirty(e, local)) {
      if (e.state === 'not-uploaded' || e.state === 'conflict') this._set(e, e.uploadedAt ? 'uploaded' : 'editing');
      return;
    }
    if (!forced && e.declined === local.hash) return;

    const { meta } = e;
    this._set(e, 'uploading');
    const sftp = await this.connect(meta.target, e.tabId);
    let st = await statOrNull(sftp, meta.remotePath);
    let difference = await this._compare(e, sftp, st);
    while (difference !== 'same') {
      this._set(e, 'conflict', difference === 'deleted' ? 'The file is no longer on the server' : 'The file was changed on the server');
      const answer = await this.ask(e.tabId, 'edit-conflict', {
        name: e.name, path: meta.remotePath, deleted: difference === 'deleted',
        server: st && { size: st.size, mtime: st.mtime },
      });
      if (e.gone) return;
      local = (await this._read(e)) || local;
      if (answer === 'copy') { await this._saveCopy(e, sftp, local); return; }
      if (answer !== 'overwrite') {
        e.declined = local.hash;
        this._set(e, 'not-uploaded', answer === 'keep' ? 'Server version kept; your changes are only in the local copy' : 'Not decided yet');
        return;
      }
      /* Ask again if it changed once more while the question was open. */
      const now = await statOrNull(sftp, meta.remotePath);
      if ((!now && !st) || (now && st && now.size === st.size && now.mtime === st.mtime)) break;
      st = now;
      difference = st ? 'changed' : 'deleted';
    }

    local = await this._read(e);
    if (!local) { this._set(e, 'not-uploaded', 'The local copy changed while uploading'); this._schedule(e); return; }
    if (!local.data.length && (st?.size || meta.remote.size)) {
      const yes = await this.ask(e.tabId, 'edit-empty', { name: e.name, path: meta.remotePath });
      const latest = await this._read(e);
      if (yes !== true || !latest || latest.data.length) {
        e.declined = local.hash;
        this._set(e, 'not-uploaded', 'The file is empty; it was not uploaded');
        if (latest?.data.length) e.again = true;
        return;
      }
    }
    this._set(e, 'uploading');
    await this._write(e, sftp, local);
  }

  /* Overwrites in place, so the inode, owner and permissions stay. */
  async _write(e, sftp, { data, hash }) {
    const { meta } = e;
    /* Recorded before the server file is touched, so a crash leaves enough to retry. */
    const attempt = `sent-${random()}`;
    await fsp.writeFile(nodePath.join(e.dir, attempt), data, { mode: 0o600 });
    meta.sent.push(attempt);
    this._save(e);
    let handle;
    try {
      handle = await call(sftp, 'open', meta.remotePath, 'w');
    } catch (err) {
      meta.sent.pop();
      this._save(e);
      await fsp.rm(nodePath.join(e.dir, attempt), { force: true });
      throw err;
    }
    try {
      await pipeline({}, data.length, (position, length) => sftpWrite(sftp, handle, data.subarray(position, position + length), length, position));
      await call(sftp, 'close', handle);
      handle = null;
      const st = await call(sftp, 'stat', meta.remotePath);
      if (st.size !== data.length) throw new Error('Size check failed after uploading');
      meta.remote = { size: st.size, mtime: st.mtime };
    } catch (err) {
      if (handle) await call(sftp, 'close', handle).catch(() => {});
      /* While still connected, remember what was left behind. */
      try {
        const st = await call(sftp, 'stat', meta.remotePath);
        meta.after = { size: st.size, mtime: st.mtime, hash: hashOf(await readRemote(sftp, meta.remotePath, st.size)) };
        this._save(e);
      } catch { /* the connection is gone */ }
      throw new Error(`${err.message || err} (the server file may be incomplete; the local copy is safe)`);
    }
    const sent = meta.sent;
    Object.assign(meta, { baseHash: hash, safeHash: hash, sent: [], after: null });
    this._save(e);
    for (const file of sent) await fsp.rm(nodePath.join(e.dir, file), { force: true }).catch(() => {});
    e.uploadedAt = Date.now();
    e.declined = null;
    this._set(e, 'uploaded');
  }

  async _saveCopy(e, sftp, { data, hash }) {
    const target = `${e.meta.remotePath}.local-${stamp(new Date())}`;
    this._set(e, 'uploading');
    let handle = null;
    try {
      handle = await call(sftp, 'open', target, 'wx');
      await pipeline({}, data.length, (position, length) => sftpWrite(sftp, handle, data.subarray(position, position + length), length, position));
      await call(sftp, 'close', handle);
      handle = null;
      if ((await call(sftp, 'stat', target)).size !== data.length) throw new Error('Size check failed');
    } catch (err) {
      if (handle) await call(sftp, 'close', handle).catch(() => {});
      throw new Error(`Could not save the copy: ${err.message || err}`);
    }
    e.meta.safeHash = hash;
    this._save(e);
    e.declined = hash;
    this._set(e, 'uploaded', `Saved as ${posix.basename(target)}`);
    e.uploadedAt = Date.now();
    this._changed();
  }

  retry(id) {
    const e = this.edits.get(id);
    if (!e || !e.meta.remotePath) throw new Error('This file cannot be uploaded');
    return this._run(e, true);
  }

  /* ---------- closing ---------- */
  async isDirty(e) {
    /* A copy that cannot be read, or is too large to, counts as changed. */
    return this._dirty(e, await this._read(e).catch(() => null));
  }

  /* Edits with changes the server does not have (or an upload still going). */
  async unsaved(filter = () => true) {
    const out = [];
    for (const e of [...this.edits.values()].filter(filter)) {
      if (e.running || (await this.isDirty(e))) out.push(this.view(e));
    }
    return out;
  }

  async _remove(e) {
    e.gone = true;
    this._unwatch(e);
    this.edits.delete(e.id);
    await fsp.rm(e.dir, { recursive: true, force: true }).catch(() => {});
  }

  /*
   * "Stop editing". With unuploaded changes it needs discard:true, and then the copy goes to
   * the Recycle Bin, never straight to nothing.
   */
  async stop(id, discard = false) {
    const e = this.edits.get(id);
    if (!e) return { removed: true };
    if (e.running) throw new Error('This file is being uploaded. Wait for it to finish.');
    if (!(await this.isDirty(e))) {
      await this._remove(e);
      this._changed();
      return { removed: true };
    }
    if (!discard) return { removed: false, path: this.file(id) };
    this._unwatch(e);
    try {
      await this.trash(e.dir);
    } catch (err) {
      this._watch(e);
      throw new Error(`Could not move the local copy to the Recycle Bin (${err.message}). It was kept.`);
    }
    e.gone = true;
    this.edits.delete(id);
    this._changed();
    return { removed: true };
  }

  /* A tab or the app is closing: uploaded copies are removed, others stay. */
  async release(filter = () => true, wait = 3000) {
    for (const e of [...this.edits.values()].filter(filter)) {
      if (e.running) {
        let timer;
        await Promise.race([e.running, new Promise((r) => { timer = setTimeout(r, wait); })]);
        clearTimeout(timer);
      }
      if (!e.running && !(await this.isDirty(e))) await this._remove(e);
      else {
        e.tabId = null;
        if (e.state !== 'conflict') { e.state = 'not-uploaded'; e.note = e.note || 'The tab was closed'; }
      }
    }
    this._changed();
  }

  dispose() {
    for (const e of this.edits.values()) { e.gone = true; this._unwatch(e); }
    this.edits.clear();
  }

  /* Folders left by a run that ended suddenly. Returns how many need the user's attention. */
  async recover() {
    let count = 0;
    const names = await fsp.readdir(this.root).catch(() => []);
    for (const id of names) {
      const dir = nodePath.join(this.root, id);
      if (this.edits.has(id) || !(await fsp.stat(dir).catch(() => null))?.isDirectory()) continue;
      const files = await fsp.readdir(nodePath.join(dir, 'file')).catch(() => []);
      let meta = null;
      try {
        const m = JSON.parse(await fsp.readFile(nodePath.join(dir, 'meta.json'), 'utf8'));
        if (isObject(m) && isObject(m.target) && isObject(m.remote) && typeof m.remotePath === 'string' && m.remotePath.startsWith('/') &&
            typeof m.name === 'string' && m.name === safeLocalName(m.name) && Array.isArray(m.sent) && m.sent.every((s) => /^sent-[0-9a-f]+$/.test(s))) meta = m;
      } catch { /* handled below */ }
      /* Nothing was ever handed to an editor. */
      if (!files.length && !meta?.sent.length) { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); continue; }
      if (!meta) {
        this._add(id, dir, files[0], { serverName: 'Unknown server', sent: [] }, null, 'not-uploaded', 'Its record is damaged; open the local copy to recover it');
        count++;
        continue;
      }
      const e = this._add(id, dir, meta.name, meta, null, 'not-uploaded', 'Left over from the last run');
      if (!(await this.isDirty(e))) { await this._remove(e); continue; }
      this._watch(e);
      count++;
    }
    if (count) this._changed();
    return count;
  }
}

module.exports = { EditManager, looksBinary, localName, sameTarget, LARGE };
