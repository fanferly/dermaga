// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The file panels: what is listed, what is kept in the settings, and the work on files. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const { startSshd } = require('./sshd');
const files = require('../src/core/files');
const bulk = require('../src/core/bulk');
const { createLocal } = require('../src/core/localfs');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session } = require('../src/core/session');
const { createStore } = require('../src/core/store');
const { TransferQueue } = require('../src/core/transfers');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-test-')); made.push(d); return d; };
/* These need Linux: an OpenSSH server, root, or Unix links. */
const LINUX = process.platform === 'win32' && 'needs Linux';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const put = (root, name, content = '') => {
  const p = path.join(root, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};

/* A private server and a signed-in session on it, ended with the test. */
async function connected(t) {
  const server = await startSshd();
  const dir = tmp();
  const session = new Session({
    server: { id: 's', name: 'test', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '' },
    hostkeys: createHostKeys(path.join(dir, 'known_hosts.json')),
    secrets: createSecrets(path.join(dir, 'secrets.json'), { isEncryptionAvailable: () => false }),
    prompt: async (kind) => (kind === 'hostkey' ? true : { value: server.password }),
  });
  t.after(async () => { session.close(); await server.destroy(); });
  session.on('data', (d) => session.ack(d.length));
  await session.connect();
  assert.strictEqual(session.status, 'connected');
  const sftp = await session.sftp();
  const box = path.join(server.home, 'box');
  fs.mkdirSync(box);
  const ctx = { sftp, exec: (c, s) => session.exec(c, s), canExec: () => session.canExec() };
  return { server, session, sftp, box, ctx };
}

test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

test('owner and group come from the long name only when every part fits', () => {
  const line = 'drwxr-xr-x    2 deploy   www-data     4096 Dec 29 10:41 logs';
  assert.deepStrictEqual(files.owners(line, 'logs', 4096), { owner: 'deploy', group: 'www-data' });
  assert.deepStrictEqual(files.owners('-rw-r--r--+ 1 1001 1001 7 Jan  2  2020 a b', 'a b', 7), { owner: '1001', group: '1001' });
  for (const [text, name, size] of [
    [line, 'logs', 4095], [line, 'other', 4096], ['', 'logs', 0], [undefined, 'logs', 0],
    ['drwxr-xr-x 2 deploy domain users 4096 Dec 29 10:41 logs', 'logs', 4096],
    ['drwxr-xr-x 2 de\u202eploy staff 4096 Dec 29 10:41 logs', 'logs', 4096],
    ['drwxr-xr-x 2 deploy st<aff 4096 Dec 29 10:41 logs', 'logs', 4096],
    [`-rw-r--r-- 1 ${'a'.repeat(65)} staff 1 Dec 29 10:41 f`, 'f', 1],
    ['total 4', 'total', 4],
  ]) assert.strictEqual(files.owners(text, name, size), null, String(text));
});

test('column choices are cleaned on the way in and on the way back', () => {
  const dir = tmp();
  const store = createStore(dir);
  assert.deepStrictEqual(store.settings().columns, {});
  store.setSettings({ columns: { remote: { shown: ['owner', 'size', 'evil', '__proto__'], widths: { size: 9, mode: 5000, owner: 70.4, evil: 80, link: 'x' } } } });
  assert.deepStrictEqual(store.settings().columns, { remote: { shown: ['size', 'owner'], widths: { size: 40, mode: 600, owner: 70 } } });
  store.setSettings({ columns: { local: { shown: ['owner', 'type'] } } });
  assert.deepStrictEqual(store.settings().columns.local, { shown: ['type'], widths: {} });
  assert.deepStrictEqual(store.settings().columns.remote.shown, ['size', 'owner']);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ columns: { remote: 5, local: { shown: 'x', widths: null } } }));
  assert.deepStrictEqual(createStore(dir).settings().columns, { local: { widths: {} } });
});

