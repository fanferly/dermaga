// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const fs = require('fs');
const nodePath = require('path');
const { EventEmitter } = require('events');
const { call, exists, readEntries, explain, isDirMode, isLinkMode } = require('./files');
const { safeLocalName, insideDir, joinRemote, isEntryName, posix } = require('./paths');

const CHUNK = 32768;
const PARALLEL = 32;
const UPDATE_MS = 200;
const SPEED_WINDOW = 3000;
const fsp = fs.promises;

class Stopped extends Error {}

/* Bytes per second over about the last three seconds. Call it with the bytes done so far. */
function speedMeter(now = Date.now) {
  const samples = [[now(), 0]];
  return (done) => {
    const time = now();
    while (samples.length > 1 && time - samples[1][0] >= SPEED_WINDOW) samples.shift();
    if (time - samples[samples.length - 1][0] >= 100) samples.push([time, done]);
    const [since, had] = samples[0];
    return (done - had) / Math.max(0.2, (time - since) / 1000);
  };
}

const localStat = (p) => fsp.lstat(p).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });

function reason(err, job) {
  const local = { ENOSPC: 'Disk full', EACCES: 'Permission denied', EPERM: 'Permission denied', ENOENT: 'File or folder not found', EISDIR: 'A folder has this name' };
  if (typeof err.code === 'string' && local[err.code]) return local[err.code];
  if (err.code === 4 && job.dir === 'up') return 'The server reported a failure (disk full or quota exceeded?)';
  return err.message || String(err);
}

/* Run at most PARALLEL chunk requests at a time until the end of the file. */
function pipeline(job, size, moveChunk) {
  return new Promise((resolve, reject) => {
    let offset = 0;
    let inflight = 0;
    let failure = null;
    const pump = () => {
      if (job.stop && !failure) failure = new Stopped();
      if (inflight === 0 && (failure || offset >= size)) return failure ? reject(failure) : resolve();
      while (!failure && inflight < PARALLEL && offset < size) {
        const position = offset;
        const length = Math.min(CHUNK, size - position);
        offset += length;
        inflight++;
        moveChunk(position, length).catch((e) => { failure = failure || e; }).finally(() => { inflight--; pump(); });
      }
      return undefined;
    };
    pump();
  });
}

function sftpRead(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.read(handle, buffer, offset, length, position, (err, bytes) => {
      if (err) return err.code === 1 ? resolve(0) : reject(explain(err));
      return resolve(bytes);
    });
  });
}

function sftpWrite(sftp, handle, buffer, length, position) {
  return new Promise((resolve, reject) => {
    sftp.write(handle, buffer, 0, length, position, (err) => (err ? reject(explain(err)) : resolve()));
  });
}

