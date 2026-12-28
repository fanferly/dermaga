// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Duplicate and Move To on the server. Commands run over an exec channel so file contents
 * stay on the server. Nothing is ever replaced without an explicit "overwrite".
 */
const crypto = require('crypto');
const { call, exists, removeTree, isDirMode, isLinkMode } = require('./files');
const { sftpRead, sftpWrite, pipeline } = require('./transfers');
const { posix, joinRemote, isEntryName, quote, commandPath } = require('./paths');

class Cancelled extends Error {}
const UNKNOWN_OPTION = /invalid option|unrecognized option|illegal option|unknown option/i;

const parentOf = (path) => posix.dirname(path);
const firstLine = (text) => String(text || '').trim().split('\n')[0].slice(0, 300);

function copyName(name, isDir, n = 1) {
  const ext = isDir ? '' : posix.extname(name);
  return `${name.slice(0, name.length - ext.length)} - copy${n > 1 ? ` ${n}` : ''}${ext}`;
}

function temporaryName(path) {
  const suffix = `.dermaga-partial-${crypto.randomBytes(4).toString('hex')}`;
  let base = posix.basename(path);
  while (Buffer.byteLength(base) > 255 - suffix.length) base = base.slice(0, -1);
  return joinRemote(parentOf(path), base + suffix);
}

/* A typed destination: absolute and normalised. */
function destination(input) {
  const clean = posix.normalize(commandPath(input));
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

/* What is at the destination: null, 'folder' (also a link to a folder) or 'file'. */
async function occupant(sftp, path) {
  const st = await exists(sftp, path);
  if (!st) return null;
  if (isDirMode(st.mode)) return { kind: 'folder', st };
  if (isLinkMode(st.mode)) {
    const target = await call(sftp, 'stat', path).catch(() => null);
    if (target && isDirMode(target.mode)) return { kind: 'folder', st };
  }
  return { kind: 'file', st };
}

/* Refuses impossible pairs before anything is changed. */
async function checkPair(sftp, source, target) {
  const st = await call(sftp, 'lstat', source);
  const folder = await call(sftp, 'stat', parentOf(target)).catch((e) => {
    if (e.code === 2) throw new Error(`The destination folder ${parentOf(target)} does not exist`);
    throw e;
  });
  if (!isDirMode(folder.mode)) throw new Error(`${parentOf(target)} is not a folder`);
  /* Compare real folders, so a link cannot hide that both are the same place. */
  const real = async (path) => joinRemote(await call(sftp, 'realpath', parentOf(path)), posix.basename(path));
  const from = await real(source);
  const to = await real(target);
  if (from === to) throw new Error('Source and destination are the same');
  if (isDirMode(st.mode) && to.startsWith(`${from}/`)) throw new Error('A folder cannot be put inside itself');
  return st;
}

/* Returns 'free' or 'overwrite', or null to skip. */
async function settle(ctx, name, source, target) {
  const there = await occupant(ctx.sftp, target);
  if (!there) return 'free';
  if (there.kind === 'folder') throw new Error(`A folder named ${posix.basename(target)} already exists there`);
  if (isDirMode(source.mode)) throw new Error(`${posix.basename(target)} already exists there; a folder never replaces it`);
  let action = ctx.always;
  if (!action) {
    const answer = await ctx.ask(name, target, { source: { size: source.size, mtime: source.mtime }, target: { size: there.st.size, mtime: there.st.mtime } });
    if (!answer) throw new Cancelled();
    action = answer.action === 'overwrite' ? 'overwrite' : 'skip';
    if (answer.all) ctx.always = action;
  }
  return action === 'overwrite' ? 'overwrite' : null;
}

async function run(ctx, command) {
  const result = await ctx.exec(command, ctx.signal);
  if (result.cancelled) {
    const e = new Cancelled();
    e.stillRunning = result.stillRunning;
    e.started = true;
    throw e;
  }
  return result;
}

const succeeded = (result) => result.code === 0;
const failure = (result, what) => new Error(firstLine(result.stderr) || `${what} ${result.signal ? `ended with signal ${result.signal}` : result.code === null ? 'ended without reporting a result' : `ended with exit status ${result.code}`}`);

function posixRename(sftp, from, to) {
  return new Promise((resolve, reject) => {
    try {
      sftp.ext_openssh_rename(from, to, (err) => (err ? reject(err) : resolve()));
    } catch (e) {
      e.unsupported = true;
      reject(e);
    }
  });
}

/* Put a finished copy in its place: replacing only when asked to. */
async function place(ctx, temporary, target, overwrite) {
  if (!overwrite) return call(ctx.sftp, 'rename', temporary, target).catch((e) => { throw new Error(`${posix.basename(target)} appeared meanwhile and was not replaced (${e.message})`); });
  if ((await occupant(ctx.sftp, target))?.kind === 'folder') throw new Error('A folder appeared at the destination');
  try {
    return await posixRename(ctx.sftp, temporary, target);
  } catch (e) {
    if (!e.unsupported) throw new Error(`Could not replace ${posix.basename(target)}: ${e.message}`);
  }
  /* -T never moves into a folder, or a link to one, that has taken the name. */
  const result = await run(ctx, `exec mv -f -T -- ${quote(commandPath(temporary))} ${quote(commandPath(target))}`);
  if (!succeeded(result)) throw failure(result, 'mv');
  return undefined;
}

/* Without exec only single files can be copied, through this computer's connection. */
async function sftpCopy(ctx, source, temporary, st) {
  const { sftp } = ctx;
  const from = await call(sftp, 'open', source, 'r');
  let to = null;
  try {
    to = await call(sftp, 'open', temporary, 'wx');
    const job = {};
    const stop = () => { job.stop = true; };
    ctx.signal?.addEventListener('abort', stop);
    try {
      await pipeline(job, st.size, async (position, length) => {
        const buffer = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const n = await sftpRead(sftp, from, buffer, got, length - got, position + got);
          if (!n) throw new Error('The file changed while it was being copied');
          got += n;
        }
        await sftpWrite(sftp, to, buffer, length, position);
      });
    } catch (e) {
      if (job.stop) throw Object.assign(new Cancelled(), { started: true });
      throw e;
    } finally {
      ctx.signal?.removeEventListener('abort', stop);
    }
    await call(sftp, 'fsetstat', to, { mode: st.mode & 0o7777, atime: st.atime, mtime: st.mtime });
  } finally {
    if (to) await call(sftp, 'close', to).catch(() => {});
    await call(sftp, 'close', from).catch(() => {});
  }
}