test('folder size and checksum on a server', { skip: LINUX }, async (t) => {
  const { server, box, sftp, ctx } = await connected(t);
  const outside = tmp();
  put(outside, 'huge', Buffer.alloc(100000));
  put(box, 'a/one', 'x'.repeat(10));
  put(box, 'a/b/two', 'y'.repeat(20));
  fs.symlinkSync(outside, path.join(box, 'a/away'));
  const data = crypto.randomBytes(1500000);
  put(box, 'data.bin', data);
  put(box, "it's $(touch PWNED) -n\\x", data);
  put(box, 'new\nline', data);
  put(box, '-dash', 'd');
  put(box, 'empty', '');
  put(box, 'locked/secret', 'z');
  server.own(box);
  fs.chmodSync(path.join(box, 'locked'), 0);

  await t.test('a folder is counted without entering links', async () => {
    const size = await bulk.folderSize(sftp, path.join(box, 'a'));
    assert.deepStrictEqual(size, { bytes: 30 + fs.lstatSync(path.join(box, 'a/away')).size, files: 3, folders: 1, unread: 0 });
    assert.strictEqual((await bulk.folderSize(sftp, box)).unread, 1);
    const stop = new AbortController();
    await assert.rejects(bulk.folderSize(sftp, box, stop.signal, () => stop.abort()), (e) => e.cancelled === true);
  });

  await t.test('sha256sum runs on the server, with any name quoted', async () => {
    for (const name of ['data.bin', "it's $(touch PWNED) -n\\x", '-dash', 'empty']) {
      assert.deepStrictEqual(await bulk.remoteHash(ctx, path.join(box, name)), { hash: sha(path.join(box, name)), via: 'sha256sum' }, name);
    }
    assert.ok(!fs.existsSync(path.join(server.home, 'PWNED')) && !fs.existsSync(path.join(box, 'PWNED')));
  });

  await t.test('without commands, and for names that cannot be in one, it is read over SFTP', async () => {
    const commands = [];
    const spy = { ...ctx, exec: (c, s) => { commands.push(c); return ctx.exec(c, s); } };
    assert.deepStrictEqual(await bulk.remoteHash(spy, path.join(box, 'new\nline')), { hash: sha(path.join(box, 'data.bin')), via: 'SFTP' });
    assert.deepStrictEqual(commands, []);
    const shown = [];
    const no = { sftp, canExec: async () => false, exec: () => assert.fail('no command may run'), progress: (done, total) => shown.push([done, total]) };
    assert.deepStrictEqual(await bulk.remoteHash(no, path.join(box, 'data.bin')), { hash: sha(path.join(box, 'data.bin')), via: 'SFTP' });
    assert.deepStrictEqual(shown.at(-1), [1500000, 1500000]);
    const absent = { ...ctx, exec: async () => ({ code: 127, stdout: '', stderr: 'not found' }) };
    assert.strictEqual((await bulk.remoteHash(absent, path.join(box, 'data.bin'))).via, 'SFTP');
    const stop = new AbortController();
    await assert.rejects(bulk.remoteHash({ ...no, signal: stop.signal, progress: () => stop.abort() }, path.join(box, 'data.bin')), (e) => e.cancelled === true);
    await assert.rejects(bulk.remoteHash(ctx, box), /Only regular files/);
    execFileSync('mkfifo', [path.join(box, 'pipe')]);
    await assert.rejects(bulk.remoteHash(ctx, path.join(box, 'pipe')), /Only regular files/);
  });

  await t.test('a link is described as a link with where it points', async () => {
    const info = await bulk.info(sftp, path.join(box, 'a/away'));
    assert.deepStrictEqual([info.type, info.link, info.targetDir], ['link', outside, true]);
    const listed = await files.list(sftp, path.join(box, 'a'), { links: true });
    assert.strictEqual(listed.find((e) => e.name === 'away').link, outside);
    assert.strictEqual((await files.list(sftp, path.join(box, 'a'))).find((e) => e.name === 'away').link, undefined);
    assert.strictEqual(listed.find((e) => e.name === 'one').owner, server.user);
  });
});

