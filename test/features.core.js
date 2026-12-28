// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Sections 13 to 15 of the design: local panel, editing server files, Duplicate and Move To. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn, execFileSync } = require('child_process');
const { startSshd } = require('./sshd');
const { createStore } = require('../src/core/store');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session } = require('../src/core/session');
const { TransferQueue } = require('../src/core/transfers');
const { createLocal, cleanPath, cleanName, isHiddenName } = require('../src/core/localfs');
const { EditManager, looksBinary, localName } = require('../src/core/edit');
const editors = require('../src/core/editors');
const remoteops = require('../src/core/remoteops');
const paths = require('../src/core/paths');

const made = [];
const tmp = (base = os.tmpdir()) => { const d = fs.mkdtempSync(path.join(base, 'dermaga-test-')); made.push(d); return d; };
/* These need Linux: an OpenSSH server, root, or Unix links. Elsewhere they are reported as skipped. */
const LINUX = process.platform === 'win32' && 'needs Linux';
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => fs.readFileSync(f, 'utf8');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

/* ---------- section 13 ---------- */
test('local paths on Windows: drive roots, device paths, relative and network paths', () => {
  const win = (p) => cleanPath(p, 'win32');
  assert.strictEqual(win('C:'), 'C:\\');
  assert.strictEqual(win('c:/'), 'c:\\');
  assert.strictEqual(win('C:\\Users\\me\\..\\other\\'), 'C:\\Users\\other');
  assert.strictEqual(win('C:\\..\\..'), 'C:\\');
  assert.strictEqual(win('D:/a b/ü'), 'D:\\a b\\ü');
  assert.strictEqual(win('\\\\server\\share'), '\\\\server\\share\\');
  assert.strictEqual(win('\\\\server\\share\\x\\'), '\\\\server\\share\\x');
  assert.strictEqual(win(`C:\\${'long name '.repeat(40)}`).length, 403);
  for (const bad of ['\\\\.\\C:', '\\\\?\\C:\\x', '//./PhysicalDrive0', '//?/C:/x', '\\??\\C:\\x', '\\\\.', '\\\\?', 'C:relative', '\\rooted', 'relative\\x', '', 'C:\\a\nb', 'C:\\a\0', 'C:\\file.txt:stream', '\\\\server']) {
    assert.throws(() => win(bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => cleanPath('relative', 'linux'), /full path/);
  for (const bad of ['CON', 'a:b', 'x\\y', 'a/b', '..', 'trail.', 'trail ', 'q?']) assert.throws(() => cleanName(bad, 'win32'), undefined, bad);
  assert.strictEqual(cleanName('report (1) ü.txt', 'win32'), 'report (1) ü.txt');
});

test('local panel: a network path only after it was typed; no permanent delete', async () => {
  const trashed = [];
  const shown = [];
  const local = createLocal({ platform: 'win32', trash: async (p) => trashed.push(p), reveal: (p) => shown.push(p) });
  assert.throws(() => local.check('\\\\nas\\files'), /Type a network path/);
  assert.strictEqual(local.check('\\\\nas\\files', { typed: true }), '\\\\nas\\files\\');
  assert.strictEqual(local.check('\\\\NAS\\Files\\sub'), '\\\\NAS\\Files\\sub');
  assert.throws(() => local.check('\\\\nas\\other'), /Type a network path/);
  assert.throws(() => local.paths('C:\\a', ['..\\x']), /Invalid file name/);
  assert.throws(() => local.paths('C:\\a', ['x:stream']), /Invalid file name/);
  assert.deepStrictEqual(local.paths('C:\\', ['Users']), ['C:\\Users']);
  assert.strictEqual(local.parentOf('C:\\'), null);
  assert.strictEqual(local.parentOf('\\\\nas\\files\\'), null);
  assert.strictEqual(local.parentOf('C:\\a\\b'), 'C:\\a');
  await assert.rejects(local.trash('\\\\nas\\files', ['a']), /no Recycle Bin/);
  assert.deepStrictEqual(trashed, []);
  await local.trash('C:\\a', ['one', 'two']);
  assert.deepStrictEqual(trashed, ['C:\\a\\one', 'C:\\a\\two']);
  local.reveal('C:\\a', 'one');
  local.reveal('C:\\a', null);
  assert.deepStrictEqual(shown, ['C:\\a\\one', 'C:\\a']);
});

test('local panel: what counts as hidden on Windows', () => {
  const links = ['Application Data', 'Cookies', 'Local Settings', 'My Documents', 'NetHood', 'PrintHood', 'Recent', 'SendTo', 'Start Menu', 'Templates'];
  for (const name of links) {
    assert.strictEqual(isHiddenName(name, 'win32', true), true, name);
    assert.strictEqual(isHiddenName(name, 'win32', false), false, `a real folder ${name}`);
    assert.strictEqual(isHiddenName(name, 'linux', true), false, name);
  }
  for (const name of ['AppData', 'appdata', 'NTUSER.DAT', 'desktop.ini', '.ssh']) assert.strictEqual(isHiddenName(name, 'win32'), true, name);
  assert.strictEqual(isHiddenName('AppData', 'linux'), false);
  assert.strictEqual(isHiddenName('Documents', 'win32', true), false);
});

test('local panel: list, new folder, rename without replacing, Recycle Bin failures', { skip: LINUX }, async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'abc');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, '.hidden'), '');
  fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, 'to-sub'));
  fs.symlinkSync('/no/where', path.join(dir, 'broken'));
  const fail = createLocal({ trash: async () => { throw new Error('in use'); }, reveal: () => {}, places: () => [{ name: 'Desktop', path: dir }] });
  const listed = await fail.list(dir);
  const by = Object.fromEntries(listed.entries.map((e) => [e.name, e]));
  assert.strictEqual(listed.path, dir);
  assert.strictEqual(listed.parent, path.dirname(dir));
  assert.deepStrictEqual([by['a.txt'].size, by['a.txt'].type, by.sub.type], [3, 'file', 'dir']);
  assert.ok(by['.hidden'].hidden && !by['a.txt'].hidden && by['to-sub'].targetDir && by.broken.broken);
  assert.deepStrictEqual((await fail.roots()).drives, ['/']);
  assert.strictEqual((await fail.list('/')).parent, null);
  await assert.rejects(fail.list(path.join(dir, 'a.txt')), /Not a folder/);
  await assert.rejects(fail.list(path.join(dir, 'gone')), /not found/);
  await fail.mkdir(dir, 'new');
  await assert.rejects(fail.mkdir(dir, 'new'), /already exists/);
  await assert.rejects(fail.mkdir(dir, '../out'), /not allowed/);
  await assert.rejects(fail.rename(dir, 'a.txt', 'b.txt'), /already exists/);
  assert.strictEqual(read(path.join(dir, 'b.txt')), 'b');
  await fail.rename(dir, 'a.txt', 'A.txt');
  assert.strictEqual(read(path.join(dir, 'A.txt')), 'abc');
  await assert.rejects(fail.trash(dir, ['A.txt', 'b.txt']), /Not moved to the Recycle Bin: A\.txt \(in use\); b\.txt/);
  assert.ok(fs.existsSync(path.join(dir, 'A.txt')));
});

