// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The shells of this computer and what differs between them: where they are, how they are
 * started, the environment they get and how a "change folder" command is written for them.
 * Programs come from fixed system folders or a bounded lookup, never from a search of PATH.
 */
const fs = require('fs');
const os = require('os');
const nodePath = require('path');
const { cdCommand } = require('./paths');
const { parseRegValue } = require('./editors');
const { isDistroName } = require('./store');

const win = nodePath.win32;
const WSL_WAIT = 5000;
const APP_PATHS = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe';

/* The Store version of PowerShell 7 is a link that only lstat can see. */
const there = (file) => { try { fs.lstatSync(file); return true; } catch { return false; } };
const within = (promise, ms, fallback) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms, fallback);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(fallback); });
});

async function findPwsh({ env, exists, runReg }) {
  for (const root of [env.ProgramW6432, env.ProgramFiles]) {
    if (!root) continue;
    const exe = win.join(root, 'PowerShell', '7', 'pwsh.exe');
    if (exists(exe)) return exe;
  }
  for (const hive of ['HKLM', 'HKCU']) {
    const value = parseRegValue(await runReg(['query', `${hive}\\${APP_PATHS}`, '/ve']).catch(() => ''));
    if (value && /^[a-z]:\\[^\x00-\x1f]*\\pwsh\.exe$/i.test(value) && exists(value)) return value;
  }
  if (env.LOCALAPPDATA) {
    const alias = win.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe');
    if (exists(alias)) return alias;
  }
  return null;
}

/* How paths must be quoted for a shell, by its program name; null when that is not known. */
function familyOf(file) {
  const name = nodePath.posix.basename(file);
  if (/^(bash|sh|dash|zsh|ksh|ksh93|mksh|ash|rbash)$/.test(name)) return 'posix';
  if (name === 'fish') return 'fish';
  if (/^t?csh$/.test(name)) return 'csh';
  return null;
}

/* The login shell of the account, else $SHELL, else /bin/sh. */
function loginShell({ env, exists, userShell }) {
  const usable = (s) => typeof s === 'string' && s.startsWith('/') && !/\/(nologin|false)$/.test(s) && exists(s);
  let account = userShell;
  if (account === undefined) { try { account = os.userInfo().shell; } catch { account = null; } }
  return [account, env.SHELL, '/bin/sh'].find(usable) || null;
}

/* {id, kind, name, file, args, family, distro?}. The window only ever gets id, kind and name. */
async function findShells({ platform = process.platform, env = process.env, exists = there, runReg = async () => '', wsl = null, userShell, wslWait = WSL_WAIT } = {}) {
  const out = [];
  if (platform === 'win32') {
    const system = env.SystemRoot || 'C:\\Windows';
    const pwsh = await findPwsh({ env, exists, runReg });
    if (pwsh) out.push({ id: 'pwsh', kind: 'pwsh', name: 'PowerShell 7', file: pwsh, args: [], family: 'powershell' });
    const powershell = win.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (exists(powershell)) {
      /* Text is exchanged as UTF-8; the user's profile is not touched. */
      const utf8 = '$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding';
      out.push({ id: 'powershell', kind: 'powershell', name: 'Windows PowerShell', file: powershell, args: ['-NoExit', '-Command', utf8], family: 'powershell' });
    }
    const cmd = win.join(system, 'System32', 'cmd.exe');
    if (exists(cmd)) out.push({ id: 'cmd', kind: 'cmd', name: 'Command Prompt', file: cmd, args: ['/K', 'chcp 65001 >nul'], family: 'cmd' });
  } else {
    const file = loginShell({ env, exists, userShell });
    if (file) out.push({ id: 'login', kind: 'login', name: nodePath.posix.basename(file), file, args: ['-l'], family: familyOf(file) });
  }
  if (wsl) {
    const { distros } = await within(wsl.list(), wslWait, { distros: [] });
    for (const distro of distros.filter(isDistroName)) {
      out.push({ id: `wsl:${distro}`, kind: 'wsl', name: `WSL: ${distro}`, file: wsl.exe, args: ['-d', distro, '--cd', '~'], family: 'wsl', distro });
    }
  }
  return out;
}

/* Variables of this program that must not reach the programs started in a terminal. */
function cleanEnv(source, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(ELECTRON_|NODE_|npm_|DERMAGA_)/i.test(key) || ['CHROME_DESKTOP', 'CHROME_CRASHPAD_PIPE_NAME'].includes(key)) continue;
    env[key] = value;
  }
  if (platform === 'win32') return env;
  /* Electron renames this one and keeps the original aside. */
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined) env.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP;
  delete env.ORIGINAL_XDG_CURRENT_DESKTOP;
  /* An AppImage puts its own folder into the search paths. */
  if (env.APPDIR) {
    for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
      if (env[key] === undefined) continue;
      const kept = env[key].split(':').filter((p) => p !== env.APPDIR && !p.startsWith(`${env.APPDIR}/`));
      if (kept.length && kept.some(Boolean)) env[key] = kept.join(':');
      else delete env[key];
    }
  }
  for (const key of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'TERMCAP', 'LINES', 'COLUMNS', 'TMUX', 'TMUX_PANE', 'STY', 'WINDOW']) delete env[key];
  return env;
}

/* The environment of a new terminal. */
function shellEnv(source, platform = process.platform) {
  const env = cleanEnv(source, platform);
  env.COLORTERM = 'truecolor';
  if (platform !== 'win32') {
    env.TERM = 'xterm-256color';
    const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
    if (!locale || locale === 'C' || locale === 'POSIX') {
      delete env.LC_ALL;
      env.LC_CTYPE = 'C.UTF-8';
    }
  }
  return env;
}

/* A Windows path as it is seen inside a distribution, with the usual automatic mounts. */
function wslPath(path, distro) {
  const drive = /^([a-z]):\\(.*)$/i.exec(path);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`.replace(/(.)\/$/, '$1');
  const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(\\.*)?$/i.exec(path);
  if (unc && distro && unc[1].toLowerCase() === distro.toLowerCase()) return (unc[2] || '\\').replace(/\\/g, '/');
  throw new Error('This folder cannot be reached from the distribution.');
}

/*
 * The "change folder" line to type into a shell, with its Enter. Whatever cannot be written
 * so that the shell takes it literally is refused.
 */
function quoteCd(shell, path) {
  const { family } = shell;
  if (typeof path !== 'string' || !path) throw new Error('Invalid path');
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(path)) throw new Error('The path contains control characters and cannot be typed into the terminal.');
  /* PowerShell treats the typographic quotes like the plain one. */
  if (family === 'powershell') return `Set-Location -LiteralPath '${path.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'\r`;
  if (family === 'cmd') {
    if (/^\\\\/.test(path)) throw new Error('Command Prompt cannot open a network folder.');
    if (/[%"]/.test(path)) throw new Error('The path contains % or " and cannot be typed safely into Command Prompt.');
    return `cd /d "${path}"\r`;
  }
  if (family === 'wsl') return cdCommand(wslPath(path, shell.distro));
  if (family === 'posix') return cdCommand(path);
  if (family === 'fish') return `cd '${path.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'\r`;
  /* csh expands "!" even between single quotes. */
  if (family === 'csh' && !path.includes('!')) return cdCommand(path);
  throw new Error('This path cannot be typed safely into this shell.');
}

module.exports = { findShells, cleanEnv, shellEnv, quoteCd, wslPath, familyOf };