test('size and checksum on this computer', { skip: LINUX }, async () => {
  const dir = tmp();
  const outside = tmp();
  put(outside, 'huge', Buffer.alloc(100000));
  put(dir, 'a/one', 'x'.repeat(10));
  put(dir, 'a/b/two', 'y'.repeat(20));
  fs.symlinkSync(outside, path.join(dir, 'a/away'));
  put(dir, 'data.bin', crypto.randomBytes(3000000));
  execFileSync('mkfifo', [path.join(dir, 'pipe')]);
  const local = createLocal({ trash: async () => {}, reveal: () => {} });
  assert.deepStrictEqual(await local.measure(dir, 'a'), { bytes: 30 + fs.lstatSync(path.join(dir, 'a/away')).size, files: 3, folders: 1, unread: 0 });
  assert.deepStrictEqual(await local.hash(dir, 'data.bin'), { hash: sha(path.join(dir, 'data.bin')) });
  await assert.rejects(local.hash(dir, 'pipe'), /Only regular files/);
  await assert.rejects(local.hash(dir, '..'), /Invalid file name/);
  await assert.rejects(local.measure(dir, 'a/b'), /Invalid file name/);
  const info = await local.info(path.join(dir, 'a'), 'away');
  assert.deepStrictEqual([info.type, info.link, info.targetDir], ['link', outside, true]);
  const stop = new AbortController();
  await assert.rejects(local.hash(dir, 'data.bin', stop.signal, () => stop.abort()), (e) => e.cancelled === true);
  await assert.rejects(local.measure(dir, 'a', stop.signal), (e) => e.cancelled === true);
});

test('bookmarks and recent folders are kept with limits, and go with their server', () => {
  const dir = tmp();
  const store = createStore(dir);
  const one = store.saveServer({ name: 'a', host: 'h', port: 22, username: 'u', auth: 'password' });
  for (let i = 0; i < 8; i++) store.addRecent(one.id, `/r/${i}`);
  store.addRecent(one.id, '/r/5');
  assert.deepStrictEqual(store.places(one.id).recent, ['/r/5', '/r/7', '/r/6', '/r/4', '/r/3']);
  for (let i = 0; i < 50; i++) store.addBookmark(one.id, `/b/${i}`);
  store.addBookmark(one.id, '/b/0');
  assert.strictEqual(store.places(one.id).bookmarks.length, 50);
  assert.throws(() => store.addBookmark(one.id, '/b/50'), /no room/);
  for (const key of ['@local', 'k2', 'k3']) for (let i = 0; i < 50; i++) store.addBookmark(key, `/b/${i}`);
  assert.throws(() => store.addBookmark('k4', '/b'), /no room/);
  store.removeBookmark('k2', '/b/0');
  store.addBookmark('k4', '/b');
  for (const bad of ['', 'x\0y', 'a'.repeat(5000), 5]) assert.throws(() => store.addBookmark('k5', bad), /cannot be bookmarked/);
  /* The window cannot write them by way of the settings, and they are not exported. */
  store.setSettings({ bookmarks: { evil: ['/x'] }, recent: { evil: ['/x'] } });
  assert.deepStrictEqual(createStore(dir).places('evil'), { bookmarks: [], recent: [] });
  assert.ok(!JSON.stringify(store.list()).includes('/b/1'));
  assert.deepStrictEqual(createStore(dir).places(one.id), store.places(one.id));
  store.removeServer(one.id);
  assert.deepStrictEqual(createStore(dir).places(one.id), { bookmarks: [], recent: [] });
  assert.strictEqual(createStore(dir).places('@local').bookmarks.length, 50);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"bookmarks":{"__proto__":["/a"],"ok":[1,"/a","/a"],"bad key":["/a"]},"recent":[]}');
  assert.deepStrictEqual(createStore(dir).settings().bookmarks, { ok: ['/a'] });
});

