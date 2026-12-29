// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Pausing transfers, and the notification after long ones. */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { startSshd } = require('./sshd');
const { createStore } = require('../src/core/store');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session } = require('../src/core/session');
const { TransferQueue, speedMeter } = require('../src/core/transfers');
const { watchQueue, notificationText } = require('../src/core/notify');

const LINUX = process.platform === 'win32' && 'needs Linux';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function until(check, what, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(2);
  }
}

test('speed after a pause counts only what moved since it went on', () => {
  let time = 1000;
  const meter = speedMeter(() => time, 5000000);
  time += 1000;
  assert.strictEqual(meter(5001000), 1000);
});

test('pause and resume: no more blocks, the place is given up, the copy is whole; cancel cleans up', { skip: LINUX }, async (t) => {
  const server = await startSshd();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-pause-'));
  const hostkeys = createHostKeys(path.join(work, 'known.json'), () => {});
  const store = createStore(work, () => {});
  const secrets = createSecrets(path.join(work, 'secrets.json'), { isEncryptionAvailable: () => false }, () => {});
  const connect = async () => {
    const saved = store.saveServer({ name: 'p', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    const session = new Session({ server: saved, hostkeys, secrets, prompt: async (kind) => kind === 'hostkey' });
    session.on('data', (d) => session.ack(d.length));
    await session.connect();
    return session;
  };
  const session = await connect();
  t.after(async () => { session.close(); await server.destroy(); fs.rmSync(work, { recursive: true, force: true }); });
  const remote = path.join(server.home, 'r');
  fs.mkdirSync(remote);
  server.own(remote);
  const big = path.join(work, 'big.bin');
  const small = path.join(work, 'small.bin');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 200 * 1024 * 1024);
  const fd = fs.openSync(big, 'r+');
  for (let at = 0; at < 200; at += 7) fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, at * 1024 * 1024);
  fs.closeSync(fd);
  fs.writeFileSync(small, 'small');
  const queue = new TransferQueue(() => session.sftp(), 1);
  const job = (name) => queue.list().find((j) => j.name === name && j.state !== 'skipped');
  const partial = () => fs.readdirSync(remote).filter((n) => n.includes('.part'));
  await queue.addUploads([big, small], remote, async () => ({ action: 'overwrite' }));
  await until(() => job('big.bin').done > 0, 'the start');
  queue.pause(job('big.bin').id);
  assert.strictEqual(job('big.bin').state, 'paused');
  /* The one waiting gets the place. */
  await until(() => job('small.bin').state === 'done', 'the small file');
  const at = job('big.bin').done;
  await sleep(400);
  assert.deepStrictEqual([job('big.bin').done, job('big.bin').state, queue.active, queue.busy()], [at, 'paused', 0, true]);
  assert.ok(at > 0 && at < 200 * 1024 * 1024, `${at}`);
  assert.strictEqual(partial().length, 1);
  queue.resume(job('big.bin').id);
  await until(() => job('big.bin').state === 'done', 'the big file', 120000);
  assert.strictEqual(sha(path.join(remote, 'big.bin')), sha(big));
  assert.strictEqual(queue.active, 0);
  assert.deepStrictEqual(partial(), []);

  /* A download, paused twice. */
  const down = fs.mkdtempSync(path.join(work, 'down-'));
  queue.clearFinished();
  await queue.addDownloads(remote, ['big.bin'], down, async () => null);
  for (const round of [1, 2]) {
    const before = job('big.bin').done;
    await until(() => job('big.bin').done > before, `round ${round}`);
    queue.pause(job('big.bin').id);
    await sleep(100);
    queue.resume(job('big.bin').id);
  }
  await until(() => job('big.bin').state === 'done', 'download', 120000);
  assert.strictEqual(sha(path.join(down, 'big.bin')), sha(big));

  /* Cancel while paused removes the partial file on both sides. */
  for (const dir of ['up', 'down']) {
    queue.clearFinished();
    if (dir === 'up') await queue.addUploads([big], fs.realpathSync(server.home), async () => null);
    else await queue.addDownloads(remote, ['big.bin'], fs.mkdtempSync(path.join(work, 'cancel-')), async () => null);
    const mine = () => queue.list().at(-1);
    await until(() => mine().done > 0, 'start');
    queue.pause(mine().id);
    await sleep(200);
    assert.strictEqual(queue.active, 0);
    queue.cancel(mine().id);
    await until(() => mine().state === 'cancelled', `cancelled ${dir}`);
    const left = dir === 'up' ? fs.readdirSync(server.home) : fs.readdirSync(path.dirname(mine().dst));
    assert.deepStrictEqual(left.filter((n) => n.includes('.part') || n === 'big.bin'), []);
  }

  /* A paused one that waits for its place can still be cancelled, and stopping ends paused ones. */
  queue.clearFinished();
  await queue.addUploads([big], fs.realpathSync(server.home), async () => null);
  const first = queue.list().at(-1).id;
  await until(() => queue.get(first).done > 0, 'start');
  queue.pause(first);
  await sleep(100);
  queue.setConcurrency(0);
  queue.resume(first);
  assert.strictEqual(queue.get(first).state, 'queued');
  queue.cancel(first);
  await until(() => queue.get(first).state === 'cancelled', 'cancelled while waiting');
  queue.setConcurrency(2);
  await queue.addUploads([big], fs.realpathSync(server.home), async () => null);
  const second = queue.list().at(-1).id;
  await until(() => queue.get(second).done > 0, 'start');
  queue.pauseAll();
  await queue.stopAll();
  assert.deepStrictEqual([queue.get(second).state, queue.running.size, queue.active], ['cancelled', 0, 0]);

  /* A connection that ends while paused fails like any other. */
  await queue.addUploads([big], fs.realpathSync(server.home), async () => null);
  const third = queue.list().at(-1).id;
  await until(() => queue.get(third).done > 0, 'start');
  queue.pause(third);
  await sleep(200);
  session.close();
  await until(() => queue.get(third).state === 'failed', 'failed', 10000);
  assert.strictEqual(queue.get(third).error, 'The connection was lost');
  assert.strictEqual(queue.running.size, 0);
});

