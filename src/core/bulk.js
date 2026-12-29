// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Long work on the files of a server: deleting, permissions, how big a folder is, and the
 * checksum of a file. Every call takes an AbortSignal; links are never followed into
 * folders, and failures are collected for each item rather than ending the work.
 */
const crypto = require('crypto');
const { call, readEntries, explain, isDirMode, isLinkMode, pool } = require('./files');
const { sftpRead } = require('./transfers');
const { joinRemote, quote, commandPath } = require('./paths');

const CHUNK = 32768;
const WINDOW = 16;

class Cancelled extends Error {
  constructor() { super('Cancelled'); this.cancelled = true; }
}
const check = (signal) => { if (signal?.aborted) throw new Cancelled(); };

const PARALLEL = 8;

/*
 * Everything under the chosen entries: {path, name (from dir), folder, link, parent}.
 * A folder is entered only after lstat says it is one, so that a link is never followed.
 * unlock(node) may make a folder readable that refused to be read.
 */
async function collect(sftp, dir, names, signal, report, unlock) {
  const nodes = [];
  const visit = async (node, mode) => {
    check(signal);
    nodes.push(node);
    if (isLinkMode(mode)) node.link = true;
    if (!isDirMode(mode)) return;
    const st = await call(sftp, 'lstat', node.path);
    if (!isDirMode(st.mode)) {
      node.link = isLinkMode(st.mode);
      return;
    }
    node.folder = true;
    let entries;
    try {
      entries = await readEntries(sftp, node.path);
    } catch (e) {
      if (!(e.code === 3 && unlock && await unlock(node))) throw e;
      entries = await readEntries(sftp, node.path);
    }
    for (const entry of entries) {
      const child = { path: joinRemote(node.path, entry.filename), name: `${node.name}/${entry.filename}`, parent: node };
      try { await visit(child, entry.attrs.mode); } catch (e) { fail(report, child, e); }
    }
  };
  for (const name of names) {
    const node = { path: joinRemote(dir, name), name, parent: null };
    try { await visit(node, (await call(sftp, 'lstat', node.path)).mode); } catch (e) { fail(report, node, e); }
  }
  return nodes;
}

/* A failure also marks the folders around the item: they cannot be finished. */
function fail(report, node, error) {
  if (error.cancelled) throw error;
  report.failed.push({ name: node.name, error: error.message || String(error) });
  node.failed = true;
  for (let up = node.parent; up; up = up.parent) up.blocked = true;
}

const newReport = () => ({ total: 0, done: 0, failed: [], warnings: [], cancelled: false, partial: '', stillRunning: false });

/* Runs the work and turns a cancel into a report that says how far it got. */
async function bulk(work) {
  const report = newReport();
  try { await work(report); } catch (e) {
    if (!e.cancelled) throw e;
    report.cancelled = true;
  }
  return report;
}

/* Folders go after what is inside them, the deepest first. */
const deepestFirst = (nodes) => nodes.filter((n) => n.folder).sort((a, b) => b.path.split('/').length - a.path.split('/').length);

/* progress(done, total) counts every file and folder. A link is removed, never its target. */
function removeMany(sftp, dir, names, signal, progress = () => {}) {
  return bulk(async (report) => {
    const nodes = await collect(sftp, dir, names, signal, report);
    report.total = nodes.length;
    const step = async (node, method) => {
      check(signal);
      /* What failed inside is already reported; the folder around it just stays. */
      if (node.failed || node.blocked) return;
      try {
        await call(sftp, method, node.path);
        report.done++;
      } catch (e) {
        fail(report, node, e);
      }
      progress(report.done, report.total);
    };
    await pool(nodes.filter((n) => !n.folder), PARALLEL, (node) => step(node, 'unlink'));
    for (const node of deepestFirst(nodes)) await step(node, 'rmdir');
  });
}

const isMode = (m) => Number.isInteger(m) && m >= 0 && m <= 0o7777;

/*
 * options: {mode, recursive, fileMode}. Without recursive, each chosen entry gets mode.
 * With it, folders get mode and files get fileMode, all the way down, and links are left
 * alone: changing one would change what it points at, which can be anywhere.
 */
function chmodMany(sftp, dir, names, { mode, recursive = false, fileMode = mode }, signal, progress = () => {}) {
  if (!isMode(mode) || !isMode(fileMode)) throw new Error('Invalid permissions');
  return bulk(async (report) => {
    const change = async (node, value) => {
      check(signal);
      try {
        await call(sftp, 'chmod', node.path, value);
        report.done++;
      } catch (e) {
        fail(report, node, e);
      }
      progress(report.done, report.total);
    };
    if (!recursive) {
      report.total = names.length;
      for (const name of names) await change({ path: joinRemote(dir, name), name, parent: null }, mode);
      return;
    }
    /* A folder that cannot be read may be readable with the new permissions. */
    const unlock = async (node) => {
      if ((mode & 0o500) !== 0o500) return false;
      return call(sftp, 'chmod', node.path, mode).then(() => true, () => false);
    };
    const nodes = await collect(sftp, dir, names, signal, report, unlock);
    const links = nodes.filter((n) => n.link).length;
    if (links) report.warnings.push(`${links} link${links === 1 ? ' was' : 's were'} left unchanged.`);
    report.total = nodes.length - links;
    await pool(nodes.filter((n) => !n.folder && !n.link && !n.failed), PARALLEL, async (node) => {
      check(signal);
      /* Looked at again just before: chmod would follow a link put there meanwhile. */
      const st = await call(sftp, 'lstat', node.path).catch((e) => { fail(report, node, e); return null; });
      if (st && !isLinkMode(st.mode) && !isDirMode(st.mode)) await change(node, fileMode);
      else if (st) fail(report, node, new Error('It changed while the permissions were being set'));
    });
    /* Last, so that taking a folder's permissions away does not lock what is inside. */
    for (const node of deepestFirst(nodes)) if (!node.failed) await change(node, mode);
  });
}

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

module.exports = { Cancelled, removeMany, chmodMany, folderSize, remoteHash, info };