test('delete and permissions on a server: counted, cancellable, never through a link', { skip: LINUX }, async (t) => {
  const { server, box, sftp } = await connected(t);
  const outside = path.join(server.home, 'outside');
  put(outside, 'keep/precious', 'p');
  fs.chmodSync(path.join(outside, 'keep/precious'), 0o640);
  const fill = (name) => {
    for (let i = 0; i < 20; i++) put(box, `${name}/sub/f${i}`, 'x');
    put(box, `${name}/top.sh`, '#!/bin/sh\n');
    fs.symlinkSync(outside, path.join(box, `${name}/sub/to-folder`));
    fs.symlinkSync(path.join(outside, 'keep/precious'), path.join(box, `${name}/sub/to-file`));
    server.own(box);
    server.own(outside);
  };
  const untouched = () => {
    assert.strictEqual(fs.readFileSync(path.join(outside, 'keep/precious'), 'utf8'), 'p');
    assert.strictEqual(fs.statSync(path.join(outside, 'keep/precious')).mode & 0o777, 0o640);
    assert.strictEqual(fs.statSync(path.join(outside, 'keep')).mode & 0o777, 0o755);
  };
  const modeOf = (name) => fs.lstatSync(path.join(box, name)).mode & 0o7777;

  await t.test('recursive permissions: folders and files apart, links left alone', async () => {
    fill('c');
    const counts = [];
    const report = await bulk.chmodMany(sftp, box, ['c'], { mode: 0o750, recursive: true, fileMode: 0o600 }, undefined, (done, total) => counts.push([done, total]));
    assert.deepStrictEqual([report.total, report.done, report.failed, report.warnings], [23, 23, [], ['2 links were left unchanged.']]);
    assert.deepStrictEqual(counts.at(-1), [23, 23]);
    assert.deepStrictEqual([modeOf('c'), modeOf('c/sub'), modeOf('c/top.sh'), modeOf('c/sub/f3')], [0o750, 0o750, 0o600, 0o600]);
    untouched();
    /* A chosen link is not followed either. */
    fs.symlinkSync(outside, path.join(box, 'link'));
    assert.deepStrictEqual((await bulk.chmodMany(sftp, box, ['link'], { mode: 0o700, recursive: true })).done, 0);
    assert.strictEqual(fs.statSync(outside).mode & 0o777, 0o755);
    fs.symlinkSync(path.join(outside, 'keep/precious'), path.join(box, 'file-link'));
    const chosen = await bulk.chmodMany(sftp, box, ['file-link'], { mode: 0o700, recursive: true });
    assert.deepStrictEqual([chosen.done, chosen.failed, chosen.warnings], [0, [], ['1 link was left unchanged.']]);
    untouched();
    /* A folder that could not be read is opened up first; one that loses its bits comes last. */
    fs.chmodSync(path.join(box, 'c/sub'), 0);
    assert.deepStrictEqual((await bulk.chmodMany(sftp, box, ['c'], { mode: 0o755, recursive: true, fileMode: 0o644 })).failed, []);
    assert.strictEqual(modeOf('c/sub/f3'), 0o644);
    assert.deepStrictEqual((await bulk.chmodMany(sftp, box, ['c'], { mode: 0o600, recursive: true })).failed, []);
    assert.deepStrictEqual([modeOf('c'), modeOf('c/sub/f3')], [0o600, 0o600]);
    for (const bad of [-1, 0o10000, 1.5, '755']) assert.throws(() => bulk.chmodMany(sftp, box, ['c'], { mode: bad }), /Invalid permissions/);
    assert.throws(() => bulk.chmodMany(sftp, box, ['c'], { mode: 0o755, recursive: true, fileMode: 99999 }), /Invalid permissions/);
    fs.chmodSync(path.join(box, 'c'), 0o755);
  });

  await t.test('failures are reported for each item and the rest goes on', async () => {
    fill('e');
    put(box, 'e/sealed/inner', 'x');
    server.own(path.join(box, 'e/sealed'));
    execFileSync('chown', ['root:root', path.join(box, 'e/sealed'), path.join(box, 'e/sealed/inner')]);
    const changed = await bulk.chmodMany(sftp, box, ['e', 'absent'], { mode: 0o755, recursive: true, fileMode: 0o644 });
    assert.deepStrictEqual(changed.failed.map((f) => f.name).sort(), ['absent', 'e/sealed', 'e/sealed/inner']);
    assert.strictEqual(modeOf('e/sub/f1'), 0o644);
    const removed = await bulk.removeMany(sftp, box, ['e', 'absent']);
    assert.deepStrictEqual(removed.failed.map((f) => f.name).sort(), ['absent', 'e/sealed/inner']);
    assert.deepStrictEqual(fs.readdirSync(path.join(box, 'e')), ['sealed']);
    assert.strictEqual(removed.done, removed.total - 3);
    untouched();
  });

  await t.test('delete counts every item, can be stopped, and removes links only', async () => {
    fill('d');
    const stop = new AbortController();
    const first = await bulk.removeMany(sftp, box, ['d'], stop.signal, (done) => { if (done >= 5) stop.abort(); });
    assert.ok(first.cancelled && first.done >= 5 && first.done < first.total && fs.existsSync(path.join(box, 'd')), JSON.stringify(first));
    const counts = [];
    const second = await bulk.removeMany(sftp, box, ['d'], undefined, (done, total) => counts.push([done, total]));
    assert.deepStrictEqual([second.failed, second.cancelled, second.done], [[], false, second.total]);
    assert.deepStrictEqual(counts.at(-1), [second.total, second.total]);
    assert.ok(!fs.existsSync(path.join(box, 'd')));
    untouched();
    await assert.rejects(async () => { const r = await bulk.removeMany(sftp, box, ['..']); if (r.failed.length) throw new Error(r.failed[0].error); }, /Invalid file name/);
  });
});

