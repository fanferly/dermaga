// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Remote file operations on an ssh2 SFTP channel. */
const { posix, joinRemote, isEntryName } = require('./paths');

const S_IFMT = 0o170000;
const isDirMode = (m) => (m & S_IFMT) === 0o040000;
const isLinkMode = (m) => (m & S_IFMT) === 0o120000;

const STATUS = { 2: 'No such file or folder', 3: 'Permission denied', 4: 'The server reported a failure', 8: 'The server does not support this operation' };

function explain(err) {
  const e = new Error(STATUS[err.code] || err.message);
  e.code = err.code;
  return e;
}

function call(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      sftp[method](...args, (err, result) => (err ? reject(explain(err)) : resolve(result)));
    } catch (e) {
      reject(e);
    }
  });
}

async function exists(sftp, path) {
  try { return await call(sftp, 'lstat', path); } catch (e) { if (e.code === 2) return null; throw e; }
}

async function pool(items, limit, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  }));
}

/* Entries with a name that is not a plain name are dropped. */
async function readEntries(sftp, dir) {
  const list = await call(sftp, 'readdir', dir);
  return list.filter((e) => isEntryName(e.filename));
}

async function list(sftp, dir) {
  const entries = (await readEntries(sftp, dir)).map((e) => ({
    name: e.filename,
    size: e.attrs.size || 0,
    mtime: e.attrs.mtime || 0,
    mode: e.attrs.mode || 0,
    type: isDirMode(e.attrs.mode) ? 'dir' : isLinkMode(e.attrs.mode) ? 'link' : 'file',
  }));
  await pool(entries.filter((e) => e.type === 'link'), 32, async (e) => {
    try {
      const target = await call(sftp, 'stat', joinRemote(dir, e.name));
      e.targetDir = isDirMode(target.mode);
      if (!e.targetDir) e.size = target.size;
    } catch {
      e.broken = true;
    }
  });
  return entries;
}

async function resolveDir(sftp, path) {
  /* "~" and "~/x" stand for the home folder; SFTP itself does not know them. */
  if (path === '~' || path?.startsWith('~/')) path = posix.join(await call(sftp, 'realpath', '.'), path.slice(2));
  /* An absolute path is kept as written, so a linked folder keeps its own name. */
  const real = path && path.startsWith('/') ? posix.normalize(path).replace(/(.)\/+$/, '$1') : await call(sftp, 'realpath', path || '.');
  const st = await call(sftp, 'stat', real);
  if (!isDirMode(st.mode)) throw new Error('Not a folder');
  return real;
}

/* Symlinks are removed as links; their targets are never entered. */
async function removeTree(sftp, path) {
  const st = await call(sftp, 'lstat', path);
  if (!isDirMode(st.mode)) return call(sftp, 'unlink', path);
  for (const e of await readEntries(sftp, path)) await removeTree(sftp, joinRemote(path, e.filename));
  return call(sftp, 'rmdir', path);
}

async function remove(sftp, dir, names) {
  const target = names.map((n) => joinRemote(dir, n));
  for (const path of target) await removeTree(sftp, path);
}

const mkdir = (sftp, dir, name) => call(sftp, 'mkdir', joinRemote(dir, name));

async function rename(sftp, dir, from, to) {
  const target = joinRemote(dir, to);
  if (await exists(sftp, target)) throw new Error(`"${to}" already exists`);
  await call(sftp, 'rename', joinRemote(dir, from), target);
}

async function chmod(sftp, dir, names, mode) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error('Invalid permissions');
  for (const name of names) await call(sftp, 'chmod', joinRemote(dir, name), mode);
}

module.exports = { call, exists, list, readEntries, resolveDir, mkdir, rename, remove, removeTree, chmod, explain, isDirMode, isLinkMode, pool };
