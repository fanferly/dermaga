// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The processes started in a local terminal: which are running, and ending all of them.
 * info = { pid, started (ms), stamp }: the shell of one terminal. A process number can be
 * used again after its process ends, so the start time is compared before anything is ended.
 *
 * Linux: the shell leads its own session, so /proc tells what belongs to it, also after the
 * shell itself has ended. Windows: the process list of the system is read with PowerShell
 * by its full path, and followed from parent to child.
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const GRACE = 1500;
const QUERY_TIMEOUT = 10000;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/* ---------- Linux ---------- */
/* One line of /proc/<pid>/stat; the program name in brackets may hold anything. */
function parseStat(line) {
  const open = line.indexOf('(');
  const close = line.lastIndexOf(')');
  if (open < 0 || close < 0) return null;
  const f = line.slice(close + 2).split(' ');
  return {
    pid: Number(line.slice(0, open - 1)), comm: line.slice(open + 1, close), state: f[0],
    ppid: Number(f[1]), sid: Number(f[3]), tpgid: Number(f[5]), stamp: f[19],
  };
}

function statOf(pid) {
  try { return parseStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
}

function procTable() {
  const table = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const p = statOf(name);
    if (p) table.set(p.pid, p);
  }
  return table;
}

function linuxMembers(info, table) {
  const leader = table.get(info.pid);
  /* The number now belongs to someone else: nothing under it is ours. */
  if (leader && info.stamp && leader.stamp !== info.stamp) return [];
  const found = new Map();
  for (const p of table.values()) if (p.sid === info.pid && p.pid !== info.pid) found.set(p.pid, p);
  /* Children that made a session of their own are still found while their parent runs. */
  const parents = new Set([info.pid, ...found.keys()]);
  for (let added = true; added;) {
    added = false;
    for (const p of table.values()) {
      if (p.pid !== info.pid && !found.has(p.pid) && parents.has(p.ppid)) { found.set(p.pid, p); parents.add(p.pid); added = true; }
    }
  }
  return [...found.values()].filter((p) => p.state !== 'Z');
}

function createLinuxTree({ grace = GRACE } = {}) {
  const signal = (pid, name) => { try { process.kill(pid, name); } catch { /* already gone */ } };
  const alive = (p) => { const now = statOf(p.pid); return !!now && now.stamp === p.stamp && now.state !== 'Z'; };
  const everything = (info) => {
    const table = procTable();
    const leader = table.get(info.pid);
    const members = linuxMembers(info, table);
    if (leader && leader.stamp === info.stamp && leader.state !== 'Z') members.push(leader);
    return members;
  };

  return {
    stampOf: (pid) => statOf(pid)?.stamp || '',
    members: async (info) => linuxMembers(info, procTable()),
    /* Hang up as a closing terminal does, then end whatever ignores that. */
    async end(info) {
      const seen = new Map(everything(info).map((p) => [p.pid, p]));
      for (const pid of seen.keys()) { signal(pid, 'SIGHUP'); signal(pid, 'SIGCONT'); }
      const until = Date.now() + grace;
      while (Date.now() < until && [...seen.values()].some(alive)) await sleep(50);
      for (const p of everything(info)) seen.set(p.pid, p);
      for (const p of seen.values()) if (alive(p)) signal(p.pid, 'SIGKILL');
    },
    /* For the very end of the program, when nothing can be waited for. */
    endNow(info) {
      for (const p of everything(info)) signal(p.pid, 'SIGKILL');
    },
  };
}

/* ---------- Windows ---------- */
const QUERY = 'Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object ' +
  '{ \'{0} {1} {2} {3}\' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }), $_.Name }';

/* FILETIME (100 ns since 1601) to ms since 1970. */
const fromFileTime = (text) => (text === '0' ? 0 : Number(BigInt(text) / 10000n - 11644473600000n));

function parseProcessList(text) {
  const table = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(\d+) (\d+) (\d+) (.*)$/.exec(line);
    if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), created: fromFileTime(m[3]), name: m[4] });
  }
  if (!table.size) throw new Error('The process list is empty');
  return table;
}

/* Console hosts are part of the terminal itself, not programs someone started. */
const CONSOLE_HOST = /^(conhost|openconsole)\.exe$/i;

function windowsMembers(info, table) {
  const root = table.get(info.pid);
  if (root && root.created > info.started + 10000) return [];
  const found = [];
  const seen = new Set([info.pid]);
  const queue = [{ pid: info.pid, created: root?.created || info.started - 10000 }];
  while (queue.length) {
    const parent = queue.shift();
    for (const p of table.values()) {
      /* A child cannot be older than its parent; an older one belongs to an earlier owner of the number. */
      if (p.ppid !== parent.pid || seen.has(p.pid) || (p.created && p.created < parent.created - 1)) continue;
      seen.add(p.pid);
      queue.push(p);
      if (!CONSOLE_HOST.test(p.name)) found.push(p);
    }
  }
  return found;
}

function createWindowsTree({ env = process.env, run } = {}) {
  const system = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const taskkill = path.win32.join(system, 'System32', 'taskkill.exe');
  /* PowerShell 7 leaves a module path behind that Windows PowerShell cannot use. */
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  const query = run || (() => new Promise((resolve, reject) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', QUERY], { env: clean, windowsHide: true, timeout: QUERY_TIMEOUT, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  }));
  /* Closing several tabs at once asks once. */
  let shared = null;
  const table = () => {
    if (!shared || Date.now() - shared.at > 300) shared = { at: Date.now(), value: Promise.resolve().then(query).then(parseProcessList) };
    return shared.value;
  };
  const kill = (pid) => { try { process.kill(pid); } catch { /* already gone */ } };
  const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  return {
    stampOf: () => '',
    members: async (info) => windowsMembers(info, await table()),
    async end(info) {
      shared = null;
      try {
        const list = await table();
        for (const p of windowsMembers(info, list)) kill(p.pid);
      } catch {
        /* Without the list, the tree can still be ended while the shell runs. */
        if (running(info.pid)) await new Promise((resolve) => { execFile(taskkill, ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true }, () => resolve()); });
      }
    },
    endNow(info) {
      if (!running(info.pid)) return;
      try { execFileSync(taskkill, ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: QUERY_TIMEOUT }); } catch { /* already gone */ }
    },
  };
}

const createTree = (platform = process.platform) => (platform === 'win32' ? createWindowsTree() : createLinuxTree());

module.exports = { createTree, createLinuxTree, createWindowsTree, linuxMembers, windowsMembers, parseStat, parseProcessList, statOf };
