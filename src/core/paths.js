// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const nodePath = require('path');
const posix = nodePath.posix;

const RESERVED = /^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

/*
 * Would Windows go to another computer to open this path? \\?\X:\ and \\.\X:\ are drives of
 * this one, unless ".." leads out of them. \??\ is another spelling of \\?\.
 */
function isNetworkPath(path, platform = process.platform) {
  if (platform !== 'win32') return false;
  const p = String(path).replace(/\//g, '\\');
  if (!p.startsWith('\\\\') && !p.startsWith('\\??\\')) return false;
  return !/^(\\\\[?.]|\\\?\?)\\[A-Za-z]:\\/.test(p) || p.split('\\').includes('..');
}
/* The computer such a path points at, for the question about it. */
const networkHost = (path) => String(path).replace(/\//g, '\\')
  .replace(/^(?:(?:\\\\[?.]|\\\?\?)\\(?:UNC\\)?|\\\\)/i, '').split('\\')[0];

/* Turn an untrusted remote file name into a name that is safe to create on Windows. */
function safeLocalName(name) {
  let s = String(name).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
  if (s === '' || s === '.' || s === '..') s = '_';
  const stem = s.split('.')[0].replace(/ +$/, '');
  if (RESERVED.test(stem)) s = '_' + s;
  if (s.length > 200) {
    const ext = nodePath.extname(s).slice(0, 20);
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

/* Join and verify that the result stays inside the destination folder. */
function insideDir(dir, ...names) {
  const root = nodePath.resolve(dir);
  const full = nodePath.resolve(root, ...names);
  const rel = nodePath.relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(rel)) {
    throw new Error('Unsafe destination path');
  }
  return full;
}

/* A single remote entry name as sent by the server or typed by the user. */
function isEntryName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' &&
    !name.includes('/') && !name.includes('\0');
}

function joinRemote(dir, name) {
  if (!isEntryName(name)) throw new Error('Invalid file name');
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/* A remote path that may be put into a command: absolute, without control characters. */
function commandPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('The path must be absolute (start with /).');
  if (/[\x00-\x1f\x7f-\x9f]/.test(path)) throw new Error('The path contains control characters and cannot be used.');
  return path;
}

/* "cd" command for a POSIX shell. Control characters would act as key presses. */
function cdCommand(path) {
  if (typeof path !== 'string' || !path) throw new Error('Invalid path');
  if (/[\x00-\x1f\x7f-\x9f]/.test(path)) throw new Error('The path contains control characters and cannot be typed into the terminal.');
  return `cd ${quote(path)}\r`;
}

/*
 * The command that takes a new shell to a start folder. "~" stays outside the quotes, so
 * that the shell reads it; a relative folder is looked up from where the shell starts.
 */
function startCdCommand(path) {
  if (path === '~') return 'cd ~\r';
  if (typeof path === 'string' && path.startsWith('~/')) {
    const rest = path.slice(2).replace(/^\/+/, '');
    return rest ? `cd ~/${cdCommand(rest).slice(3)}` : 'cd ~\r';
  }
  const command = cdCommand(path);
  return path.startsWith('-') ? `cd -- ${command.slice(3)}` : command;
}

module.exports = { startCdCommand, posix, safeLocalName, insideDir, isEntryName, joinRemote, cdCommand, quote, commandPath, isNetworkPath, networkHost };