async function freePart(path, taken) {
  for (let i = 0; i < 100; i++) {
    const candidate = `${path}.part${i || ''}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error('Could not create a temporary file');
}

class TransferQueue extends EventEmitter {
  constructor(getSftp, concurrency = 2) {
    super();
    this.getSftp = getSftp;
    this.concurrency = concurrency;
    this.jobs = new Map();
    this.nextId = 1;
    this.active = 0;
    this.dirty = new Set();
    this.timer = null;
    this.running = new Set();
  }

  busy() {
    for (const j of this.jobs.values()) if (j.state === 'queued' || j.state === 'active') return true;
    return false;
  }

  snapshot(job) {
    const { id, dir, name, size, done, state, error, speed, src, dst } = job;
    return { id, dir, name, size, done, state, error, speed, src, dst };
  }

  list() { return [...this.jobs.values()].map((j) => this.snapshot(j)); }

  _touch(job) {
    this.dirty.add(job);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), UPDATE_MS);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty.size) return;
    const changed = [...this.dirty].filter((j) => this.jobs.has(j.id)).map((j) => this.snapshot(j));
    this.dirty.clear();
    this.emit('update', changed);
  }

  _add(fields) {
    const job = { id: this.nextId++, size: 0, done: 0, state: 'queued', error: '', speed: 0, stop: false, overwrite: false, partPath: null, ...fields };
    this.jobs.set(job.id, job);
    this._touch(job);
    return job;
  }

  /*
   * Links to files found inside a folder are followed only when the user says so.
   * askLinks({count, examples}) resolves with 'skip', 'follow', or null to cancel the batch.
   */
  async _resolveLinks(plan, askLinks, readTarget) {
    const links = plan.filter((item) => item.link);
    if (!links.length) return true;
    const examples = await Promise.all(links.slice(0, 5).map(async ({ src }) => ({ path: src, target: await readTarget(src).catch(() => '?') })));
    const answer = askLinks ? await askLinks({ count: links.length, examples }) : 'skip';
    if (answer === 'follow') return true;
    if (answer !== 'skip') return false;
    for (const item of links) Object.assign(item, { skip: true, conflict: false, error: 'Link to a file was not followed' });
    return true;
  }

  /* askConflict(name, path) resolves with {action:'overwrite'|'skip', all} or null to cancel the batch. */
  async _resolveConflicts(plan, askConflict) {
    let always = null;
    for (const item of plan) {
      if (!item.conflict) continue;
      let action = always;
      if (!action) {
        const answer = await askConflict(item.name, item.dst, item.info);
        if (!answer) return false;
        action = answer.action === 'overwrite' ? 'overwrite' : 'skip';
        if (answer.all) always = action;
      }
      if (action === 'overwrite') item.overwrite = true;
      else item.skip = true;
    }
    return true;
  }

  _enqueue(plan, failures) {
    for (const { skip, conflict, info, link, ...item } of plan) this._add(skip ? { ...item, state: 'skipped' } : item);
    for (const f of failures) this._add(f);
    this._pump();
  }

  async addUploads(localPaths, remoteDir, askConflict, askLinks) {
    const sftp = await this.getSftp();
    const plan = [];
    const failures = [];
    const dirs = [];
    const note = (src, dst, state, error) => failures.push({ dir: 'up', name: nodePath.basename(src), src, dst, state, error });
    const walk = async (src, dst, existing, top) => {
      let st;
      let link = false;
      try {
        st = await fsp.lstat(src);
        if (st.isSymbolicLink()) {
          link = !top;
          st = await fsp.stat(src);
          if (st.isDirectory() && !top) return note(src, dst, 'skipped', 'Link to a folder was not followed');
        }
      } catch (e) {
        return note(src, dst, 'failed', reason(e, { dir: 'up' }));
      }
      const there = existing;
      if (st.isDirectory()) {
        if (there && !isDirMode(there.mode) && !isLinkMode(there.mode)) return note(src, dst, 'failed', 'A file with this name already exists on the server');
        dirs.push(dst);
        let children;
        let remote = new Map();
        try {
          children = await fsp.readdir(src);
          if (there) remote = new Map((await readEntries(sftp, dst)).map((e) => [e.filename, e.attrs]));
        } catch (e) {
          return note(src, dst, 'failed', reason(e, { dir: 'up' }));
        }
        for (const name of children) await walk(nodePath.join(src, name), joinRemote(dst, name), remote.get(name) || null, false);
        return undefined;
      }
      if (!st.isFile()) return note(src, dst, 'skipped', 'Not a regular file');
      if (there && isDirMode(there.mode)) return note(src, dst, 'failed', 'A folder with this name already exists on the server');
      const info = there && { source: { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }, target: { size: there.size, mtime: there.mtime } };
      plan.push({ dir: 'up', name: posix.basename(dst), src, dst, size: st.size, conflict: !!there, info, link });
      return undefined;
    };
    for (const src of localPaths) {
      const name = nodePath.basename(src);
      if (!isEntryName(name)) continue;
      const dst = joinRemote(remoteDir, name);
      await walk(src, dst, await exists(sftp, dst), true);
    }
    if (!(await this._resolveLinks(plan, askLinks, (src) => fsp.readlink(src)))) return;
    if (!(await this._resolveConflicts(plan, askConflict))) return;
    for (const d of dirs) {
      try {
        await call(sftp, 'mkdir', d);
      } catch (e) {
        const st = await call(sftp, 'stat', d).catch(() => null);
        if (!st || !isDirMode(st.mode)) failures.push({ dir: 'up', name: posix.basename(d), src: '', dst: d, state: 'failed', error: `Could not create folder: ${e.message}` });
      }
    }
    this._enqueue(plan, failures);
  }

  /* items: entry names inside remoteDir. Local names are sanitised and kept inside localDir. */
  async addDownloads(remoteDir, names, localDir, askConflict, askLinks) {
    const sftp = await this.getSftp();
    const plan = [];
    const failures = [];
    const dirs = [];
    const used = new Set();
    const root = nodePath.resolve(localDir);
    const unique = (parts, name) => {
      const safe = safeLocalName(name);
      const ext = nodePath.extname(safe);
      let candidate = safe;
      for (let i = 2; used.has(insideDir(root, ...parts, candidate).toLowerCase()); i++) {
        candidate = `${safe.slice(0, safe.length - ext.length)} (${i})${ext}`;
      }
      used.add(insideDir(root, ...parts, candidate).toLowerCase());
      return candidate;
    };
    const note = (src, name, state, error) => failures.push({ dir: 'down', name, src, dst: '', state, error });
    const walk = async (src, name, attrs, parts, top) => {
      let st = attrs;
      const link = !top && isLinkMode(st.mode);
      if (isLinkMode(st.mode)) {
        try { st = await call(sftp, 'stat', src); } catch { return note(src, name, 'skipped', 'Broken link'); }
        if (isDirMode(st.mode) && !top) return note(src, name, 'skipped', 'Link to a folder was not followed');
      }
      const localName = unique(parts, name);
      const dst = insideDir(root, ...parts, localName);
      const there = await localStat(dst);
      if (isDirMode(st.mode)) {
        if (there && !there.isDirectory()) return note(src, name, 'failed', 'A file or link with this name is in the way');
        dirs.push(dst);
        let children;
        try { children = await readEntries(sftp, src); } catch (e) { return note(src, name, 'failed', e.message); }
        for (const c of children) await walk(joinRemote(src, c.filename), c.filename, c.attrs, [...parts, localName], false);
        return undefined;
      }
      if ((st.mode & 0o170000) !== 0o100000) return note(src, name, 'skipped', 'Not a regular file');
      if (there && there.isDirectory()) return note(src, name, 'failed', 'A folder with this name is in the way');
      const info = there && { source: { size: st.size, mtime: st.mtime }, target: { size: there.size, mtime: Math.floor(there.mtimeMs / 1000) } };
      plan.push({ dir: 'down', name: localName, src, dst, size: st.size, conflict: !!there, info, link });
      return undefined;
    };
    for (const name of names) {
      const src = joinRemote(remoteDir, name);
      try {
        await walk(src, name, await call(sftp, 'lstat', src), [], true);
      } catch (e) {
        note(src, name, 'failed', e.message);
      }
    }
    if (!(await this._resolveLinks(plan, askLinks, (src) => call(sftp, 'readlink', src)))) return;
    if (!(await this._resolveConflicts(plan, askConflict))) return;
    for (const d of dirs) {
      try { await fsp.mkdir(d, { recursive: true }); } catch (e) { failures.push({ dir: 'down', name: nodePath.basename(d), src: '', dst: d, state: 'failed', error: reason(e, {}) }); }
    }
    this._enqueue(plan, failures);
  }

  _pump() {
    for (const job of this.jobs.values()) {
      if (this.active >= this.concurrency) break;
      if (job.state !== 'queued') continue;
      this.active++;
      job.state = 'active';
      this._touch(job);
      const run = this._run(job).finally(() => {
        this.active--;
        this.running.delete(run);
        this._pump();
        if (!this.busy()) this.flush();
      });
      this.running.add(run);
    }
  }

  async _run(job) {
    const meter = speedMeter();
    job.done = 0;
    job.speed = 0;
    job.error = '';
    job.touched = false;
    const progress = (n) => {
      job.done += n;
      job.speed = meter(job.done);
      this._touch(job);
    };
    try {
      const sftp = await this.getSftp();
      if (job.stop) throw new Stopped();
      if (job.dir === 'up') await this._upload(sftp, job, progress);
      else await this._download(sftp, job, progress);
      job.state = 'done';
      job.partPath = null;
    } catch (err) {
      if (job.overwrite && job.dir === 'up' && job.touched) {
        job.state = 'incomplete';
        job.error = `Incomplete: the file on the server was partly overwritten${err instanceof Stopped ? '' : ` (${reason(err, job)})`}`;
      } else if (err instanceof Stopped) {
        job.state = 'cancelled';
      } else {
        job.state = 'failed';
        job.error = reason(err, job);
      }
    }
    job.speed = 0;
    this._touch(job);
  }

  async _upload(sftp, job, progress) {
    const file = await fsp.open(job.src, 'r');
    let handle = null;
    let part = null;
    try {
      const size = (await file.stat()).size;
      job.size = size;
      if (job.partPath) await call(sftp, 'unlink', job.partPath).catch(() => {});
      job.partPath = null;
      let target = job.dst;
      if (!job.overwrite) {
        if (await exists(sftp, job.dst)) throw new Error('A file with this name already exists on the server');
        target = await freePart(job.dst, (p) => exists(sftp, p));
      }
      if (job.stop) throw new Stopped();
      /* "w" on an existing file keeps its owner and permissions. */
      handle = await call(sftp, 'open', target, job.overwrite ? 'w' : 'wx');
      job.touched = true;
      if (!job.overwrite) { part = target; job.partPath = target; }
      await pipeline(job, size, async (position, length) => {
        const buffer = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const { bytesRead } = await file.read(buffer, got, length - got, position + got);
          if (!bytesRead) throw new Error('The local file changed during the transfer');
          got += bytesRead;
        }
        await sftpWrite(sftp, handle, buffer, length, position);
        progress(length);
      });
      await call(sftp, 'close', handle);
      handle = null;
      const written = (await call(sftp, 'stat', target)).size;
      if (written !== size || (await file.stat()).size !== size) throw new Error('Size check failed: the copy does not match the source');
      if (part) {
        await call(sftp, 'rename', part, job.dst);
        part = null;
      }
    } catch (err) {
      if (handle) await call(sftp, 'close', handle).catch(() => {});
      if (part) await call(sftp, 'unlink', part).then(() => { job.partPath = null; }, () => {});
      throw err;
    } finally {
      await file.close().catch(() => {});
    }
  }

  async _download(sftp, job, progress) {
    const handle = await call(sftp, 'open', job.src, 'r');
    let file = null;
    let part = null;
    try {
      const size = (await call(sftp, 'fstat', handle)).size;
      job.size = size;
      if (job.partPath) await fsp.rm(job.partPath, { force: true }).catch(() => {});
      job.partPath = null;
      if (!job.overwrite && (await localStat(job.dst))) throw new Error('A file with this name already exists');
      part = await freePart(job.dst, localStat);
      file = await fsp.open(part, 'wx');
      job.partPath = part;
      await pipeline(job, size, async (position, length) => {
        const buffer = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const n = await sftpRead(sftp, handle, buffer, got, length - got, position + got);
          if (!n) throw new Error('The file on the server changed during the transfer');
          got += n;
        }
        await file.write(buffer, 0, length, position);
        progress(length);
      });
      const after = (await call(sftp, 'fstat', handle)).size;
      const written = (await file.stat()).size;
      await file.close();
      file = null;
      if (written !== size || after !== size) throw new Error('Size check failed: the copy does not match the source');
      if (!job.overwrite && (await localStat(job.dst))) throw new Error('A file with this name appeared during the transfer');
      await fsp.rename(part, job.dst);
      part = null;
    } catch (err) {
      if (file) await file.close().catch(() => {});
      if (part) await fsp.rm(part, { force: true }).then(() => { job.partPath = null; }, () => {});
      throw err;
    } finally {
      await call(sftp, 'close', handle).catch(() => {});
    }
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state === 'queued') { job.state = 'cancelled'; this._touch(job); } else if (job.state === 'active') job.stop = true;
  }

  retry(id) {
    const job = this.jobs.get(id);
    if (!job || !job.src || !job.dst || !['failed', 'cancelled', 'incomplete'].includes(job.state)) return;
    Object.assign(job, { state: 'queued', stop: false, error: '', done: 0 });
    this._touch(job);
    this._pump();
  }

  clearFinished() {
    for (const j of this.jobs.values()) if (j.state === 'done' || j.state === 'skipped' || j.state === 'cancelled') this.jobs.delete(j.id);
  }

  /* Cancel everything and wait for temporary files to be cleaned up. */
  async stopAll(timeout = 5000) {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
    let timer;
    await Promise.race([Promise.allSettled([...this.running]), new Promise((r) => { timer = setTimeout(r, timeout); })]);
    clearTimeout(timer);
    this.flush();
  }
}

module.exports = { TransferQueue, speedMeter, pipeline, sftpRead, sftpWrite };