test('settings: panel choices and the folder per server survive a restart', () => {
  const dir = tmp();
  createStore(dir).setSettings({ localOpen: true, localSplit: 0.99, termHeight: 0, localDirs: { s1: '/a' }, editor: 'notepad' });
  const s = createStore(dir).settings();
  assert.deepStrictEqual([s.localOpen, s.localSplit, s.termHeight, s.localDirs.s1, s.editor], [true, 0.75, 0, '/a', 'notepad']);
  assert.strictEqual(createStore(dir).setSettings({ editor: 'C:\\evil.exe' }).editor, 'notepad');
});

/* ---------- editors ---------- */
test('editors: Notepad++ by fixed folders or App Paths, Windows only', async () => {
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', SystemRoot: 'C:\\Windows' };
  const notepad = 'C:\\Windows\\System32\\notepad.exe';
  const x86 = 'C:\\Program Files (x86)\\Notepad++\\notepad++.exe';
  const custom = 'D:\\Tools\\npp\\notepad++.exe';
  const noReg = async () => '';
  assert.deepStrictEqual(await editors.findEditors({ platform: 'win32', env, exists: (p) => [x86, notepad].includes(p), runReg: noReg }), { 'notepad++': x86, notepad });
  const asked = [];
  const reg = async (args) => { asked.push(args); return args[1].startsWith('HKCU') ? `\r\nHKEY_CURRENT_USER\\x\r\n    (Default)    REG_SZ    "${custom}"\r\n` : ''; };
  assert.strictEqual(await editors.findNotepadPlusPlus({ platform: 'win32', env, exists: (p) => p === custom, runReg: reg }), custom);
  assert.deepStrictEqual(asked.map((a) => [a[0], a[2]]), [['query', '/ve'], ['query', '/ve']]);
  for (const bad of ['notepad++.exe', 'C:\\x\\calc.exe', '\\\\host\\s\\notepad++.exe']) {
    assert.strictEqual(await editors.findNotepadPlusPlus({ platform: 'win32', env, exists: () => false, runReg: async () => `    (Default)    REG_SZ    ${bad}` }), null);
  }
  const onLinux = await editors.findEditors({ platform: 'linux', env, exists: () => true, runReg: reg });
  assert.ok(!('notepad' in onLinux) && !('notepad++' in onLinux) && Object.values(onLinux).every((p) => p.startsWith('/')));
  const found = { 'notepad++': x86, notepad };
  assert.strictEqual(editors.pick('default', found, { editor: 'auto' }), x86);
  assert.strictEqual(editors.pick('default', { notepad }, { editor: 'notepad++' }), notepad);
  assert.strictEqual(editors.pick('default', found, { editor: 'custom', editorPath: 'D:\\e.exe' }), 'D:\\e.exe');
  assert.throws(() => editors.pick('notepad++', {}, {}), /not found/);
  assert.throws(() => editors.pick('C:\\evil.exe', found, {}), /Unknown editor/);
  assert.throws(() => editors.checkProgram('C:\\a\\x.bat', 'win32', () => true), /\.exe/);
  assert.throws(() => editors.checkProgram('/no/such', 'linux', () => false));
});

test('editors: started with an argument array, no shell, detached', async () => {
  const calls = [];
  const fake = (event, value) => (...args) => {
    const child = new EventEmitter();
    child.unref = () => { calls.push('unref'); };
    calls.push(args);
    setImmediate(() => child.emit(event, value));
    return child;
  };
  const file = '/tmp/x/$(rm -rf ~); & "q" .bat';
  await editors.launch(fake('spawn'), '/usr/bin/fake', file);
  assert.deepStrictEqual(calls, [['/usr/bin/fake', [file], { detached: true, stdio: 'ignore', shell: false }], 'unref']);
  await assert.rejects(editors.launch(fake('error', Object.assign(new Error('x'), { code: 'ENOENT' })), '/usr/bin/fake', file), /Could not start fake \(ENOENT\)/);
  assert.strictEqual(looksBinary(Buffer.from('plain\ntext')), false);
  assert.strictEqual(looksBinary(Buffer.from([1, 0, 2])), true);
  assert.strictEqual(looksBinary(Buffer.from([0xff, 0xfe, 65, 0])), false);
  assert.strictEqual(localName('/a/CON'), '_CON');
  assert.ok(localName(`/a/${'x'.repeat(250)}.conf`).length === 120);
});