async function copyOne(ctx, source, target, overwrite, st) {
  commandPath(source);
  const temporary = temporaryName(commandPath(target));
  const useExec = await ctx.canExec();
  if (!useExec) {
    if (isDirMode(st.mode)) throw new Error('This server does not allow commands, so folders cannot be duplicated');
    if (!st.isFile()) throw new Error('This server does not allow commands, so only regular files can be duplicated');
  }
  try {
    if (useExec) {
      const result = await run(ctx, `exec cp -pR -- ${quote(source)} ${quote(temporary)}`);
      if (!succeeded(result)) throw failure(result, 'cp');
      if (!(await exists(ctx.sftp, temporary))) throw new Error('The server reported success but no copy was made');
      if (firstLine(result.stderr)) ctx.warnings.push(`${posix.basename(source)}: ${firstLine(result.stderr)}`);
    } else await sftpCopy(ctx, source, temporary, st);
    await place(ctx, temporary, target, overwrite);
  } catch (e) {
    if (e instanceof Cancelled) {
      /* The command may still be writing, so the unfinished copy is left and named. */
      if (e.started) e.partial = temporary;
    } else await removeTree(ctx.sftp, temporary).catch(() => {});
    throw e;
  }
}

async function moveAcross(ctx, source, target, st) {
  if (!(await ctx.canExec())) throw new Error('The destination is on another filesystem and this server does not allow commands');
  if (await exists(ctx.sftp, target)) throw new Error(`${posix.basename(target)} appeared meanwhile and was not replaced`);
  const args = `-- ${quote(commandPath(source))} ${quote(commandPath(target))}`;
  let result;
  try {
    result = await run(ctx, `exec mv -n -T ${args}`);
    if (!succeeded(result) && UNKNOWN_OPTION.test(result.stderr)) {
      if (await exists(ctx.sftp, target)) throw new Error(`${posix.basename(target)} appeared meanwhile and was not replaced`);
      result = await run(ctx, `exec mv -n ${args}`);
    }
  } catch (e) {
    if (e instanceof Cancelled && e.started) e.partial = target;
    throw e;
  }
  if (!succeeded(result)) throw failure(result, 'mv');
  /* "mv -n" says nothing when it skips, so look. */
  const left = await exists(ctx.sftp, source);
  const arrived = await exists(ctx.sftp, target);
  if (left || !arrived || isDirMode(arrived.mode) !== isDirMode(st.mode)) throw new Error('The server did not move it. Check both folders.');
}

