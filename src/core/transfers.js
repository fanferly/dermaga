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
function speedMeter(now = Date.now, start = 0) {
  const samples = [[now(), start]];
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

/*
 * Run at most PARALLEL chunk requests at a time until the end of the file. While job.paused is
 * set no more are asked for; job.parked() is told when the last one is back, and job.wake()
 * goes on from there.
 */
function pipeline(job, size, moveChunk) {
  return new Promise((resolve, reject) => {
    let offset = 0;
    let inflight = 0;
    let failure = null;
    const pump = () => {
      if (job.stop && !failure) failure = new Stopped();
      if (job.lost && !failure) failure = new Error('The connection was lost');
      if (inflight === 0 && (failure || offset >= size)) return failure ? reject(failure) : resolve();
      job.wake = pump;
      if (job.paused && !failure) {
        if (inflight === 0) job.parked?.();
        return undefined;
      }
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

/* The times of the source, for the copy. A server or disk that refuses them does not fail the transfer. */
const timesOf = (atime, mtime) => (Number.isFinite(mtime) && mtime >= 0 && mtime <= 0xffffffff
  ? [Number.isFinite(atime) && atime >= 0 && atime <= 0xffffffff ? Math.floor(atime) : Math.floor(mtime), Math.floor(mtime)] : null);

class TransferQueue extends EventEmitter {
  /* options: keepDates() says whether copies take the dates of their source; platform is that of this PC. */
  constructor(getSftp, concurrency = 2, { keepDates = () => true, platform = process.platform } = {}) {
    super();
    this.keepDates = keepDates;
    this.platform = platform;
    this.getSftp = getSftp;
    this.concurrency = concurrency;
    this.jobs = new Map();
    this.nextId = 1;
    this.active = 0;
    this.dirty = new Set();
    this.timer = null;
    this.running = new Set();
    this.watched = new WeakSet();
  }

  busy() {
    for (const j of this.jobs.values()) if (j.state === 'queued' || j.state === 'active' || j.state === 'paused') return true;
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
    /* slot: it counts against the files at the same time. started: its run has not ended yet. */
    const job = { id: this.nextId++, size: 0, done: 0, state: 'queued', error: '', speed: 0, stop: false, overwrite: false, partPath: null,
      paused: false, slot: false, started: false, lost: false, wake: null, ...fields };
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
      job.slot = true;
      job.state = 'active';
      this._touch(job);
      /* One that waited out a pause goes on where it was. */
      if (job.started) {
        job.meter = speedMeter(Date.now, job.done);
        job.wake?.();
        continue;
      }
      job.started = true;
      const run = this._run(job).finally(() => {
        job.started = false;
        job.wake = null;
        job.parked = null;
        this._release(job);
        this.running.delete(run);
        this._pump();
        if (!this.busy()) this.flush();
      });
      this.running.add(run);
    }
  }

  _release(job) {
    if (!job.slot) return;
    job.slot = false;
    this.active--;
  }

  /* How many files run at the same time. */
  setConcurrency(n) {
    this.concurrency = n;
    this._pump();
  }

  /* A paused file asks for no more blocks, keeps its files open and gives its place to the next. */
  pause(id) {
    const job = this.jobs.get(id);
    if (!job || (job.state !== 'queued' && job.state !== 'active')) return;
    job.paused = true;
    job.state = 'paused';
    job.speed = 0;
    this._touch(job);
    job.wake?.();
  }

  resume(id) {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'paused') return;
    job.paused = false;
    /* Not yet come to rest: it still has its place. */
    if (job.slot) {
      job.state = 'active';
      job.wake?.();
    } else job.state = 'queued';
    this._touch(job);
    this._pump();
  }

  pauseAll() {
    /* The waiting ones first, so that none of them takes a place that is given up. */
    for (const state of ['queued', 'active']) for (const job of this.jobs.values()) if (job.state === state) this.pause(job.id);
  }

  resumeAll() {
    for (const id of [...this.jobs.keys()]) this.resume(id);
  }

  /* The connection has ended: what waits in a pause fails like everything else. */
  _lost(sftp) {
    for (const job of this.jobs.values()) {
      if (job.sftp !== sftp || !job.started || !job.paused) continue;
      job.lost = true;
      job.wake?.();
    }
  }

  _watch(sftp) {
    if (this.watched.has(sftp) || typeof sftp.once !== 'function') return;
    this.watched.add(sftp);
    sftp.once('close', () => this._lost(sftp));
  }

  async _run(job) {
    job.meter = speedMeter();
    job.done = 0;
    job.speed = 0;
    job.error = '';
    job.touched = false;
    job.lost = false;
    job.parked = () => {
      if (!job.slot) return;
      this._release(job);
      this._pump();
    };
    const progress = (n) => {
      job.done += n;
      job.speed = job.paused ? 0 : job.meter(job.done);
      this._touch(job);
    };
    try {
      const sftp = await this.getSftp();
      job.sftp = sftp;
      this._watch(sftp);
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
    job.sftp = null;
    job.paused = false;
    job.speed = 0;
    this._touch(job);
  }

  async _upload(sftp, job, progress) {
    const file = await fsp.open(job.src, 'r');
    let handle = null;
    let part = null;
    try {
      const local = await file.stat();
      const size = local.size;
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
      /*
       * A new file takes the read, write and execute bits of the local one, never setuid, setgid
       * or sticky. Windows has no such bits to give, so the server decides there.
       */
      const mode = !job.overwrite && this.platform !== 'win32' ? local.mode & 0o777 : null;
      handle = await call(sftp, 'open', target, job.overwrite ? 'w' : 'wx', ...(mode === null ? [] : [{ mode }]));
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
      /* The server's umask applied when the file was made; say the bits again. */
      if (mode !== null) await call(sftp, 'fchmod', handle, mode).catch(() => {});
      const times = this.keepDates() ? timesOf(local.atimeMs / 1000, local.mtimeMs / 1000) : null;
      if (times) await call(sftp, 'futimes', handle, ...times).catch(() => {});
      await call(sftp, 'close', handle);
      handle = null;
      const written = (await call(sftp, 'stat', target)).size;
      if (written !== size || (await file.stat()).size !== size) throw new Error('Size check failed: the copy does not match the source');
      if (part) {
        await call(sftp, 'rename', part, job.dst);
        part = null;
      }
    } catch (err) {
      /* Nothing is asked of a connection that is gone: it might never answer. */
      if (handle && !job.lost) await call(sftp, 'close', handle).catch(() => {});
      if (part && !job.lost) await call(sftp, 'unlink', part).then(() => { job.partPath = null; }, () => {});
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
      const remote = await call(sftp, 'fstat', handle);
      const size = remote.size;
      job.size = size;
      if (job.partPath) await fsp.rm(job.partPath, { force: true }).catch(() => {});
      job.partPath = null;
      if (!job.overwrite && (await localStat(job.dst))) throw new Error('A file with this name already exists');
      part = await freePart(job.dst, localStat);
      /* Never an execute bit, whatever the file has on the server. */
      file = await fsp.open(part, 'wx', 0o666);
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
      const times = this.keepDates() ? timesOf(remote.atime, remote.mtime) : null;
      if (times) await file.utimes(...times).catch(() => {});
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
      if (!job.lost) await call(sftp, 'close', handle).catch(() => {});
    }
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state !== 'queued' && job.state !== 'active' && job.state !== 'paused') return;
    if (job.started) {
      /* One that is running or paused ends itself and cleans up. */
      job.stop = true;
      job.wake?.();
    } else {
      job.state = 'cancelled';
      job.paused = false;
      this._touch(job);
    }
  }

  retry(id) {
    const job = this.jobs.get(id);
    if (!job || !job.src || !job.dst || !['failed', 'cancelled', 'incomplete'].includes(job.state)) return;
    Object.assign(job, { state: 'queued', stop: false, paused: false, error: '', done: 0 });
    this._touch(job);
    this._pump();
  }

  get(id) {
    const job = this.jobs.get(id);
    return job ? this.snapshot(job) : null;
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
