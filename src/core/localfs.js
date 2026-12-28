// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The local computer as the window may see it: list, new folder, rename, Recycle Bin and
 * reveal. Nothing here reads file contents or runs a file. `trash` and `reveal` are injected.
 */
const fs = require('fs');
const nodePath = require('path');
const { safeLocalName, isEntryName } = require('./paths');
const { pool } = require('./files');

const fsp = fs.promises;
const DRIVE_TIMEOUT = 1500;
/* Windows keeps "hidden" in an attribute that Node cannot read; these are the usual ones. */
const WINDOWS_HIDDEN = /^(desktop\.ini|thumbs\.db|ntuser\..*|\$recycle\.bin|system volume information|pagefile\.sys|hiberfil\.sys|swapfile\.sys)$/i;

/* Links that Windows keeps in a user profile for old programs; they cannot be opened. */
const LEGACY_LINKS = /^(application data|cookies|local settings|my documents|nethood|printhood|recent|sendto|start menu|templates)$/i;

const isUnc = (p) => /^[\\/]{2}/.test(p);
const isHiddenName = (name, platform, isLink = false) => name.startsWith('.') ||
  (platform === 'win32' && (WINDOWS_HIDDEN.test(name) || name.toLowerCase() === 'appdata' || (isLink && LEGACY_LINKS.test(name))));

/* An absolute, normalised local path. Device paths are always refused. */
function cleanPath(input, platform = process.platform) {
  if (typeof input !== 'string' || !input || input.length > 32000) throw new Error('Invalid folder path');
  if (/[\x00-\x1f]/.test(input)) throw new Error('The path contains control characters.');
  if (platform !== 'win32') {
    if (!input.startsWith('/')) throw new Error('Enter a full path, starting with /.');
    return nodePath.posix.resolve(input);
  }
  const p = nodePath.win32;
  if (/^[\\/]{2}[.?]([\\/]|$)/.test(input) || /^[\\/]\?\?[\\/]/.test(input)) throw new Error('Device paths are not allowed.');
  let value = input;
  if (/^[a-z]:$/i.test(value)) value += '\\';
  const drive = /^[a-z]:[\\/]/i.test(value);
  if (!drive && !/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(value)) throw new Error('Enter a full path, such as C:\\Folder.');
  if ((drive ? value.slice(2) : value).includes(':')) throw new Error('The path is not valid.');
  const out = p.normalize(value);
  if (/^\\\\[.?](\\|$)/.test(out)) throw new Error('Device paths are not allowed.');
  return out.length > p.parse(out).root.length ? out.replace(/\\+$/, '') : out;
}

/* A new name typed by the user. */
function cleanName(name, platform = process.platform) {
  if (!isEntryName(name) || name.length > 255) throw new Error('This name is not allowed.');
  if (platform === 'win32' && safeLocalName(name) !== name && !(name.length > 200 && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name))) {
    throw new Error('Windows does not allow this name.');
  }
  return name;
}

/* An existing entry, taken from a listing: any name that cannot leave the folder. */
function entryName(name, platform = process.platform) {
  if (!isEntryName(name) || (platform === 'win32' && /[\\:]/.test(name))) throw new Error('Invalid file name');
  return name;
}

const uncShare = (p) => (/^\\\\[^\\]+\\[^\\]+/.exec(p) || [''])[0].toLowerCase();