async function moveOne(ctx, source, target, overwrite, st) {
  if (!overwrite) {
    try {
      /* OpenSSH refuses to rename onto an existing name. */
      await call(ctx.sftp, 'rename', source, target);
    } catch (e) {
      if (e.code !== 4) throw e;
      await moveAcross(ctx, source, target, st);
    }
    return;
  }
  if ((await occupant(ctx.sftp, target))?.kind === 'folder') throw new Error('A folder appeared at the destination');
  try {
    await posixRename(ctx.sftp, source, target);
  } catch (e) {
    if (!e.unsupported && e.code !== 4) throw new Error(e.code === 3 ? 'Permission denied' : e.message);
    /* Another filesystem: copy next to the target, swap, and only then remove the source. */
    if (!(await ctx.canExec())) throw new Error('The file cannot be replaced by a move on this server');
    await copyOne(ctx, source, target, true, st);
    await call(ctx.sftp, 'unlink', source).catch((err) => { throw new Error(`Copied, but the original could not be removed: ${err.message}`); });
  }
}

async function eachItem(ctx, sources, targetFor, action) {
  const report = { total: sources.length, done: 0, skipped: 0, failed: [], warnings: ctx.warnings, cancelled: false, partial: '', stillRunning: false };
  for (const [index, source] of sources.entries()) {
    const name = posix.basename(source);
    ctx.progress?.(index, sources.length, name);
    if (ctx.signal?.aborted) { report.cancelled = true; break; }
    try {
      const target = await targetFor(source);
      ctx.blocked?.(source);
      const st = await checkPair(ctx.sftp, source, target);
      const how = await settle(ctx, name, st, target);
      if (!how) { report.skipped++; continue; }
      if (ctx.signal?.aborted) throw new Cancelled();
      await action(ctx, source, target, how === 'overwrite', st);
      report.done++;
    } catch (e) {
      if (e instanceof Cancelled) {
        Object.assign(report, { cancelled: true, partial: e.partial || '', stillRunning: !!e.stillRunning });
        break;
      }
      report.failed.push({ name, error: e.message || String(e) });
    }
  }
  return report;
}

/*
 * ctx: {sftp, exec(command, signal), canExec(), ask(name, path, info), signal, progress, blocked(source)}
 * dest is the new path for one item, or the target folder for several.
 */
function duplicate(ctx, dir, names, dest) {
  const sources = names.map((n) => joinRemote(dir, n));
  const full = { ...ctx, warnings: [], always: null };
  const target = destination(dest);
  return eachItem(full, sources, async (source) => {
    commandPath(source);
    if (sources.length === 1) return target;
    const folder = await call(ctx.sftp, 'stat', target).catch(() => null);
    if (!folder || !isDirMode(folder.mode)) throw new Error(`The destination folder ${target} does not exist`);
    const name = posix.basename(source);
    if ((await call(ctx.sftp, 'realpath', target)) !== (await call(ctx.sftp, 'realpath', parentOf(source)))) return joinRemote(target, name);
    const isDir = isDirMode((await call(ctx.sftp, 'lstat', source)).mode);
    let n = 1;
    while (await exists(ctx.sftp, joinRemote(target, copyName(name, isDir, n)))) n++;
    return joinRemote(target, copyName(name, isDir, n));
  }, copyOne);
}

function move(ctx, dir, names, destFolder) {
  if (!names.every(isEntryName)) throw new Error('Invalid file name');
  const sources = names.map((n) => joinRemote(dir, n));
  const full = { ...ctx, warnings: [], always: null };
  const folder = destination(destFolder);
  return eachItem(full, sources, async (source) => joinRemote(folder, posix.basename(source)), moveOne);
}

module.exports = { duplicate, move, copyName, destination };