test('a notification only after a long batch, with plain names', () => {
  const queue = new EventEmitter();
  let busy = false;
  queue.busy = () => busy;
  let time = 0;
  const told = [];
  watchQueue(queue, (batch) => told.push(batch), { now: () => time });
  const run = (took, ...states) => {
    busy = true;
    queue.emit('update', states.map((_, id) => ({ id, name: `f${id}`, state: 'queued' })));
    time += took;
    busy = false;
    queue.emit('update', states.map((state, id) => ({ id, name: `f${id}`, state })));
  };
  run(29999, 'done');
  assert.strictEqual(told.length, 0);
  run(30000, 'done', 'failed', 'skipped', 'cancelled');
  run(40000, 'cancelled');
  assert.deepStrictEqual(told, [{ done: ['f0'], failed: ['f1'] }]);
  assert.deepStrictEqual(notificationText({ done: ['a.txt'], failed: [] }, 'web'), { title: 'Transfer finished', body: 'a.txt — web' });
  assert.deepStrictEqual(notificationText({ done: [], failed: ['a', 'b'] }, 'web'), { title: 'Transfers failed', body: '2 files — web' });
  assert.deepStrictEqual(notificationText({ done: ['a'], failed: ['b'] }, 'web'), { title: 'Transfers finished with errors', body: '1 of 2 files failed — web' });
  assert.strictEqual(notificationText({ done: ['<b>x</b>\u202Egpj\n'], failed: [] }, 'a&b', { markup: true }).body, '&lt;b&gt;x&lt;/b&gt;\ufffdgpj\ufffd — a&amp;b');
  assert.ok(notificationText({ done: ['n'.repeat(300)], failed: [] }, 'web').body.length < 100);
});

test('"What\'s new" in About is the list of the release notes', () => {
  const notes = fs.readFileSync(path.join(__dirname, '..', 'RELEASE_NOTES.md'), 'utf8');
  const { version } = require('../package.json');
  const block = notes.slice(notes.indexOf(`New in ${version}:`), notes.indexOf('Downloads:'));
  const lines = block.split(/\r?\n/).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/\*\*/g, ''));
  assert.deepStrictEqual(require('../src/renderer/whatsnew').WHATS_NEW, lines);
});
