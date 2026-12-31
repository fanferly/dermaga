// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Section 19: local terminals, and what Linux needs. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { findShells, cleanEnv, shellEnv, quoteCd, wslPath, familyOf } = require('../src/core/shells');
const { LocalSession, parseOscCwd } = require('../src/core/localshell');
const ptree = require('../src/core/ptree');
const editors = require('../src/core/editors');
const { createStore } = require('../src/core/store');
const { HIGH_WATER } = require('../src/core/flow');

const made = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-term-'))); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}
/* The pseudo-terminal tests run the real module and read /proc; Windows has its own smoke test. */
const NOT_LINUX = process.platform !== 'linux' && 'needs Linux';

const winEnv = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', ProgramW6432: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', Path: 'C:\\evil', PATH: 'C:\\evil' };
const system = 'C:\\Windows\\System32';
const powershell = `${system}\\WindowsPowerShell\\v1.0\\powershell.exe`;

test('shells on Windows: fixed places and App Paths only, never PATH', async () => {
  const asked = [];
  const look = (files) => (file) => { asked.push(file); return files.includes(file); };
  const wsl = { exe: `${system}\\wsl.exe`, list: async () => ({ distros: ['Ubuntu', 'My Distro', '-evil', 'a"b'], skipped: 0 }) };
  const all = await findShells({ platform: 'win32', env: winEnv, wsl, exists: look(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', powershell, `${system}\\cmd.exe`]) });
  assert.deepStrictEqual(all.map((s) => s.id), ['pwsh', 'powershell', 'cmd', 'wsl:Ubuntu', 'wsl:My Distro']);
  assert.deepStrictEqual(all.map((s) => s.name), ['PowerShell 7', 'Windows PowerShell', 'Command Prompt', 'WSL: Ubuntu', 'WSL: My Distro']);
  assert.deepStrictEqual(all[4].args, ['-d', 'My Distro', '--cd', '~']);
  assert.ok(all.every((s) => path.win32.isAbsolute(s.file)));
  assert.ok(!asked.some((f) => f.includes('evil')));

  const custom = 'D:\\Tools\\PowerShell\\pwsh.exe';
  const reg = async (args) => (args[1].startsWith('HKCU') ? `    (Default)    REG_SZ    ${custom}\r\n` : '');
  const byReg = await findShells({ platform: 'win32', env: winEnv, exists: look([custom]), runReg: reg });
  assert.deepStrictEqual(byReg.map((s) => [s.id, s.file]), [['pwsh', custom]]);
  for (const bad of ['pwsh.exe', 'D:\\x\\calc.exe', '\\\\host\\share\\pwsh.exe']) {
    const none = await findShells({ platform: 'win32', env: winEnv, exists: () => false, runReg: async () => `    (Default)    REG_SZ    ${bad}\r\n` });
    assert.deepStrictEqual(none, [], bad);
  }
  const alias = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
  assert.strictEqual((await findShells({ platform: 'win32', env: winEnv, exists: look([alias]) }))[0].file, alias);

  /* A WSL that does not answer, or fails, never holds up the other shells. */
  for (const list of [() => new Promise(() => {}), async () => { throw new Error('WSL is not installed'); }]) {
    const some = await findShells({ platform: 'win32', env: winEnv, exists: look([`${system}\\cmd.exe`]), wsl: { exe: 'x', list }, wslWait: 50 });
    assert.deepStrictEqual(some.map((s) => s.id), ['cmd']);
  }
});

test('shells on Linux: the login shell of the account', async () => {
  const exists = (f) => ['/usr/bin/zsh', '/bin/bash', '/bin/sh'].includes(f);
  const login = async (userShell, env = {}) => (await findShells({ platform: 'linux', env, exists, userShell }))[0];
  assert.deepStrictEqual(await login('/usr/bin/zsh'), { id: 'login', kind: 'login', name: 'zsh', file: '/usr/bin/zsh', args: ['-l'], family: 'posix' });
  assert.strictEqual((await login('/usr/sbin/nologin', { SHELL: '/bin/bash' })).file, '/bin/bash');
  assert.strictEqual((await login('/bin/false', { SHELL: 'bash' })).file, '/bin/sh');
  assert.deepStrictEqual(['fish', 'tcsh', 'nu'].map((n) => familyOf(`/usr/bin/${n}`)), ['fish', 'csh', null]);
});

test('the environment of a terminal has nothing of this program in it', () => {
  const source = {
    PATH: '/tmp/.mount_x:/tmp/.mount_x/usr/sbin:/usr/bin', LD_LIBRARY_PATH: '/tmp/.mount_x/usr/lib', APPDIR: '/tmp/.mount_x', APPIMAGE: '/home/me/D.AppImage',
    ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'production', NODE_OPTIONS: '--x', npm_config_x: '1', DERMAGA_WSL: '/x', CHROME_DESKTOP: 'd', ORIGINAL_XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
    XDG_CURRENT_DESKTOP: 'Unity', HOME: '/home/me', TERM: 'dumb',
  };
  assert.deepStrictEqual(shellEnv(source, 'linux'), { PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', HOME: '/home/me', TERM: 'xterm-256color', COLORTERM: 'truecolor', LC_CTYPE: 'C.UTF-8' });
  assert.strictEqual(shellEnv({ LANG: 'id_ID.UTF-8' }, 'linux').LC_CTYPE, undefined);
  assert.deepStrictEqual(shellEnv({ Path: 'C:\\x', ELECTRON_NO_ASAR: '1', NODE_PATH: 'y' }, 'win32'), { Path: 'C:\\x', COLORTERM: 'truecolor' });
  assert.strictEqual(cleanEnv(source, 'linux').TERM, 'dumb');
});

test('"Open in terminal" quotes for each shell and refuses what cannot be quoted', () => {
  const cd = (family, p, distro) => quoteCd({ family, distro }, p);
  assert.strictEqual(cd('powershell', "C:\\it's \u2018here\u2019 $(x) `n"), "Set-Location -LiteralPath 'C:\\it''s \u2018\u2018here\u2019\u2019 $(x) `n'\r");
  assert.strictEqual(cd('cmd', "C:\\a & b ^ (c) 'd' !"), "cd /d \"C:\\a & b ^ (c) 'd' !\"\r");
  for (const bad of ['C:\\100%', 'C:\\a"b', '\\\\server\\share']) assert.throws(() => cd('cmd', bad), /Command Prompt|cannot be typed/);
  for (const family of ['powershell', 'cmd', 'posix', 'fish', 'csh']) {
    for (const bad of ['/a\nb', '/a\x1b[201~', '/a\u0085', '/a\u2028b', '']) assert.throws(() => cd(family, bad), /path/i, `${family} ${JSON.stringify(bad)}`);
  }
  assert.strictEqual(cd('fish', "/a\\b'c"), "cd '/a\\\\b\\'c'\r");
  assert.throws(() => cd('csh', '/a!b'), /safely/);
  assert.throws(() => cd(null, '/a'), /safely/);
  assert.strictEqual(cd('wsl', 'C:\\Users\\me\\x y', 'Ubuntu'), "cd '/mnt/c/Users/me/x y'\r");
  assert.strictEqual(wslPath('D:\\', 'Ubuntu'), '/mnt/d');
  assert.strictEqual(wslPath('\\\\wsl.localhost\\Ubuntu\\home\\me', 'ubuntu'), '/home/me');
  assert.throws(() => wslPath('\\\\wsl.localhost\\Debian\\home', 'Ubuntu'), /cannot be reached/);
  assert.throws(() => wslPath('\\\\nas\\files', 'Ubuntu'), /cannot be reached/);
});

test('"Open in terminal": real shells take the quoted folder literally', { skip: NOT_LINUX }, () => {
  const root = tmp();
  for (const name of ["it's here", '$(touch ran) `touch ran`', 'a\\b\\\\c', '-n;x&y|z', 'spasi  dua', 'ünï']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const shell of ['/bin/bash', '/bin/sh']) {
      const line = quoteCd({ family: 'posix' }, dir).replace(/\r$/, '');
      assert.strictEqual(execFileSync(shell, ['-c', `${line} && pwd`], { cwd: root }).toString(), `${dir}\n`, `${shell} ${name}`);
    }
  }
  assert.ok(!fs.readdirSync(root).includes('ran'));
});

test('the folder a Windows shell reports: only a folder on a drive is taken', () => {
  assert.strictEqual(parseOscCwd('x\x1b]9;9;"C:\\Users\\me"\x07y'), 'C:\\Users\\me');
  assert.strictEqual(parseOscCwd('\x1b]9;9;D:\\a b\x1b\\'), 'D:\\a b');
  assert.strictEqual(parseOscCwd('\x1b]9;9;C:\\one\x07\x1b]7;file://pc/C:/two%20words\x07'), 'C:\\two words');
  for (const bad of ['\x1b]9;9;\\\\attacker\\share\x07', '\x1b]7;file://host//attacker/share\x07', '\x1b]9;9;relative\x07', '\x1b]7;file:///C:/%E0%A4%A\x07', '\x1b]9;4;1;50\x07', 'C:\\plain']) {
    assert.strictEqual(parseOscCwd(bad), null, JSON.stringify(bad));
  }
});

test('Windows process tree: children only, and never those of a reused number', async () => {
  const at = (ms) => String((BigInt(ms) + 11644473600000n) * 10000n);
  const text = [`100 4 ${at(1000000)} cmd.exe`, `101 100 ${at(1001000)} node.exe`, `102 101 ${at(1002000)} ping.exe`, `103 100 ${at(1000500)} conhost.exe`,
    `104 100 ${at(5000)} older.exe`, `200 4 ${at(900000)} other.exe`, ''].join('\r\n');
  const table = ptree.parseProcessList(text);
  const info = { pid: 100, started: 1000100 };
  assert.deepStrictEqual(ptree.windowsMembers(info, table).map((p) => p.pid), [101, 102]);
  table.delete(100);
  assert.deepStrictEqual(ptree.windowsMembers(info, table).map((p) => p.pid), [101, 102], 'the shell has ended, its children have not');
  table.set(100, { pid: 100, ppid: 4, created: 9000000, name: 'new.exe' });
  assert.deepStrictEqual(ptree.windowsMembers(info, table), []);
  assert.throws(() => ptree.parseProcessList('nothing'), /empty/);
  const failing = ptree.createWindowsTree({ env: winEnv, run: async () => { throw new Error('no PowerShell'); } });
  await assert.rejects(failing.members(info));
  const session = new LocalSession({ shell: { family: 'cmd', name: 'Command Prompt' }, tree: failing, platform: 'win32' });
  session.pty = {};
  session.runs = [info];
  assert.strictEqual(await session.busy(), true, 'when it cannot be told, closing asks');
});

/* A stand-in for node-pty as it behaves on Windows: text, not bytes. */
function fakeWindowsPty() {
  const calls = { spawned: [], killed: 0, sizes: [], paused: 0, resumed: 0 };
  const pty = {
    spawn(file, args, options) {
      const listeners = {};
      const child = {
        pid: 4000,
        onData: (f) => { listeners.data = f; },
        onExit: (f) => { listeners.exit = f; },
        write: () => {},
        resize: (c, r) => calls.sizes.push([c, r]),
        pause: () => calls.paused++,
        resume: () => calls.resumed++,
        kill: () => calls.killed++,
        _agent: { exitCode: 7, _$onProcessExit: () => {} },
      };
      calls.spawned.push({ file, args, options, listeners, child });
      return child;
    },
  };
  return { pty, calls };
}
const quietTree = { stampOf: () => '', members: async () => [], end: async () => {}, endNow: () => {} };

test('a terminal on Windows: ConPTY from the package, text as bytes, exit code, folder, pressure', async () => {
  const { pty, calls } = fakeWindowsPty();
  const session = new LocalSession({ shell: { id: 'cmd', name: 'Command Prompt', file: `${system}\\cmd.exe`, args: [], family: 'cmd' }, home: 'C:\\Users\\me', env: winEnv, platform: 'win32', pty, tree: quietTree });
  const statuses = [];
  const data = [];
  session.on('status', (s, m) => statuses.push([s, m]));
  session.on('data', (d) => data.push(d));
  session.connect();
  const [first] = calls.spawned;
  assert.deepStrictEqual([first.options.useConptyDll, first.options.cwd, first.options.env.TERM, 'encoding' in first.options], [true, 'C:\\Users\\me', undefined, false]);
  assert.deepStrictEqual(await session.terminalCwd(), { supported: true, path: 'C:\\Users\\me' });
  first.listeners.data('héllo \x1b]9;9;"C:\\Wind');
  first.listeners.data('ows"\x07');
  assert.ok(Buffer.isBuffer(data[0]) && data[0].toString() === 'héllo \x1b]9;9;"C:\\Wind');
  assert.strictEqual((await session.terminalCwd()).path, 'C:\\Windows');
  first.listeners.data('x'.repeat(HIGH_WATER + 1));
  assert.strictEqual(calls.paused, 1);
  session.ack(HIGH_WATER + 1000);
  assert.strictEqual(calls.resumed, 1);
  first.listeners.exit({ exitCode: undefined });
  await until(() => statuses.at(-1)[0] === 'closed', 'the exit');
  assert.deepStrictEqual([statuses.at(-1)[1], session.exitCode], ['Process ended (exit 7)', 7]);
  assert.strictEqual(calls.killed, 1, 'the pseudo-console is released');

  /* The process has ended but the output stays open: the exit is still reported. */
  session.connect();
  calls.spawned[1].child._agent._$onProcessExit(3);
  await until(() => statuses.at(-1)[1] === 'Process ended (exit 3)', 'the exit', 5000);
});

test('settings and editors for Linux', async () => {
  const dir = tmp();
  createStore(dir).setSettings({ pinLocal: true, lastShell: 'wsl:Ubuntu', editor: 'kate' });
  const s = createStore(dir).settings();
  assert.deepStrictEqual([s.pinLocal, s.lastShell, s.editor], [true, 'wsl:Ubuntu', 'kate']);
  const found = await editors.findEditors({ platform: 'linux', exists: (p) => ['/usr/bin/gedit', '/snap/bin/code'].includes(p) });
  assert.deepStrictEqual(found, { gedit: '/usr/bin/gedit', code: '/snap/bin/code' });
  assert.strictEqual(editors.pick('default', found, { editor: 'auto' }), '/usr/bin/gedit');
  assert.strictEqual(editors.pick('code', found, {}), '/snap/bin/code');
  assert.throws(() => editors.pick('kate', found, {}), /Kate was not found/);
});

/* ---------- the real module, on Linux ---------- */
const alive = (pid) => { const s = ptree.statOf(pid); return !!s && s.state !== 'Z'; };

// A failed test must not leave a shell behind: the run would never end.
const opened = [];
test.afterEach(() => { for (const session of opened.splice(0)) session.endNow(); });

function open(extra = {}) {
  const home = tmp();
  const shell = { id: 'login', name: 'bash', file: '/bin/bash', args: ['--norc', '--noprofile', '-i'], family: 'posix' };
  const session = new LocalSession({ shell, home, env: { PATH: process.env.PATH, HOME: home, PS1: '$ ' }, ...extra });
  opened.push(session);
  const out = { text: '', statuses: [] };
  session.on('data', (d) => { out.text += d.toString('utf8'); if (out.ack !== false) session.ack(d.length); });
  session.on('status', (s, m) => out.statuses.push([s, m]));
  session.connect();
  const run = (command) => session.write(`${command}\r`);
  const see = (pattern) => until(() => pattern.test(out.text), `${pattern} in ${JSON.stringify(out.text.slice(-300))}`);
  const pid = async (command) => {
    const tag = `P${Math.random().toString(36).slice(2, 8)}`;
    run(`${command} echo ${tag}=$!`);
    await see(new RegExp(`${tag}=\\d+`));
    return Number(new RegExp(`${tag}=(\\d+)`).exec(out.text)[1]);
  };
  return { session, out, run, see, pid, home };
}

test('local terminal: run, size, UTF-8, folder, exit code and restart', { skip: NOT_LINUX }, async () => {
  const t = open();
  assert.strictEqual(t.session.status, 'connected');
  t.run('echo $((6*7))-ünï $TERM $COLORTERM');
  await t.see(/42-ünï xterm-256color truecolor/);
  t.session.resize(101, 33);
  t.run('echo size: $(stty size)');
  await t.see(/size: 33 101/);
  assert.strictEqual(await t.session.busy(), false, 'an idle shell is not asked about');
  assert.deepStrictEqual(await t.session.terminalCwd(), { supported: true, path: t.home });
  t.run('mkdir sub && cd sub && echo there');
  await t.see(/there\r\n/);
  await until(async () => (await t.session.terminalCwd()).path === path.join(t.home, 'sub'), 'the folder');
  t.run('bash --norc --noprofile');
  t.run('cd / && echo nested');
  await t.see(/nested\r\n/);
  await until(async () => (await t.session.terminalCwd()).path === '/', 'the folder of the shell in front');
  t.run('exit');
  t.run('exit 5');
  await until(() => t.session.status === 'closed', 'the exit');
  assert.deepStrictEqual([t.out.statuses.at(-1), t.session.exitCode], [['closed', 'Process ended (exit 5)'], 5]);
  t.session.connect();
  t.run('echo again-$((1+1))');
  await t.see(/again-2/);
  await t.session.close();
  assert.strictEqual(t.session.hasProcesses(), false);
});

test('local terminal: a command that cannot start says so', { skip: NOT_LINUX }, async () => {
  const t = open({ shell: { name: 'nothing', file: '/nonexistent/shell', args: [], family: 'posix' } });
  await until(() => t.session.status !== 'connected', 'the end');
  assert.ok(['closed', 'error'].includes(t.session.status), JSON.stringify(t.out.statuses));
  await t.session.close();
});

test('local terminal: output waits for the window and nothing is lost', { skip: NOT_LINUX }, async () => {
  const t = open();
  t.out.ack = false;
  t.run('seq 1 600000; echo THE-$((6*7))-END');
  await until(() => t.session.paused, 'the pause');
  const held = t.out.text.length;
  await sleep(500);
  assert.ok(t.out.text.length - held < HIGH_WATER, 'output went on although nothing was processed');
  assert.ok(!t.out.text.includes('THE-42-END'));
  t.out.ack = undefined;
  t.session.ack(t.session.unacked);
  await t.see(/600000\r\nTHE-42-END/);
  const lines = t.out.text.split('\r\n').map((line) => line.split('\r').pop()).filter((line) => /^\d+$/.test(line));
  assert.ok(lines.every((line, i) => Number(line) === i + 1) && lines.length === 600000, `lines got: ${lines.length}`);
  await t.session.close();
});

test('local terminal: closing ends the whole process tree', { skip: NOT_LINUX }, async () => {
  const t = open();
  const background = await t.pid('sleep 300 &');
  const hangupProof = await t.pid('nohup sleep 301 >/dev/null 2>&1 &');
  const stubborn = await t.pid("bash -c 'trap \"\" HUP TERM; sleep 302' &");
  // In a session of its own, but still a child of something in this terminal.
  // (A program that detaches all the way, to process 1, is left alone like in other terminals.)
  const ownSession = await t.pid("bash -c 'setsid sleep 303 & wait' &");
  await until(async () => {
    const members = await t.session.tree.members(t.session.runs[0]);
    return members.filter((p) => p.comm === 'sleep').length === 4 && members.some((p) => p.sid !== t.session.pty.pid);
  }, 'the processes');
  assert.strictEqual(await t.session.busy(), true);
  const shell = t.session.pty.pid;
  const inner = (await t.session.tree.members(t.session.runs[0])).map((p) => p.pid);
  await t.session.close();
  for (const pid of [shell, background, hangupProof, stubborn, ownSession, ...inner]) await until(() => !alive(pid), `process ${pid} to end`, 5000);
});

test('local terminal: programs left by an ended shell go with the tab; endNow waits for nothing', { skip: NOT_LINUX }, async () => {
  const t = open();
  const left = await t.pid('nohup sleep 304 >/dev/null 2>&1 &');
  t.run('exit');
  await until(() => t.session.status === 'closed', 'the exit');
  assert.ok(alive(left), 'a program told to outlive the shell does, while the tab is open');
  assert.strictEqual(await t.session.busy(), true);
  await t.session.close();
  await until(() => !alive(left), 'the program to end');

  const other = open();
  const child = await other.pid('sleep 305 &');
  const shell = other.session.pty.pid;
  other.session.endNow();
  await until(() => !alive(child) && !alive(shell), 'both to end', 5000);
});

test('a number that belongs to another process now is left alone', { skip: NOT_LINUX }, async () => {
  const tree = ptree.createLinuxTree();
  const info = { pid: process.pid, stamp: 'not-this-one' };
  assert.deepStrictEqual(await tree.members(info), []);
  await tree.end(info);
  tree.endNow(info);
});

test('no file of the program asks Chromium to run without its sandbox', () => {
  const root = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'scripts')), path.join(root, 'package.json')];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*(#|\/\/).*$/gm, '');
    assert.ok(!/['"= ]--no-sandbox/.test(text), path.relative(root, file));
  }
});

test('local terminal: short helpers of a starting shell are not a running program', async () => {
  const lists = (...answers) => ({ stampOf: () => '', members: async () => (answers.length > 1 ? answers.shift() : answers[0]) });
  const busy = (tree, platform = 'linux') => {
    const s = new LocalSession({ shell: { name: 'sh', family: 'posix' }, platform, tree });
    s.runs.push({ pid: 1 });
    return s.busy();
  };
  assert.strictEqual(await busy(lists([])), false);
  assert.strictEqual(await busy(lists([{ pid: 7 }], [])), false);
  assert.strictEqual(await busy(lists([{ pid: 7 }], [{ pid: 8 }])), false);
  assert.strictEqual(await busy(lists([{ pid: 7 }], [{ pid: 7 }, { pid: 8 }])), true);
  assert.strictEqual(await busy(lists([{ pid: 7 }]), 'win32'), true);
});

test('xterm is told about ConPTY for a local terminal on Windows only', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'tabs.js'), 'utf8');
  const { ptyOptions } = vm.runInNewContext(`${source}; Tabs`, { Intl });
  const shell = { id: 'cmd', kind: 'cmd' };
  const told = (info, sh) => ptyOptions(info, sh).windowsPty && { ...ptyOptions(info, sh).windowsPty };
  assert.deepStrictEqual(told({ platform: 'win32', windowsBuild: 19045 }, shell), { backend: 'conpty', buildNumber: 19045 });
  assert.deepStrictEqual(told({ platform: 'win32' }, shell), { backend: 'conpty', buildNumber: 21376 });
  assert.strictEqual(told({ platform: 'win32', windowsBuild: 26100 }, null), undefined, 'a server tab');
  assert.strictEqual(told({ platform: 'linux' }, shell), undefined);
  assert.match(source, /\.\.\.ptyOptions\(App\.info, shell\),/);
});