/* ---------- against sshd ---------- */
test('editing and server-side copy against OpenSSH sshd', { timeout: 600000, skip: LINUX }, async (t) => {
  const server = await startSshd();
  const appDir = tmp();
  const secrets = createSecrets(path.join(appDir, 'secrets.json'), { isEncryptionAvailable: () => false });
  const hostkeys = createHostKeys(path.join(appDir, 'known_hosts.json'));
  const sessions = [];
  const managers = [];
  t.after(async () => {
    for (const m of managers) m.dispose();
    for (const s of sessions) s.close();
    await server.destroy();
  });
  async function connect() {
    const session = new Session({
      server: { id: 's', name: 'test', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '' },
      hostkeys, secrets, prompt: async (kind) => (kind === 'hostkey' ? true : { value: server.password }),
    });
    session.on('data', (d) => session.ack(d.length));
    sessions.push(session);
    await session.connect();
    assert.strictEqual(session.status, 'connected');
    return session;
  }
  let session = await connect();
  const home = tmp(server.dir);
  server.own(home);
  fs.chmodSync(home, 0o755);
  const put = (name, content, mode) => {
    const p = path.join(home, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    if (mode !== undefined) fs.chmodSync(p, mode);
    server.own(home);
    return p;
  };
  const target = { serverId: 's', host: '127.0.0.1', port: server.port, username: server.user };

  /* An edit manager with scripted answers. */
  function manager(options = {}) {
    const asked = [];
    const answers = [];
    const trashed = [];
    const root = options.root || path.join(tmp(), 'edit');
    const m = new EditManager({
      root,
      connect: async () => { if (session.status !== 'connected') throw new Error('Not connected'); return session.sftp(); },
      ask: async (tabId, kind, data) => {
        asked.push({ kind, data });
        const a = answers.shift();
        return typeof a === 'function' ? a(data) : a ?? null;
      },
      trash: async (p) => { trashed.push(p); fs.renameSync(p, `${p}.trashed`); },
      stableMs: 120,
      pollMs: 250,
      ...options,
    });
    managers.push(m);
    const open = async (remotePath, extra) => {
      const opened = await m.open({ tabId: 'tab', target, serverName: 'test', remotePath, ...extra });
      return opened && { ...opened, file: m.file(opened.id), edit: m.edits.get(opened.id) };
    };
    const state = (id) => m.list().find((e) => e.id === id);
    const waitFor = (id, want) => until(() => state(id)?.state === want && !m.edits.get(id).running, `${want}, is ${JSON.stringify(state(id))}`);
    return { m, asked, answers, trashed, root, open, state, waitFor };
  }

  await t.test('edit: a save uploads in place; same inode, owner and mode; bytes unchanged', async () => {
    const remote = put('conf/app.conf', 'one\r\ntwo\n', 0o640);
    const before = fs.statSync(remote);
    const e = manager();
    const o = await e.open(remote);
    assert.strictEqual(read(o.file), 'one\r\ntwo\n');
    assert.strictEqual(e.state(o.id).state, 'editing');
    const content = Buffer.concat([Buffer.from('mixed\r\nline\nend\r'), Buffer.from([0xef, 0xbb, 0xbf, 0xff])]);
    fs.writeFileSync(o.file, content);
    await e.waitFor(o.id, 'uploaded');
    assert.ok(fs.readFileSync(remote).equals(content));
    const after = fs.statSync(remote);
    assert.deepStrictEqual([after.ino, after.uid, after.mode], [before.ino, before.uid, before.mode]);
    assert.strictEqual(e.asked.length, 0);
    assert.ok(e.state(o.id).uploadedAt);
    /* Saved again within the same second, with the same length. */
    fs.writeFileSync(o.file, 'AAAA');
    await until(() => read(remote) === 'AAAA', 'second save');
    fs.writeFileSync(o.file, 'BBBB');
    await until(() => read(remote) === 'BBBB', 'third save');
    await e.waitFor(o.id, 'uploaded');
    assert.strictEqual(e.asked.length, 0);
    assert.strictEqual((await e.open(remote)).reused, true);
    assert.strictEqual((await e.open(remote)).file, o.file);
    assert.deepStrictEqual(await e.m.stop(o.id), { removed: true });
    assert.ok(!fs.existsSync(path.dirname(o.file)));
  });

  await t.test('edit: save by temporary file and rename, and the poll without the watcher', async () => {
    const remote = put('rename.txt', 'v1');
    const e = manager();
    const o = await e.open(remote);
    for (const version of ['v2', 'v3']) {
      fs.writeFileSync(`${o.file}.swp`, version);
      fs.renameSync(`${o.file}.swp`, o.file);
      await until(() => read(remote) === version, version);
    }
    /* Backup first, then write anew: the file is missing for a moment. */
    fs.renameSync(o.file, `${o.file}~`);
    await sleep(300);
    fs.writeFileSync(o.file, 'v4');
    await until(() => read(remote) === 'v4', 'v4');
    o.edit.watcher.close();
    fs.writeFileSync(o.file, 'v5 by poll');
    await until(() => read(remote) === 'v5 by poll', 'poll');
    assert.strictEqual(e.asked.length, 0);
  });

  await t.test('edit: saves made during an upload become one follow-up', async () => {
    const remote = put('many.txt', 'start');
    let writes = 0;
    const sftp = await session.sftp();
    const e = manager({
      connect: async () => new Proxy(sftp, {
        get: (s, k) => (k === 'open' ? (p, flags, ...rest) => { if (flags === 'w') writes++; setTimeout(() => s.open(p, flags, ...rest), flags === 'w' ? 600 : 0); } : typeof s[k] === 'function' ? s[k].bind(s) : s[k]),
      }),
    });
    const o = await e.open(remote);
    fs.writeFileSync(o.file, 'first save');
    await until(() => writes === 1, 'upload started');
    for (let i = 0; i < 5; i++) { fs.writeFileSync(o.file, `save ${i}`); await sleep(20); }
    await until(() => read(remote) === 'save 4', 'follow-up');
    await sleep(600);
    assert.strictEqual(writes, 2);
  });

  await t.test('edit: changed on the server: keep, save as copy, overwrite', async () => {
    const remote = put('shared.txt', 'original');
    const e = manager();
    const o = await e.open(remote);
    put('shared.txt', 'theirs!!');
    e.answers.push('keep');
    fs.writeFileSync(o.file, 'mine one');
    await e.waitFor(o.id, 'not-uploaded');
    assert.strictEqual(e.asked[0].kind, 'edit-conflict');
    assert.match(e.state(o.id).note, /Server version kept/);
    await sleep(700);
    assert.strictEqual(e.asked.length, 1, 'not asked again for the same content');
    assert.strictEqual(read(remote), 'theirs!!');
    assert.strictEqual((await e.m.unsaved()).length, 1);
    e.answers.push('copy');
    await e.m.retry(o.id);
    const copy = fs.readdirSync(home).find((f) => /^shared\.txt\.local-\d{8}-\d{6}$/.test(f));
    assert.strictEqual(read(path.join(home, copy)), 'mine one');
    assert.strictEqual(read(remote), 'theirs!!');
    assert.match(e.state(o.id).note, /Saved as shared\.txt\.local-/);
    assert.strictEqual((await e.m.unsaved()).length, 0);
    e.answers.push('overwrite');
    fs.writeFileSync(o.file, 'mine two');
    await until(() => read(remote) === 'mine two', 'overwrite');
    assert.strictEqual(e.asked.length, 3);
  });

  await t.test('edit: same size and time on the server is still noticed by content', async () => {
    const remote = put('quiet.txt', 'aaaa');
    const e = manager();
    const o = await e.open(remote);
    const { atime, mtime } = fs.statSync(remote);
    fs.writeFileSync(remote, 'zzzz');
    fs.utimesSync(remote, atime, mtime);
    fs.writeFileSync(o.file, 'mine');
    await e.waitFor(o.id, 'not-uploaded');
    assert.strictEqual(e.asked[0].kind, 'edit-conflict');
    assert.strictEqual(read(remote), 'zzzz');
  });

  await t.test('edit: removed on the server asks; overwrite creates it again', async () => {
    const remote = put('gone.txt', 'here');
    const e = manager();
    const o = await e.open(remote);
    fs.rmSync(remote);
    e.answers.push('overwrite');
    fs.writeFileSync(o.file, 'back');
    await until(() => fs.existsSync(remote) && read(remote) === 'back', 'recreated');
    assert.strictEqual(e.asked[0].data.deleted, true);
  });

  await t.test('edit: a 0-byte save is confirmed first', async () => {
    const remote = put('empty.txt', 'content');
    const e = manager();
    const o = await e.open(remote);
    e.answers.push(false);
    fs.writeFileSync(o.file, '');
    await e.waitFor(o.id, 'not-uploaded');
    assert.strictEqual(e.asked[0].kind, 'edit-empty');
    assert.strictEqual(read(remote), 'content');
    e.answers.push(true);
    await e.m.retry(o.id);
    assert.strictEqual(fs.statSync(remote).size, 0);
    /* Already empty on the server: nothing to ask. */
    const other = put('empty2.txt', '');
    const p = await e.open(other);
    fs.writeFileSync(p.file, 'x');
    await until(() => read(other) === 'x', 'x');
    assert.strictEqual(e.asked.length, 2);
  });

  await t.test('edit: large and binary files are confirmed; folders are refused', async () => {
    const e = manager({ largeBytes: 100 });
    const binary = put('blob.bin', Buffer.from([1, 2, 0, 3]));
    e.answers.push(false);
    assert.strictEqual(await e.open(binary), null);
    assert.deepStrictEqual([e.asked[0].kind, e.asked[0].data.binary, e.asked[0].data.large], ['edit-open', true, false]);
    assert.ok(!fs.existsSync(e.root) || !fs.readdirSync(e.root).length);
    const large = put('large.txt', 'x'.repeat(500000));
    e.answers.push(true);
    const o = await e.open(large);
    assert.strictEqual(sha(o.file), sha(large));
    assert.strictEqual(e.asked[1].data.large, true);
    await assert.rejects(e.open(home), /Only regular files/);
    await assert.rejects(e.open(put('locked.txt', 'x', 0o000)), /Permission denied/);
    assert.strictEqual(fs.readdirSync(e.root).length, 1, 'nothing left from the failed download');
  });

  await t.test('edit: permission denied keeps the copy; Retry works once allowed', async () => {
    const remote = put('ro.txt', 'keep', 0o444);
    const e = manager();
    const o = await e.open(remote);
    fs.writeFileSync(o.file, 'changed');
    await e.waitFor(o.id, 'not-uploaded');
    assert.match(e.state(o.id).note, /Permission denied/);
    assert.strictEqual(read(remote), 'keep');
    assert.deepStrictEqual(o.edit.meta.sent, []);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(path.dirname(o.file))).sort(), ['file', 'meta.json']);
    fs.chmodSync(remote, 0o644);
    await e.m.retry(o.id);
    assert.strictEqual(read(remote), 'changed');
    assert.strictEqual(e.asked.length, 0);
  });

  /* Cuts the connection after the upload has sent some of its pieces. */
  async function cutDuring(e, file, content, pieces = 8) {
    const sftp = await session.sftp();
    const original = sftp.write.bind(sftp);
    let count = 0;
    sftp.write = (...args) => {
      original(...args);
      if (++count === pieces) setTimeout(() => session.client?._sock.destroy(), 15);
    };
    fs.writeFileSync(file, content);
    await until(() => session.status === 'closed', 'connection lost', 30000);
    return e;
  }
  const big = (seed) => Buffer.alloc(12 * 1024 * 1024, seed);

  await t.test('edit: connection lost while saving: Not uploaded, then Retry without a false conflict', async () => {
    const remote = put('big.txt', 'short original');
    const e = manager({ largeBytes: 1e9 });
    const o = await e.open(remote);
    const content = crypto.randomBytes(12 * 1024 * 1024);
    await cutDuring(e, o.file, content);
    await e.waitFor(o.id, 'not-uploaded');
    const size = fs.statSync(remote).size;
    assert.ok(size < content.length, `the server file is partial (${size})`);
    assert.strictEqual(e.state(o.id).canRetry, true);
    /* Another save while offline must not lose track of what was sent. */
    fs.writeFileSync(o.file, 'newer text');
    await sleep(600);
    await e.waitFor(o.id, 'not-uploaded');
    assert.match(e.state(o.id).note, /Not connected/);
    session = await connect();
    await e.m.retry(o.id);
    assert.strictEqual(e.asked.length, 0, JSON.stringify(e.asked));
    assert.strictEqual(read(remote), 'newer text');
    assert.strictEqual(e.state(o.id).state, 'uploaded');
  });

  await t.test('edit: a cut-off upload of a file over 32 MB is still recognised as ours', async () => {
    const remote = put('huge.txt', 'small before');
    const e = manager({ largeBytes: 1e9 });
    const o = await e.open(remote);
    await cutDuring(e, o.file, Buffer.alloc(40 * 1024 * 1024, 'h'), 1100);
    await e.waitFor(o.id, 'not-uploaded');
    assert.ok(fs.statSync(remote).size > 32 * 1024 * 1024, `${fs.statSync(remote).size}`);
    session = await connect();
    await e.m.retry(o.id);
    assert.strictEqual(e.asked.length, 0);
    assert.strictEqual(sha(remote), sha(o.file));
  });

  await t.test('edit: a locked file is read again later', async () => {
    const remote = put('locked-local.txt', 'a');
    const e = manager();
    const o = await e.open(remote);
    const real = e.m._read.bind(e.m);
    let refusals = 3;
    e.m._read = async (x) => (refusals-- > 0 ? null : real(x));
    fs.writeFileSync(o.file, 'after the lock');
    await until(() => read(remote) === 'after the lock', 'retried read');
  });

  await t.test('edit: a write that fails halfway (disk full) can be retried', async () => {
    const remote = put('full.txt', 'original');
    const e = manager();
    const o = await e.open(remote);
    const sftp = await session.sftp();
    const original = sftp.write.bind(sftp);
    let count = 0;
    sftp.write = (...args) => (++count > 3 ? setTimeout(() => args.at(-1)(Object.assign(new Error('Failure'), { code: 4 })), 30) : original(...args));
    fs.writeFileSync(o.file, big('q').subarray(0, 2 * 1024 * 1024));
    await e.waitFor(o.id, 'not-uploaded');
    assert.match(e.state(o.id).note, /server file may be incomplete/);
    sftp.write = original;
    await e.m.retry(o.id);
    assert.strictEqual(e.asked.length, 0);
    assert.strictEqual(sha(remote), sha(o.file));
  });

  await t.test('edit: someone else\'s change after our failed upload is still asked about', async () => {
    const remote = put('race.txt', 'original');
    const e = manager({ largeBytes: 1e9 });
    const o = await e.open(remote);
    await cutDuring(e, o.file, crypto.randomBytes(12 * 1024 * 1024));
    await e.waitFor(o.id, 'not-uploaded');
    session = await connect();
    put('race.txt', 'written by a colleague');
    await e.m.retry(o.id);
    assert.strictEqual(e.asked[0]?.kind, 'edit-conflict');
    assert.strictEqual(read(remote), 'written by a colleague');
  });

  await t.test('edit: closing keeps changed copies and removes uploaded ones', async () => {
    const clean = put('close-clean.txt', 'a');
    const dirty = put('close-dirty.txt', 'b', 0o444);
    const e = manager();
    const c = await e.open(clean);
    const d = await e.open(dirty);
    fs.writeFileSync(d.file, 'unsent');
    /* Closing right after the save, before the watcher has acted. */
    assert.deepStrictEqual((await e.m.unsaved()).map((x) => x.name), ['close-dirty.txt']);
    await e.m.release((x) => x.tabId === 'tab');
    assert.ok(!fs.existsSync(c.file));
    assert.strictEqual(read(d.file), 'unsent');
    assert.deepStrictEqual(e.m.list().map((x) => [x.name, x.state, x.tabId]), [['close-dirty.txt', 'not-uploaded', null]]);
  });

  await t.test('edit: Stop editing with changes needs discard, which goes to the Recycle Bin', async () => {
    const remote = put('stop.txt', 'a', 0o444);
    const e = manager();
    const o = await e.open(remote);
    fs.writeFileSync(o.file, 'unsent');
    await e.waitFor(o.id, 'not-uploaded');
    assert.deepStrictEqual(await e.m.stop(o.id), { removed: false, path: o.file });
    assert.strictEqual(read(o.file), 'unsent');
    const bin = e.m.trash;
    e.m.trash = async () => { throw new Error('no bin'); };
    await assert.rejects(e.m.stop(o.id, true), /It was kept/);
    assert.strictEqual(read(o.file), 'unsent');
    e.m.trash = bin;
    assert.deepStrictEqual(await e.m.stop(o.id, true), { removed: true });
    assert.deepStrictEqual(e.trashed, [path.dirname(path.dirname(o.file))]);
    assert.strictEqual(e.m.list().length, 0);
  });

  await t.test('edit: leftovers after a crash', async () => {
    const first = manager({ largeBytes: 1e9 });
    const same = put('crash-same.txt', 'same');
    const changed = put('crash-changed.txt', 'old');
    const partial = put('crash-partial.txt', 'old partial');
    const a = await first.open(same);
    const b = await first.open(changed);
    const c = await first.open(partial);
    const content = crypto.randomBytes(12 * 1024 * 1024);
    await cutDuring(first, c.file, content);
    await first.waitFor(c.id, 'not-uploaded');
    /* The app dies: nothing is released. */
    first.m.dispose();
    fs.writeFileSync(b.file, 'saved just before the crash');
    const damaged = path.join(first.root, 'damaged');
    fs.mkdirSync(path.join(damaged, 'file'), { recursive: true });
    fs.writeFileSync(path.join(damaged, 'file', 'x.txt'), 'x');
    fs.writeFileSync(path.join(damaged, 'meta.json'), '{');
    fs.mkdirSync(path.join(first.root, 'half-download', 'file'), { recursive: true });
    fs.writeFileSync(path.join(first.root, 'half-download', 'download.tmp'), 'partial');
    session = await connect();
    const next = manager({ root: first.root, largeBytes: 1e9 });
    assert.strictEqual(await next.m.recover(), 3);
    assert.ok(!fs.existsSync(a.file) && !fs.existsSync(path.join(first.root, 'half-download')));
    const by = Object.fromEntries(next.m.list().map((x) => [x.name, x]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['crash-changed.txt', 'crash-partial.txt', 'x.txt']);
    assert.strictEqual(by['x.txt'].canRetry, false);
    await next.m.retry(by['crash-changed.txt'].id);
    assert.strictEqual(read(changed), 'saved just before the crash');
    await next.m.retry(by['crash-partial.txt'].id);
    assert.strictEqual(sha(partial), crypto.createHash('sha256').update(content).digest('hex'));
    assert.strictEqual(next.asked.length, 0);
    assert.deepStrictEqual(await next.m.stop(by['crash-changed.txt'].id), { removed: true });
  });

  await t.test('edit: a hostile remote name stays inside the edit folder', async () => {
    const remote = put("sub/it's $(x) <a>:b|.sh", 'echo');
    const e = manager();
    const o = await e.open(remote);
    assert.strictEqual(path.basename(o.file), "it's $(x) _a__b_.sh");
    assert.ok(o.file.startsWith(e.root + path.sep));
    fs.writeFileSync(o.file, 'echo 2');
    await until(() => read(remote) === 'echo 2', 'hostile name upload');
    assert.ok(e.m.editing(target, path.dirname(remote)) && e.m.editing(target, remote) && !e.m.editing(target, `${remote}x`));
    assert.ok(!e.m.editing({ ...target, host: 'other.example' }, remote));
  });

  /* ---------- Duplicate and Move To ---------- */
  let replies = [];
  const questions = [];
  const context = async (extra) => ({
    sftp: await session.sftp(),
    exec: (c, s) => session.exec(c, s),
    canExec: () => session.canExec(),
    ask: async (name, p, info) => { questions.push({ name, p, info }); return replies.shift() ?? null; },
    ...extra,
  });
  const ok = (r, done = 1) => assert.deepStrictEqual([r.done, r.failed, r.cancelled], [done, [], false]);
  const box = () => { const d = tmp(home); server.own(d); return d; };
  const fill = (d, files) => { for (const [n, c] of Object.entries(files)) put(path.relative(home, path.join(d, n)), c); };

  await t.test('duplicate: file and folder keep mode, time and links; hostile names are quoted', async () => {
    const d = box();
    const name = "it's $(touch PWNED) `x` -r;.txt";
    fill(d, { [name]: 'data', 'tree/in/f': 'deep' });
    fs.chmodSync(path.join(d, name), 0o751);
    const old = new Date('2020-05-05T05:05:05Z');
    fs.utimesSync(path.join(d, name), old, old);
    fs.symlinkSync('in/f', path.join(d, 'tree', 'link'));
    execFileSync('chown', ['-h', `${server.uid}:${server.gid}`, path.join(d, 'tree', 'link')]);
    ok(await remoteops.duplicate(await context(), d, [name], `${d}/copy of it.txt`));
    const st = fs.statSync(path.join(d, 'copy of it.txt'));
    assert.deepStrictEqual([st.mode & 0o777, st.mtimeMs, st.uid], [0o751, old.getTime(), server.uid]);
    ok(await remoteops.duplicate(await context(), d, ['tree'], `${d}/tree - copy`));
    assert.strictEqual(read(path.join(d, 'tree - copy', 'in', 'f')), 'deep');
    assert.strictEqual(fs.readlinkSync(path.join(d, 'tree - copy', 'link')), 'in/f');
    assert.ok(!fs.existsSync(path.join(d, 'PWNED')) && !fs.existsSync(path.join(home, 'PWNED')));
    assert.ok(!fs.readdirSync(d).some((f) => f.includes('dermaga-partial')));
  });

  await t.test('duplicate: several items into a folder, or beside themselves as copies', async () => {
    const d = box();
    fill(d, { 'a.txt': 'a', '.rc': 'r', 'dir.v2/f': 'f', 'into/x': '' });
    ok(await remoteops.duplicate(await context(), d, ['a.txt', '.rc', 'dir.v2'], `${d}/into`), 3);
    assert.deepStrictEqual(fs.readdirSync(path.join(d, 'into')).sort(), ['.rc', 'a.txt', 'dir.v2', 'x']);
    ok(await remoteops.duplicate(await context(), d, ['a.txt', '.rc', 'dir.v2'], d), 3);
    ok(await remoteops.duplicate(await context(), d, ['a.txt', '.rc'], `${d}/`), 2);
    assert.deepStrictEqual(fs.readdirSync(d).filter((f) => /copy/.test(f)).sort(),
      ['.rc - copy', '.rc - copy 2', 'a - copy 2.txt', 'a - copy.txt', 'dir.v2 - copy']);
    const r = await remoteops.duplicate(await context(), d, ['a.txt', '.rc'], `${d}/nowhere`);
    assert.strictEqual(r.failed.length, 2);
    assert.match(r.failed[0].error, /does not exist/);
  });

  await t.test('duplicate and move: existing targets, conflict choices, folders never replaced', async () => {
    const d = box();
    fill(d, { a: 'A', b: 'B', 'to/a': 'old a', 'to/b': 'old b', 'other/f': '', 'to/dir/keep': 'k', 'dir/f': '' });
    fs.symlinkSync(path.join(d, 'other'), path.join(d, 'linked'));
    for (const verb of ['duplicate', 'move']) {
      replies = [null];
      let r = await remoteops[verb](await context(), d, ['a', 'b'], verb === 'move' ? `${d}/to` : `${d}/to`);
      assert.deepStrictEqual([r.cancelled, r.done, read(path.join(d, 'to', 'a'))], [true, 0, 'old a']);
      replies = [{ action: 'skip', all: true }];
      questions.length = 0;
      r = await remoteops[verb](await context(), d, ['a', 'b'], `${d}/to`);
      assert.deepStrictEqual([r.skipped, r.done, questions.length, read(path.join(d, 'to', 'a')), read(path.join(d, 'a'))], [2, 0, 1, 'old a', 'A']);
      assert.strictEqual(questions[0].info.target.size, 5);
      r = await remoteops[verb](await context(), d, ['dir'], `${d}/to`.concat(verb === 'duplicate' ? '/dir' : ''));
      assert.match(r.failed[0].error, /already exists/);
      assert.strictEqual(read(path.join(d, 'to', 'dir', 'keep')), 'k');
    }
    /* A destination that is a link to a folder counts as a folder. */
    let r = await remoteops.duplicate(await context(), d, ['a'], `${d}/linked`);
    assert.match(r.failed[0].error, /folder named linked/);
    assert.deepStrictEqual(fs.readdirSync(path.join(d, 'other')), ['f']);
    /* Overwriting a link to a file replaces the link, not the file it points to. */
    fs.symlinkSync(path.join(d, 'b'), path.join(d, 'flink'));
    replies = [{ action: 'overwrite' }];
    ok(await remoteops.duplicate(await context(), d, ['a'], `${d}/flink`));
    assert.deepStrictEqual([read(path.join(d, 'b')), fs.lstatSync(path.join(d, 'flink')).isFile(), read(path.join(d, 'flink'))], ['B', true, 'A']);
    replies = [{ action: 'overwrite', all: true }];
    ok(await remoteops.move(await context(), d, ['a', 'b'], `${d}/to`), 2);
    assert.deepStrictEqual([read(path.join(d, 'to', 'a')), read(path.join(d, 'to', 'b')), fs.existsSync(path.join(d, 'a'))], ['A', 'B', false]);
  });

  await t.test('duplicate and move: refusals', async () => {
    const d = box();
    fill(d, { 'dir/sub/f': '', a: 'a', 'locked/x': '' });
    fs.symlinkSync(path.join(d, 'dir'), path.join(d, 'alias'));
    const error = async (verb, names, dest) => (await remoteops[verb](await context(), d, names, dest)).failed[0]?.error || '';
    assert.match(await error('move', ['dir'], `${d}/dir/sub`), /inside itself/);
    assert.match(await error('move', ['dir'], `${d}/alias/sub`), /inside itself/);
    assert.match(await error('duplicate', ['dir'], `${d}/alias/copy`), /inside itself/);
    assert.match(await error('move', ['a'], d), /same/);
    assert.match(await error('duplicate', ['a'], `${d}/a`), /same/);
    assert.match(await error('move', ['a'], `${d}/none`), /does not exist/);
    assert.match(await error('duplicate', ['a'], `${d}/x\ny`).catch((e) => e.message), /control characters/);
    assert.throws(() => remoteops.destination('relative/path'), /absolute/);
    assert.throws(() => remoteops.destination('/a\x1b[0m'), /control characters/);
    assert.throws(() => paths.commandPath('a'), /absolute/);
    fs.chownSync(path.join(d, 'locked'), 0, 0);
    fs.chmodSync(path.join(d, 'locked'), 0o700);
    assert.match(await error('move', ['a'], `${d}/locked`), /Permission denied/);
    assert.match(await error('duplicate', ['a'], `${d}/locked/a`), /Permission denied/);
    assert.strictEqual(read(path.join(d, 'a')), 'a');
    const r = await remoteops.move(await context({ blocked: () => { throw new Error('It is being edited. Press "Stop editing" first.'); } }), d, ['a'], `${d}/dir`);
    assert.match(r.failed[0].error, /being edited/);
    /* One failure does not stop the others, and each is named. */
    const many = await remoteops.move(await context(), d, ['missing', 'a'], `${d}/dir`);
    assert.deepStrictEqual([many.done, many.failed.map((f) => f.name)], [1, ['missing']]);
  });

  await t.test('move to another filesystem: rename fails, mv does it', async () => {
    const d = box();
    const far = tmp('/dev/shm');
    server.own(far);
    assert.notStrictEqual(fs.statSync(d).dev, fs.statSync(far).dev, 'needs two filesystems');
    fill(d, { 'f.txt': 'file', 'tree/a/b': 'deep', over: 'new' });
    const commands = [];
    const spy = await context({ exec: (c, s) => { commands.push(c); return session.exec(c, s); } });
    ok(await remoteops.move(spy, d, ['f.txt', 'tree'], far), 2);
    assert.deepStrictEqual([read(path.join(far, 'f.txt')), read(path.join(far, 'tree', 'a', 'b'))], ['file', 'deep']);
    assert.ok(!fs.existsSync(path.join(d, 'f.txt')) && !fs.existsSync(path.join(d, 'tree')));
    assert.ok(commands.every((c) => c.startsWith('exec mv -n -T -- \'')), commands.join(';'));
    fs.writeFileSync(path.join(far, 'over'), 'old');
    server.own(far);
    replies = [{ action: 'overwrite' }];
    ok(await remoteops.move(await context(), d, ['over'], far));
    assert.deepStrictEqual([read(path.join(far, 'over')), fs.existsSync(path.join(d, 'over'))], ['new', false]);
    /* mv -n says nothing when it does not move. */
    const back = box();
    let r = await remoteops.move(await context({ exec: async () => ({ code: 0, stdout: '', stderr: '' }) }), far, ['f.txt'], back);
    assert.match(r.failed[0].error, /did not move/);
    /* A mv without -T. */
    const tried = [];
    const busybox = await context({ exec: (c, s) => { tried.push(c); return c.includes(' -T ') ? Promise.resolve({ code: 1, stderr: 'mv: unrecognized option: T', stdout: '' }) : session.exec(c, s); } });
    ok(await remoteops.move(busybox, far, ['f.txt'], back));
    assert.strictEqual(tried.length, 2);
    r = await remoteops.move(await context({ canExec: async () => false }), far, ['tree'], back);
    assert.match(r.failed[0].error, /another filesystem/);
    assert.ok(fs.existsSync(path.join(far, 'tree')));
  });

  await t.test('cancel: the command is stopped and the partial copy is named', async () => {
    assert.strictEqual(await session.canExec(), true);
    const abort = new AbortController();
    const running = session.exec('exec sleep 37', abort.signal);
    await sleep(500);
    const sleeping = () => { try { return execFileSync('pgrep', ['-u', server.user, '-f', '^sleep 37$']).toString().trim(); } catch { return ''; } };
    assert.ok(sleeping());
    abort.abort();
    assert.deepStrictEqual(await running, { cancelled: true, stillRunning: false });
    await until(() => !sleeping(), 'sleep to end', 5000);
    const d = box();
    fill(d, { a: 'a', b: 'b' });
    const stop = new AbortController();
    /* A copy that takes a while: the real command is replaced, the cancel path is the real one. */
    const slow = await context({ signal: stop.signal, exec: (c, s) => session.exec('exec sleep 38', s) });
    setTimeout(() => stop.abort(), 600);
    const r = await remoteops.duplicate(slow, d, ['a', 'b'], d);
    assert.deepStrictEqual([r.cancelled, r.done, r.failed], [true, 0, []]);
    assert.match(r.partial, /a - copy\.dermaga-partial-[0-9a-f]{8}$|a - copy\.dermaga-partial/);
  });

  await t.test('connection lost while a command runs is reported', async () => {
    const running = session.exec('exec sleep 39');
    const failed = assert.rejects(running, /Connection lost/);
    await sleep(500);
    session.client._sock.destroy();
    await failed;
    await until(() => session.status === 'closed', 'closed');
    await assert.rejects(async () => session.exec('true'), /Not connected/);
    session = await connect();
  });

  await t.test('a server that refuses commands: files through SFTP, folders refused', async () => {
    await server.restart({ forceSftp: true });
    session.close();
    /* Such an account cannot hold a terminal, so give a session object a bare connection. */
    const { Client } = require('ssh2');
    const only = new Session({ server: { host: '127.0.0.1', port: server.port }, hostkeys, secrets, prompt: async () => null });
    only.client = new Client();
    await new Promise((resolve, reject) => only.client.on('ready', resolve).on('error', reject)
      .connect({ host: '127.0.0.1', port: server.port, username: server.user, password: server.password }));
    only.status = 'connected';
    session = only;
    const d = box();
    fill(d, { 'f.bin': crypto.randomBytes(700000), 'dir/x': '' });
    fs.chmodSync(path.join(d, 'f.bin'), 0o750);
    assert.strictEqual(await only.canExec(), false);
    ok(await remoteops.duplicate(await context(), d, ['f.bin'], `${d}/g.bin`));
    assert.strictEqual(sha(path.join(d, 'g.bin')), sha(path.join(d, 'f.bin')));
    assert.strictEqual(fs.statSync(path.join(d, 'g.bin')).mode & 0o777, 0o750);
    const r = await remoteops.duplicate(await context(), d, ['dir'], `${d}/dir2`);
    assert.match(r.failed[0].error, /does not allow commands/);
    assert.ok(!fs.existsSync(path.join(d, 'dir2')));
    only.client.end();
    await server.restart();
  });
});