function createLocal({ platform = process.platform, trash, reveal, places = () => [] }) {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const typedShares = new Set();

  /* A network path is used only after the user has typed it (or a folder of the same share). */
  function check(input, { typed = false } = {}) {
    const out = cleanPath(input, platform);
    if (platform === 'win32' && isUnc(out)) {
      if (typed) typedShares.add(uncShare(out));
      else if (!typedShares.has(uncShare(out))) throw new Error('Type a network path in the path box to open it.');
    }
    return out;
  }

  const parentOf = (dir) => (p.dirname(dir) === dir ? null : p.dirname(dir));
  const explain = (e, what) => {
    const known = { ENOENT: 'File or folder not found', EACCES: 'Permission denied', EPERM: 'Permission denied', ENOTDIR: 'Not a folder', EEXIST: 'This name already exists', EBUSY: 'The file is in use', ENOTEMPTY: 'This name already exists' };
    return new Error(`${what}: ${known[e.code] || e.message}`);
  };

  async function list(input, options) {
    const dir = check(input, options);
    let names;
    try {
      if (!(await fsp.stat(dir)).isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' });
      names = await fsp.readdir(dir);
    } catch (e) {
      throw explain(e, `Cannot open ${dir}`);
    }
    const entries = [];
    await pool(names, 64, async (name) => {
      const full = p.join(dir, name);
      const entry = { name, size: 0, mtime: 0, type: 'file', hidden: isHiddenName(name, platform) };
      try {
        const st = await fsp.lstat(full);
        entry.mtime = Math.floor(st.mtimeMs / 1000);
        entry.size = st.size;
        /* Junctions are reported as links too. */
        if (st.isSymbolicLink()) {
          entry.type = 'link';
          entry.hidden = isHiddenName(name, platform, true);
          try {
            const target = await fsp.stat(full);
            entry.targetDir = target.isDirectory();
            entry.size = target.size;
          } catch { entry.broken = true; }
        } else if (st.isDirectory()) entry.type = 'dir';
      } catch { /* a locked system file is still listed */ }
      entries.push(entry);
    });
    return { path: dir, parent: parentOf(dir), entries };
  }

  async function drives() {
    if (platform !== 'win32') return ['/'];
    const probe = (letter) => new Promise((resolve) => {
      const root = `${letter}:\\`;
      /* A disconnected network drive can take very long to answer. */
      const timer = setTimeout(() => resolve(root), DRIVE_TIMEOUT);
      fs.stat(root, (err) => { clearTimeout(timer); resolve(err && err.code === 'ENOENT' ? null : root); });
    });
    return (await Promise.all([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(probe))).filter(Boolean);
  }

  const paths = (dir, names) => {
    const base = check(dir);
    return names.map((n) => p.join(base, entryName(n, platform)));
  };

  return {
    check,
    list,
    paths,
    parentOf,
    roots: async () => ({ drives: await drives(), places: places() }),
    async mkdir(dir, name) {
      const target = p.join(check(dir), cleanName(name, platform));
      await fsp.mkdir(target).catch((e) => { throw explain(e, 'Could not create the folder'); });
    },
    async rename(dir, from, to) {
      const [source] = paths(dir, [from]);
      const target = p.join(check(dir), cleanName(to, platform));
      /* fs.rename replaces files silently. A change of letter case only is the same file. */
      const there = await fsp.lstat(target).catch((e) => { if (e.code === 'ENOENT') return null; throw explain(e, 'Could not rename'); });
      if (there && !(from.toLowerCase() === to.toLowerCase() && there.ino === (await fsp.lstat(source)).ino)) throw new Error(`"${to}" already exists`);
      await fsp.rename(source, target).catch((e) => { throw explain(e, 'Could not rename'); });
    },
    /* Recycle Bin only. There is no permanent delete. */
    async trash(dir, names) {
      const targets = paths(dir, names);
      const failed = [];
      for (const target of targets) {
        try {
          if (platform === 'win32' && isUnc(target)) throw new Error('network folders have no Recycle Bin');
          await trash(target);
        } catch (e) {
          failed.push(`${p.basename(target)} (${e.message})`);
        }
      }
      if (failed.length) throw new Error(`Not moved to the Recycle Bin: ${failed.join('; ')}`);
    },
    /* A listed entry that is a regular file, or a link to one. */
    async file(dir, name) {
      const [path] = paths(dir, [name]);
      const st = await fsp.stat(path).catch((e) => { throw explain(e, `Cannot open ${name}`); });
      if (!st.isFile()) throw new Error(`Cannot open ${name}: Only regular files can be edited`);
      return { path, size: st.size };
    },
    reveal(dir, name) {
      reveal(name ? paths(dir, [name])[0] : check(dir));
    },
  };
}

module.exports = { createLocal, cleanPath, cleanName, entryName, isHiddenName };
