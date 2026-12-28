// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Finding and starting external editors. reg.exe and spawn are injected. */
const fs = require('fs');
const nodePath = require('path');
const win = nodePath.win32;

const APP_PATHS = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\notepad++.exe';

/* The default value in "reg query <key> /ve" output; the value name is localised. */
function parseRegValue(text) {
  const m = /^\s+.*?\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(text));
  return m ? m[1].replace(/^"(.*)"$/, '$1') : null;
}

const isExe = (p) => typeof p === 'string' && /^[a-z]:\\/i.test(p) && /\.exe$/i.test(p) && !/[\x00-\x1f]/.test(p);

/* runReg(args) resolves with the output of reg.exe, or '' when the key does not exist. */
async function findNotepadPlusPlus({ platform = process.platform, env = process.env, exists = fs.existsSync, runReg }) {
  if (platform !== 'win32') return null;
  for (const root of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (!root) continue;
    const exe = win.join(root, 'Notepad++', 'notepad++.exe');
    if (exists(exe)) return exe;
  }
  for (const hive of ['HKLM', 'HKCU']) {
    const value = parseRegValue(await runReg(['query', `${hive}\\${APP_PATHS}`, '/ve']).catch(() => ''));
    if (isExe(value) && win.basename(value).toLowerCase() === 'notepad++.exe' && exists(value)) return value;
  }
  return null;
}

/* Common editors of a Linux desktop, at the places their packages put them. */
const LINUX_EDITORS = {
  gedit: ['/usr/bin/gedit'],
  'gnome-text-editor': ['/usr/bin/gnome-text-editor'],
  kate: ['/usr/bin/kate'],
  mousepad: ['/usr/bin/mousepad'],
  code: ['/usr/bin/code', '/snap/bin/code'],
};
const NAMES = { 'notepad++': 'Notepad++', notepad: 'Notepad', gedit: 'gedit', 'gnome-text-editor': 'Text Editor', kate: 'Kate', mousepad: 'Mousepad', code: 'Visual Studio Code' };

async function findEditors(options) {
  const { platform = process.platform, env = process.env, exists = fs.existsSync } = options;
  const out = {};
  if (platform === 'linux') {
    for (const [id, places] of Object.entries(LINUX_EDITORS)) {
      const found = places.find((p) => exists(p));
      if (found) out[id] = found;
    }
  }
  const plus = await findNotepadPlusPlus(options);
  if (plus) out['notepad++'] = plus;
  if (platform === 'win32') {
    const notepad = win.join(env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
    if (exists(notepad)) out.notepad = notepad;
  }
  return out;
}

/* A program the user picked in the file dialog. */
function checkProgram(path, platform = process.platform, exists = fs.existsSync) {
  const ok = platform === 'win32' ? isExe(path) : typeof path === 'string' && path.startsWith('/');
  if (!ok || !exists(path)) throw new Error(platform === 'win32' ? 'Choose a program (.exe) on this computer.' : 'Choose a program on this computer.');
  return path;
}

/* The program path for a menu choice, or null when the user still has to pick one. */
function pick(choice, found, settings) {
  if (Object.hasOwn(NAMES, choice)) {
    if (!found[choice]) throw new Error(`${NAMES[choice]} was not found on this computer.`);
    return found[choice];
  }
  if (choice !== 'default') throw new Error('Unknown editor');
  if (settings.editor === 'custom' && settings.editorPath) return settings.editorPath;
  return found[settings.editor] || found['notepad++'] || found.notepad || Object.values(found)[0] || null;
}

/* Argument array, no shell, detached: the file name can never become a command. */
function launch(spawn, exe, file, env) {
  return new Promise((resolve, reject) => {
    const failed = (e) => reject(new Error(`Could not start ${nodePath.basename(exe)} (${e.code || e.message})`));
    try {
      const child = spawn(exe, [file], { detached: true, stdio: 'ignore', shell: false, ...(env ? { env } : {}) });
      child.once('error', failed);
      child.once('spawn', () => { child.unref(); resolve(); });
    } catch (e) {
      failed(e);
    }
  });
}

module.exports = { findEditors, findNotepadPlusPlus, parseRegValue, checkProgram, pick, launch, NAMES };