test('transfers keep dates, carry rwx only to a new file, and never make a program of a download', { skip: LINUX }, async (t) => {
  const { server, session, sftp, box } = await connected(t);
  const here = tmp();
  const PAST = 1_600_000_000;
  const make = (dir, name, mode, content = name) => {
    const p = put(dir, name, content);
    fs.chmodSync(p, mode);
    fs.utimesSync(p, PAST, PAST);
    return p;
  };
  const state = (p) => { const st = fs.statSync(p); return [st.mode & 0o7777, Math.floor(st.mtimeMs / 1000)]; };
  const overwrite = async () => ({ action: 'overwrite' });
  const run = async (queue, method, ...args) => {
    await queue[method](...args);
    for (let i = 0; queue.busy(); i++) { assert.ok(i < 500, 'transfer'); await new Promise((r) => setTimeout(r, 20)); }
    assert.deepStrictEqual(queue.list().filter((j) => j.state !== 'done').map((j) => j.error), []);
    queue.clearFinished();
  };
  let keep = true;
  const queue = new TransferQueue(() => session.sftp(), 2, { keepDates: () => keep, platform: 'linux' });

  await t.test('upload', async () => {
    const sources = [make(here, 'tool.sh', 0o755), make(here, 'secret', 0o600), make(here, 'odd', 0o7777), make(here, 'locked', 0o444), make(here, 'over', 0o755, 'new contents')];
    put(box, 'over', 'old');
    fs.chmodSync(path.join(box, 'over'), 0o604);
    server.own(box);
    await run(queue, 'addUploads', sources, box, overwrite);
    assert.deepStrictEqual(['tool.sh', 'secret', 'odd', 'locked', 'over'].map((n) => state(path.join(box, n))),
      [[0o755, PAST], [0o600, PAST], [0o777, PAST], [0o444, PAST], [0o604, PAST]]);
    assert.strictEqual(fs.readFileSync(path.join(box, 'over'), 'utf8'), 'new contents');
  });

  await t.test('without "Keep file dates", and from Windows', async () => {
    keep = false;
    await run(queue, 'addUploads', [make(here, 'now', 0o750)], box, overwrite);
    assert.strictEqual(state(path.join(box, 'now'))[0], 0o750);
    assert.ok(state(path.join(box, 'now'))[1] > PAST + 1000);
    keep = true;
    const windows = new TransferQueue(() => session.sftp(), 2, { platform: 'win32' });
    await run(windows, 'addUploads', [make(here, 'from-windows', 0o777)], box, overwrite);
    const [mode, time] = state(path.join(box, 'from-windows'));
    assert.deepStrictEqual([mode & 0o7111, time], [0, PAST]);
  });

  await t.test('download', async () => {
    const down = tmp();
    make(box, 'run', 0o4755);
    make(box, 'plain', 0o644);
    server.own(box);
    fs.chmodSync(path.join(box, 'run'), 0o4755);
    make(down, 'plain', 0o755, 'there before');
    await run(queue, 'addDownloads', box, ['run', 'plain'], down, overwrite);
    for (const name of ['run', 'plain']) {
      const [mode, time] = state(path.join(down, name));
      assert.deepStrictEqual([mode & 0o7111, time], [0, PAST], name);
    }
    keep = false;
    await run(queue, 'addDownloads', box, ['run'], tmp(), overwrite);
    keep = true;
  });

  await t.test('a server that refuses times and permissions does not fail the transfer', async () => {
    const refuse = (...args) => args.at(-1)(Object.assign(new Error('Permission denied'), { code: 3 }));
    Object.assign(sftp, { futimes: refuse, fchmod: refuse });
    try {
      await run(queue, 'addUploads', [make(here, 'refused', 0o700)], box, overwrite);
    } finally {
      delete sftp.futimes;
      delete sftp.fchmod;
    }
    assert.strictEqual(fs.readFileSync(path.join(box, 'refused'), 'utf8'), 'refused');
    assert.ok(state(path.join(box, 'refused'))[1] > PAST + 1000, 'the refusal was met');
  });

  await t.test('the setting is on until switched off, and only true or false is taken', () => {
    const dir = tmp();
    const store = createStore(dir);
    assert.strictEqual(store.settings().keepDates, true);
    store.setSettings({ keepDates: 'no' });
    assert.strictEqual(store.settings().keepDates, true);
    store.setSettings({ keepDates: false });
    assert.strictEqual(createStore(dir).settings().keepDates, false);
  });
});

