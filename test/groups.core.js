// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Groups, favorites, start folders and the connections of the server form. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startSshd } = require('./sshd');
const { createStore, COLORS } = require('../src/core/store');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session } = require('../src/core/session');
const exchange = require('../src/core/exchange');
const files = require('../src/core/files');
const { startCdCommand } = require('../src/core/paths');
const { probeSession, testConnection, listFolders } = require('../src/core/probe');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-groups-')); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const LINUX = process.platform === 'win32' && 'needs Linux';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}
const cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(Buffer.from(`enc:${s}`).map((b) => b ^ 0x5a)),
  decryptString: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString().slice(4),
};
const demo = (name, extra = {}) => ({ name, host: `${name}.example`, username: 'demo', ...extra });

/* The modules of 0.5.1 as released, to see that it still reads what is written now. */
function release051() {
  const dir = tmp();
  for (const name of ['exchange.js', 'store.js']) {
    fs.writeFileSync(path.join(dir, name), execFileSync('git', ['show', `v0.5.1:src/core/${name}`], { cwd: path.join(__dirname, '..') }));
  }
  return { exchange: require(path.join(dir, 'exchange.js')), store: require(path.join(dir, 'store.js')) };
}
const noRelease = (() => {
  try { execFileSync('git', ['rev-parse', '-q', '--verify', 'v0.5.1^{commit}'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' }); return false; } catch { return 'the v0.5.1 tag is not here'; }
})();

test('groups: colours are checked and only what is given changes', () => {
  const store = createStore(tmp());
  const a = store.saveFolder({ name: 'Production', color: 'orange' });
  assert.strictEqual(a.color, 'orange');
  for (const bad of ['Orange', '#F2A65A', 'red', 'url(x)', 7, null]) assert.strictEqual(store.saveFolder({ id: a.id, color: bad }).color, '', String(bad));
  for (const color of COLORS) assert.strictEqual(store.saveFolder({ id: a.id, color }).color, color);
  assert.strictEqual(store.saveFolder({ id: a.id, name: 'Prod' }).color, 'pink');
  assert.strictEqual(store.saveFolder({ id: a.id, color: '' }).name, 'Prod');
  assert.strictEqual(store.saveFolder({ name: 'Plain', color: 'nope' }).color, undefined);
  assert.throws(() => store.saveFolder({ id: a.id, name: ' ' }), /Group name is required/);
});

test('groups: moving several entries, never into themselves, and undoing', () => {
  const dir = tmp();
  const store = createStore(dir);
  const top = store.saveFolder({ name: 'Top' }).id;
  const middle = store.saveFolder({ name: 'Middle', parentId: top }).id;
  const bottom = store.saveFolder({ name: 'Bottom', parentId: middle }).id;
  const other = store.saveFolder({ name: 'Other' }).id;
  const servers = ['a', 'b', 'c'].map((n) => store.saveServer(demo(n)).id);
  const inBottom = store.saveServer(demo('deep', { folderId: bottom })).id;
  const before = JSON.stringify(store.list());
  for (const target of [top, middle, bottom]) assert.throws(() => store.moveItems({ servers, folders: [top] }, target), /into itself/);
  assert.throws(() => store.moveItems({ folders: [middle] }, bottom), /into itself/);
  assert.throws(() => store.moveItems({ servers: [...servers, 'gone'] }, other), /no longer there/);
  assert.throws(() => store.moveItems({ servers }, 'gone'), /Group not found/);
  assert.strictEqual(JSON.stringify(store.list()), before, 'a refused move changes nothing');

  /* What is inside a moved group is not pulled out of it. */
  const first = store.moveItems({ servers: [...servers, inBottom], folders: [top, bottom] }, other);
  assert.deepStrictEqual([first.servers.length, first.folders.length], [3, 1]);
  assert.strictEqual(store.getServer(inBottom).folderId, bottom);
  assert.strictEqual(createStore(dir).list().folders.find((f) => f.id === top).parentId, other, 'saved');
  assert.strictEqual(store.undoMove(first), 4);
  assert.strictEqual(JSON.stringify(store.list()), before, 'exactly as before');

  /* A move that changes nothing has nothing to undo. */
  assert.deepStrictEqual(store.moveItems({ servers }, null).servers, []);

  /* Undo after something was deleted: the rest goes back, nothing breaks. */
  const second = store.moveItems({ servers: [...servers, inBottom], folders: [middle] }, other);
  store.removeServer(servers[0]);
  store.removeFolder(top);
  assert.strictEqual(store.undoMove(second), 2, 'b and c go back');
  const after = store.list();
  assert.strictEqual(after.servers.find((s) => s.id === inBottom).folderId, bottom, 'it went along with its group');
  assert.strictEqual(after.folders.find((f) => f.id === middle).parentId, other, 'its old group is gone');
  assert.ok(!after.servers.some((s) => s.id === servers[0]));

  /* The destination itself was deleted: nothing to take back from there. */
  const third = store.moveItems({ servers: [servers[1]] }, other);
  store.removeFolder(other);
  assert.strictEqual(store.undoMove(third), 0);

  /* Undo never makes a group its own parent. */
  const x = store.saveFolder({ name: 'X' }).id;
  const y = store.saveFolder({ name: 'Y', parentId: x }).id;
  const out = store.moveItems({ folders: [y] }, null);
  store.moveItems({ folders: [x] }, y);
  assert.strictEqual(store.undoMove(out), 0);
  const parents = Object.fromEntries(store.list().folders.map((f) => [f.id, f.parentId]));
  assert.deepStrictEqual([parents[x], parents[y]], [y, null]);
});

test('favorites stay through an edit and are not copied', () => {
  const store = createStore(tmp());
  const s = store.saveServer(demo('a'));
  store.setFavorite(s.id, true);
  assert.strictEqual(store.saveServer({ ...demo('a2'), id: s.id }).favorite, true);
  assert.strictEqual(store.saveServer({ ...store.getServer(s.id), id: undefined }).favorite, undefined);
  store.setFavorite(s.id, false);
  assert.ok(!('favorite' in store.getServer(s.id)));
  assert.throws(() => store.setFavorite('gone', true));
});

test('100 servers and more in nested groups: moved, exported, chosen', async () => {
  const dir = tmp();
  const store = createStore(dir);
  let parent = null;
  const groups = [];
  for (let i = 0; i < 12; i++) groups.push((parent = store.saveFolder({ name: `Level ${i}`, parentId: i % 4 ? parent : null, color: COLORS[i % COLORS.length] }).id));
  const servers = Array.from({ length: 240 }, (_, i) => store.saveServer(demo(`host${i}`, { folderId: groups[i % 12] })).id);
  const started = Date.now();
  const undo = store.moveItems({ servers, folders: [] }, groups[0]);
  assert.strictEqual(undo.servers.length, 220);
  assert.strictEqual(store.undoMove(undo), 220);
  assert.ok(Date.now() - started < 2000);
  const some = exchange.selectServers(store.list(), servers.slice(0, 3));
  assert.deepStrictEqual([some.servers.length, some.folders.length], [3, 3]);
  const parsed = exchange.parseExchange(await exchange.buildExport(store.list()));
  assert.strictEqual(parsed.items.length, 240);
  assert.strictEqual(parsed.colors.size, 12);
});

test('export keeps group colours and the start folder setting; import colours only new groups', async () => {
  const source = createStore(tmp());
  const production = source.saveFolder({ name: 'Production', color: 'orange' }).id;
  const inner = source.saveFolder({ name: 'Web', parentId: production, color: 'blue' }).id;
  source.saveFolder({ name: 'Empty', color: 'teal' });
  source.saveServer(demo('web', { folderId: inner, startDir: '~/a b', startInTerminal: true }));
  const text = await exchange.buildExport(source.list());
  assert.strictEqual(JSON.parse(text).version, 1);

  const target = createStore(tmp());
  target.saveFolder({ name: 'Production', color: 'pink' });
  const secrets = { available: () => false };
  const parsed = exchange.parseExchange(text);
  await exchange.applyImport({ parsed, items: parsed.items, filePassword: null, store: target, secrets });
  const got = Object.fromEntries(target.list().folders.map((f) => [f.name, f.color]));
  assert.deepStrictEqual(got, { Production: 'pink', Web: 'blue', Empty: 'teal' });
  assert.deepStrictEqual([target.list().servers[0].startDir, target.list().servers[0].startInTerminal], ['~/a b', true]);

  /* A colour that is not one of the names is dropped. */
  const odd = JSON.parse(text);
  odd.folders[0].color = 'red;background:url(x)';
  const fresh = createStore(tmp());
  const second = exchange.parseExchange(JSON.stringify(odd));
  await exchange.applyImport({ parsed: second, items: second.items, filePassword: null, store: fresh, secrets });
  assert.strictEqual(fresh.list().folders.find((f) => f.name === 'Production').color, undefined);
});

test('0.5.1 reads a new export, with and without passwords, and a new servers.json', { skip: noRelease }, async () => {
  const old = release051();
  const dir = tmp();
  const store = createStore(dir);
  const group = store.saveFolder({ name: 'Production', color: 'orange' }).id;
  const s = store.saveServer(demo('web', { folderId: group, startDir: '~/x', startInTerminal: true }));
  store.setFavorite(s.id, true);
  for (const secrets of [null, { [s.id]: { password: 'invented-secret' } }]) {
    const text = await exchange.buildExport(store.list(), secrets, secrets ? 'a file password' : '');
    const parsed = old.exchange.parseExchange(text);
    assert.deepStrictEqual([parsed.items.length, parsed.skipped, parsed.items[0].folderPath], [1, 0, ['Production']]);
    if (secrets) assert.strictEqual((await old.exchange.decryptSecrets(parsed.envelope, 'a file password')).get(s.id).password, 'invented-secret');
  }
  const notices = [];
  const reread = old.store.createStore(dir, (m) => notices.push(m));
  assert.deepStrictEqual([reread.list().folders.length, reread.list().servers.length, notices], [1, 1, []]);
  /* An edit there keeps what it does not know about. */
  reread.saveServer({ ...reread.getServer(s.id), name: 'renamed' });
  reread.saveFolder({ id: group, name: 'Prod' });
  const back = createStore(dir).list();
  assert.deepStrictEqual([back.folders[0].color, back.servers[0].favorite], ['orange', true]);
});

test('the command for a start folder', () => {
  assert.strictEqual(startCdCommand('~'), 'cd ~\r');
  assert.strictEqual(startCdCommand('~/'), 'cd ~\r');
  assert.strictEqual(startCdCommand("~/it's a \"dir\" $(x)"), "cd ~/'it'\\''s a \"dir\" $(x)'\r");
  assert.strictEqual(startCdCommand('/srv/a b'), "cd '/srv/a b'\r");
  assert.strictEqual(startCdCommand('-rf'), "cd -- '-rf'\r");
  assert.strictEqual(startCdCommand('~other'), "cd '~other'\r");
  for (const bad of ['a\nreboot', '~/a\rx', '/a/\x1b[201~', '~/\x00']) assert.throws(() => startCdCommand(bad), /control characters/);
});

test('start folders and the form connections against sshd', { skip: LINUX }, async (t) => {
  const server = await startSshd();
  t.after(() => server.destroy());
  const odd = "it's $HOME `x` & co";
  fs.mkdirSync(path.join(server.home, odd, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(server.home, 'a file'), 'x');
  server.own(server.home);
  const data = tmp();
  const store = createStore(data);
  const secrets = createSecrets(path.join(data, 'secrets.json'), cipher);
  const hostkeys = createHostKeys(path.join(data, 'known_hosts.json'));
  const networkKeys = new Set();
  const form = (extra = {}) => ({ name: 't', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '', startDir: '', ...extra });
  const probe = (extra, { given = {}, stored = null, answers = {} } = {}) => {
    const asked = [];
    const session = probeSession({ server: form(extra), given, stored, hostkeys, secrets, networkKeys,
      prompt: async (kind) => { asked.push(kind); const a = answers[kind]; return typeof a === 'function' ? a() : a ?? null; } });
    return Object.assign(session, { asked });
  };
  const files0 = () => fs.readdirSync(data).sort().join();

  await t.test('a refused host key or a cancelled question saves nothing', async () => {
    const s = probe({}, { given: { password: server.password }, answers: { hostkey: false } });
    const r = await testConnection(s).done;
    assert.deepStrictEqual([r.ok, r.cancelled, r.message, s.asked], [false, true, 'Host key was not trusted.', ['hostkey']]);
    const c = probe({}, { answers: { hostkey: true } });
    assert.deepStrictEqual([(await testConnection(c).done).cancelled, c.asked], [true, ['password']]);
    assert.strictEqual(secrets.has('').hasPassword, false);
    assert.strictEqual(files0(), '');
    assert.strictEqual(c.status, 'closed');
  });

  await t.test('stopping a test that waits for an answer ends it at once', async () => {
    const s = probe({}, { answers: { hostkey: () => new Promise(() => {}) } , given: { password: server.password } });
    const running = testConnection(s);
    await until(() => s.asked.length, 'the host key question');
    running.cancel();
    const r = await running.done;
    assert.deepStrictEqual([r.ok, r.cancelled], [false, true]);
    assert.strictEqual(s.client, null);
    assert.strictEqual(files0(), '');
  });

  await t.test('success saves only the trusted host key; a password typed for it is not kept', async () => {
    const s = probe({ startDir: `~/${odd}` }, { answers: { hostkey: true, password: { value: server.password, remember: true } } });
    const r = await testConnection(s).done;
    assert.ok(r.ok, r.message);
    assert.match(r.message, /^Connected in \d+\.\d s\. Sign-in works and the start folder exists\.$/);
    assert.deepStrictEqual(s.asked, ['password', 'hostkey']);
    assert.strictEqual(files0(), 'known_hosts.json');
    assert.strictEqual(store.list().servers.length, 0);
    assert.strictEqual(s.status, 'closed');
  });

  await t.test('a wrong password, a missing start folder and a file as start folder are reported', async () => {
    const bad = probe({}, { given: { password: 'not it' } });
    const r = await testConnection(bad).done;
    assert.deepStrictEqual([r.ok, r.message, bad.asked], [false, 'The server rejected the password.', []]);
    for (const startDir of ['~/no/such', 'a file']) {
      const s = probe({ startDir }, { given: { password: server.password } });
      const missing = await testConnection(s).done;
      assert.strictEqual(missing.ok, false);
      assert.match(missing.message, /^Sign-in works, but the start folder cannot be opened:/);
    }
    const down = probe({ port: 1 }, { given: { password: 'x' } });
    assert.match((await testConnection(down).done).message, /Connection refused/);
    assert.strictEqual(files0(), 'known_hosts.json');
  });

  await t.test('a saved password is used only for the account it was saved for', async () => {
    const stored = store.saveServer(form());
    secrets.set(stored.id, 'password', server.password);
    const same = probe({}, { stored });
    assert.ok((await testConnection(same).done).ok);
    assert.deepStrictEqual(same.asked, []);
    for (const [extra, given] of [[{ host: 'localhost' }, {}], [{ username: 'root' }, {}], [{}, { forgetPassword: true }]]) {
      const other = probe(extra, { stored, given, answers: { hostkey: true } });
      await testConnection(other).done;
      assert.ok(other.asked.includes('password'), JSON.stringify([extra, given, other.asked]));
    }
    hostkeys.remove('localhost', server.port);
  });

  await t.test('browsing lists folders only, with "~" paths', async () => {
    const s = probe({}, { given: { password: server.password } });
    await s.signIn();
    const sftp = await s.sftp();
    const home = await listFolders(sftp, '');
    assert.strictEqual(home.path, server.home);
    assert.ok(home.folders.includes(odd) && !home.folders.includes('a file'));
    assert.deepStrictEqual((await listFolders(sftp, `~/${odd}`)).folders, ['inner']);
    assert.strictEqual((await listFolders(sftp, '~')).path, server.home);
    assert.strictEqual(await files.resolveDir(sftp, `~/${odd}/inner/..`), path.join(server.home, odd));
    s.close();
    assert.strictEqual(s.status, 'closed');
  });

  await t.test('the terminal goes to the start folder, quotes and spaces and all', async () => {
    for (const startDir of [`~/${odd}`, `${server.home}/${odd}/inner`, odd]) {
      const session = new Session({ server: { ...form({ startDir }), id: 'x', startInTerminal: true }, hostkeys, secrets: { get: () => server.password, available: () => false }, prompt: async () => null });
      let out = '';
      session.on('data', (d) => { out += d; });
      await session.connect();
      const want = startDir.startsWith('/') ? startDir : path.join(server.home, odd);
      await until(() => /cd /.test(out), 'the cd');
      await sleep(200);
      session.write('echo "AT=$(pwd)="\n');
      await until(() => out.includes(`AT=${want}=`), `${want} in ${JSON.stringify(out)}`);
      session.close();
    }
  });

  await t.test('no cd when off, when the user typed first, or with control characters', async () => {
    const run = async (extra, first) => {
      const session = new Session({ server: { ...form(extra), id: 'x' }, hostkeys, secrets: { get: () => server.password, available: () => false }, prompt: async () => null });
      let out = '';
      session.on('data', (d) => { out += d; });
      await session.connect();
      if (first) session.write(first);
      await sleep(1200);
      session.close();
      return out;
    };
    assert.ok(!/cd /.test(await run({ startDir: '/tmp', startInTerminal: false })));
    assert.ok(!/cd /.test(await run({ startDir: '/tmp', startInTerminal: true }, 'ec')));
    /* What the terminal answers by itself is not typing. */
    assert.match(await run({ startDir: '/tmp', startInTerminal: true }, '\x1b[?1;2c'), /cd '\/tmp'/);
    const refused = await run({ startDir: '/tmp/a\nid', startInTerminal: true });
    assert.match(refused, /did not go to the start folder/);
    assert.ok(!/uid=/.test(refused));
  });
});