test('transfers between the panels: conflict shows both files; links to folders are not followed', { skip: LINUX }, async (t) => {
  const server = await startSshd();
  const secrets = createSecrets(path.join(tmp(), 'secrets.json'), { isEncryptionAvailable: () => false });
  const session = new Session({
    server: { id: 's', name: 'test', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '' },
    hostkeys: createHostKeys(path.join(tmp(), 'k.json')), secrets, prompt: async (kind) => (kind === 'hostkey' ? true : { value: server.password }),
  });
  t.after(async () => { session.close(); await server.destroy(); });
  session.on('data', (d) => session.ack(d.length));
  await session.connect();
  const queue = new TransferQueue(() => session.sftp());
  const local = tmp();
  const outside = tmp();
  const remote = path.join(server.home, 'r');
  fs.mkdirSync(remote);
  fs.mkdirSync(path.join(local, 'folder'));
  fs.writeFileSync(path.join(local, 'folder', 'in'), 'in');
  fs.writeFileSync(path.join(outside, 'secret'), 'outside');
  fs.symlinkSync(outside, path.join(local, 'folder', 'jump'));
  fs.writeFileSync(path.join(local, 'f'), 'local!!');
  fs.writeFileSync(path.join(remote, 'f'), 'rem');
  server.own(remote);
  const seen = [];
  const ask = async (name, p, info) => { seen.push(info); return { action: 'skip' }; };
  const panel = createLocal({ trash: async () => {}, reveal: () => {} });
  await queue.addUploads(panel.paths(local, ['f', 'folder']), remote, ask);
  await until(() => !queue.busy(), 'upload');
  assert.deepStrictEqual(fs.readdirSync(path.join(remote, 'folder')), ['in']);
  assert.ok(queue.list().some((j) => j.state === 'skipped' && /not followed/.test(j.error)));
  await queue.addDownloads(remote, ['f'], local, ask);
  assert.deepStrictEqual(seen.map((i) => [i.source.size, i.target.size]), [[7, 3], [3, 7]]);
  assert.ok(seen.every((i) => i.source.mtime > 1e9 && i.target.mtime > 1e9));
  assert.strictEqual(read(path.join(local, 'f')), 'local!!');
});
