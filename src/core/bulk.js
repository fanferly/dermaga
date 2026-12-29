// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Long work on the files of a server: how big a folder is, and the checksum of a file.
 * Every call takes an AbortSignal; links are never followed into folders.
 */
const crypto = require('crypto');
const { call, readEntries, explain, isDirMode } = require('./files');
const { sftpRead } = require('./transfers');
const { joinRemote, quote, commandPath } = require('./paths');

const CHUNK = 32768;
const WINDOW = 16;

class Cancelled extends Error {
  constructor() { super('Cancelled'); this.cancelled = true; }
}
const check = (signal) => { if (signal?.aborted) throw new Cancelled(); };

/* {bytes, files, folders, unread}: what is inside, not counting what a link points at. */
async function folderSize(sftp, path, signal, progress = () => {}) {
  const total = { bytes: 0, files: 0, folders: 0, unread: 0 };
  const waiting = [path];
  while (waiting.length) {
    check(signal);
    const dir = waiting.pop();
    let entries;
    try { entries = await readEntries(sftp, dir); } catch (e) {
      if (dir === path) throw e;
      total.unread++;
      continue;
    }
    for (const e of entries) {
      if (isDirMode(e.attrs.mode)) {
        total.folders++;
        waiting.push(joinRemote(dir, e.filename));
      } else {
        total.files++;
        total.bytes += e.attrs.size || 0;
      }
    }
    progress(total);
  }
  check(signal);
  return total;
}

/* Reads the file here and hashes it: a few blocks at a time, hashed in their order. */
async function sftpHash(sftp, path, size, signal, progress) {
  const hash = crypto.createHash('sha256');
  const handle = await call(sftp, 'open', path, 'r');
  const block = async (position) => {
    const length = Math.min(CHUNK, size - position);
    const buffer = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const n = await sftpRead(sftp, handle, buffer, got, length - got, position + got);
      if (!n) throw new Error('The file changed while it was being read');
      got += n;
    }
    return buffer;
  };
  try {
    for (let done = 0; done < size;) {
      check(signal);
      const wanted = [];
      for (let at = done; at < size && wanted.length < WINDOW; at += CHUNK) wanted.push(block(at));
      for (const buffer of await Promise.all(wanted)) {
        hash.update(buffer);
        done += buffer.length;
      }
      progress(done, size);
    }
    check(signal);
    return hash.digest('hex');
  } catch (e) {
    throw e.code === undefined ? e : explain(e);
  } finally {
    await call(sftp, 'close', handle).catch(() => {});
  }
}

/*
 * The SHA-256 of a file, worked out by the server with sha256sum when it allows that, so
 * that the file stays there; otherwise by reading it over SFTP.
 * ctx: {sftp, exec(command, signal), canExec(), signal, progress(done, total)}
 */
async function remoteHash(ctx, path) {
  const progress = ctx.progress || (() => {});
  const st = await call(ctx.sftp, 'stat', path);
  /* A pipe or a device would never come to an end. */
  if (!st.isFile()) throw new Error('Only regular files have a checksum');
  check(ctx.signal);
  let command = null;
  try { command = `exec sha256sum -- ${quote(commandPath(path))}`; } catch { /* a control character: not for a command */ }
  if (command && await ctx.canExec()) {
    progress(0, 0);
    const result = await ctx.exec(command, ctx.signal).catch((e) => { if (e.refused) return null; throw e; });
    if (result?.cancelled) throw new Cancelled();
    const found = result?.code === 0 && /^\\?([0-9a-f]{64}) [ *]/.exec(result.stdout);
    if (found) return { hash: found[1], via: 'sha256sum' };
  }
  check(ctx.signal);
  return { hash: await sftpHash(ctx.sftp, path, st.size, ctx.signal, progress), via: 'SFTP' };
}

/* What Properties shows that the listing does not have. */
async function info(sftp, path) {
  const st = await call(sftp, 'lstat', path);
  const out = { size: st.size, mtime: st.mtime, atime: st.atime, mode: st.mode, uid: st.uid, gid: st.gid,
    type: isDirMode(st.mode) ? 'dir' : st.isSymbolicLink() ? 'link' : 'file' };
  if (out.type === 'link') {
    out.link = await call(sftp, 'readlink', path).catch(() => '');
    const target = await call(sftp, 'stat', path).catch(() => null);
    if (target) out.targetDir = isDirMode(target.mode);
    else out.broken = true;
  }
  return out;
}

module.exports = { Cancelled, folderSize, remoteHash, info };