/* A server where a folder or a file turns into a link between being listed and being worked on. */
test('delete and permissions look again before going into a folder or changing a file', async () => {
  const DIR = 0o040755;
  const FILE = 0o100644;
  const LINK = 0o120777;
  const asked = [];
  const modes = { '/x': DIR, '/x/folder': LINK, '/x/file': LINK };
  const reply = (cb, value) => setImmediate(() => cb(null, value));
  const sftp = {
    lstat: (p, cb) => reply(cb, { mode: modes[p] }),
    /* What a following stat would say of the same names. */
    stat: (p, cb) => reply(cb, { mode: p === '/x/file' ? FILE : DIR }),
    readdir: (p, cb) => {
      asked.push(['list', p]);
      reply(cb, p === '/x' ? [{ filename: 'folder', attrs: { mode: DIR } }, { filename: 'file', attrs: { mode: FILE } }] : [{ filename: 'precious', attrs: { mode: FILE } }]);
    },
    chmod: (p, mode, cb) => { asked.push(['chmod', p]); setImmediate(() => cb(null)); },
    unlink: (p, cb) => { asked.push(['unlink', p]); setImmediate(() => cb(null)); },
    rmdir: (p, cb) => { asked.push(['rmdir', p]); setImmediate(() => cb(null)); },
  };
  await bulk.chmodMany(sftp, '/', ['x'], { mode: 0o700, recursive: true, fileMode: 0o600 });
  assert.deepStrictEqual(asked, [['list', '/x'], ['chmod', '/x']]);
  asked.length = 0;
  await bulk.removeMany(sftp, '/', ['x']);
  assert.deepStrictEqual(asked, [['list', '/x'], ['unlink', '/x/folder'], ['unlink', '/x/file'], ['rmdir', '/x']]);
});