test('a repaint of the Windows console writes over no line', async () => {
  /* The xterm the program ships; it wants the two names of a page and no more here. */
  global.self ??= global;
  global.window ??= global;
  const { Terminal } = require('@xterm/xterm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'tabs.js'), 'utf8');
  const { writeAligned } = vm.runInNewContext(`${source}; Tabs`, { Intl, TextDecoder });
  const numbers = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `line-${from + i}`);
  /* What the console sends after a new size: from its own top row, the whole screen. */
  const paint = (rows) => Buffer.from(`\x1b[?25l\x1b[H${rows.join('\x1b[K\r\n')}\x1b[K\x1b[?25h`);
  const after = async (chunks) => {
    const term = new Terminal({ cols: 20, rows: 6, scrollback: 100, windowsPty: { backend: 'conpty', buildNumber: 26100 } });
    await new Promise((r) => term.write(numbers(1, 30).join('\r\n'), r));
    for (const chunk of chunks) writeAligned(term, new Uint8Array(chunk));
    await new Promise((r) => term.write('', r));
    const b = term.buffer.active;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true));
  };
  /* xterm's top is line-25. The console's may be above it, or below. */
  assert.deepStrictEqual(await after([paint(numbers(23, 28))]), numbers(1, 28));
  assert.deepStrictEqual(await after([paint([...numbers(27, 30), '', ''])]), [...numbers(1, 30), '', '']);
  /* Other output in the same piece goes first, and so does a second paint. */
  const both = Buffer.concat([Buffer.from('\r\nline-31'), paint(numbers(24, 29)), paint(numbers(22, 27))]);
  assert.deepStrictEqual(await after([both]), numbers(1, 27));
  /* Rows that are nowhere yet: the top stays. */
  assert.deepStrictEqual(await after([paint(['other', 'text'])]), [...numbers(1, 24), 'other', 'text', ...numbers(27, 30)]);
  assert.match(source, /if \(tab\.repaintUntil > Date\.now\(\)\) writeAligned\(tab\.term, bytes, done\);/);
  assert.match(source, /shell && App\.info\.conpty === 'system'/);
});
