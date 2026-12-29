// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Consent for imports, key files and links; limits on server questions, edits and updates. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils } = require('ssh2');
const { startSshd } = require('./sshd');
const { createStore } = require('../src/core/store');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session } = require('../src/core/session');
const { TransferQueue, speedMeter } = require('../src/core/transfers');
const { EditManager } = require('../src/core/edit');
const { isNetworkPath, networkHost } = require('../src/core/paths');
const importers = require('../src/core/importers');
const exchange = require('../src/core/exchange');
const updates = require('../src/core/updates');

const made = [];
const tmp = (base = os.tmpdir()) => { const d = fs.mkdtempSync(path.join(base, 'dermaga-safe-')); made.push(d); return d; };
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
const noStorage = () => createSecrets(path.join(tmp(), 'secrets.json'), { isEncryptionAvailable: () => false });

test('network paths: only on Windows; drives written the long way are local', () => {
  const network = ['\\\\host.example\\share\\key', '//host.example/share/key', '\\/host.example\\key', '\\\\?\\UNC\\host.example\\share\\key',
    '\\\\.\\UNC\\host.example\\share', '\\\\?\\GLOBALROOT\\Device\\x', '\\??\\UNC\\host.example\\share', '\\\\?\\C:', '\\\\.\\pipe\\x',
    '\\\\.\\C:\\..\\UNC\\host.example\\share\\key', '\\\\host.example'];
  const local = ['\\\\?\\C:\\keys\\id', '\\\\.\\d:\\id', '//?/C:/keys/id', '\\??\\C:\\id', 'C:\\keys\\id', 'keys\\id', '~\\.ssh\\id', '/home/demo/id', '\\keys', ''];
  for (const p of network) assert.strictEqual(isNetworkPath(p, 'win32'), true, p);
  for (const p of local) assert.strictEqual(isNetworkPath(p, 'win32'), false, p);
  for (const p of network) assert.strictEqual(isNetworkPath(p, 'linux'), false, p);
  for (const p of ['\\\\host.example\\share\\key', '//host.example/share', '\\\\?\\UNC\\host.example\\share']) assert.strictEqual(networkHost(p), 'host.example', p);
});

test('import: key files and legacy settings only with permission; network key files never', () => {
  const file = JSON.stringify({ format: 'dermaga-connections', version: 1, folders: [], servers: [
    { id: 'a', name: 'key', host: 'a.example', auth: 'key', keyPath: 'C:\\k\\id', legacyAlgorithms: true, startDir: '/srv' },
    { id: 'b', name: 'net', host: 'b.example', auth: 'key', keyPath: '\\\\evil.example\\share\\id', legacyAlgorithms: true },
    { id: 'c', name: 'word', host: 'c.example', auth: 'password', keyPath: '//evil.example/x' },
    { kind: 'wsl', id: 'd', distro: 'Ubuntu' },
  ] });
  const save = (allow) => {
    const store = createStore(tmp());
    const items = exchange.parseExchange(file).items.map((i) => importers.restrictImport(i, allow, 'win32'));
    store.importServers(items);
    return store.list().servers.map((s) => [s.name, s.auth, s.keyPath, !!s.legacyAlgorithms, s.startDir]);
  };
  const without = [['key', 'ask', '', false, '/srv'], ['net', 'ask', '', false, ''], ['word', 'password', '', false, ''], ['Ubuntu', undefined, undefined, false, '']];
  assert.deepStrictEqual(save(false), without);
  /* Anything but a plain yes is a no. */
  for (const answer of [undefined, null, 'true', 1, {}]) assert.deepStrictEqual(save(answer), without, String(answer));
  assert.deepStrictEqual(save(true), [['key', 'key', 'C:\\k\\id', true, '/srv'], ['net', 'ask', '', true, ''], ['word', 'password', '', false, ''], ['Ubuntu', undefined, undefined, false, '']]);
});

test('import: without permission no passphrase is stored for a key that was left out', async () => {
  const password = 'correct horse battery';
  const servers = [{ id: 'a', name: 'key', host: 'a.example', auth: 'key', keyPath: '/k', folderId: null }];
  const parsed = exchange.parseExchange(await exchange.buildExport({ folders: [], servers }, { a: { passphrase: 'invented phrase' } }, password));
  const dir = tmp();
  const secrets = createSecrets(path.join(dir, 'secrets.json'), { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: String });
  const items = parsed.items.map((i) => importers.restrictImport(i, false, 'linux'));
  assert.deepStrictEqual(await exchange.applyImport({ parsed, items, filePassword: password, store: createStore(dir), secrets }), { servers: 1, passwords: 0 });
});

test('settings: pre-releases are included until switched off; allowed key files are kept', () => {
  const dir = tmp();
  const store = createStore(dir);
  assert.deepStrictEqual([store.settings().updatePrereleases, store.settings().networkKeys], [true, []]);
  store.setSettings({ updatePrereleases: false, networkKeys: ['\\\\h\\k', 5, null] });
  store.setSettings({ updatePrereleases: 'yes', networkKeys: 'x' });
  const again = createStore(dir).settings();
  assert.deepStrictEqual([again.updatePrereleases, again.networkKeys], [false, ['\\\\h\\k']]);
});

test('update: without pre-releases only a release that plainly is none counts', async () => {
  const release = (version, prerelease) => ({ tag_name: `dermaga-v${version}`, draft: false, prerelease, assets: [] });
  const list = [release('0.6.0', false), release('0.7.0', true), release('0.8.0', undefined), release('0.9.0', 'false'), release('0.9.1', null), release('0.9.2', 0)];
  assert.strictEqual(updates.findRelease(list, '0.5.0', undefined, false).version, '0.6.0');
  assert.strictEqual(updates.findRelease(list, '0.5.0').version, '0.9.2');
  assert.strictEqual(updates.findRelease(list.slice(1), '0.5.0', undefined, false), null);
  const updater = updates.createUpdater({ version: '0.5.0', fetch: async () => ({ status: 200, headers: { get: () => null }, body: [Buffer.from(JSON.stringify(list))] }) });
  assert.strictEqual((await updater.check({ prereleases: false })).version, '0.6.0');
  assert.strictEqual((await updater.check()).version, '0.9.2');
});

test('transfer speed is the average of about the last three seconds', () => {
  let time = 1000;
  const speed = speedMeter(() => time);
  const at = (ms, done) => { time = 1000 + ms; return speed(done); };
  assert.strictEqual(at(1000, 1000), 1000);
  for (let s = 2; s <= 10; s++) at(s * 1000, s * 1000);
  /* A burst is spread over the window, not over the whole transfer. */
  assert.strictEqual(at(11000, 17000), 9000 / 3);
  assert.strictEqual(at(14000, 17000), 0);
});

test('key file on another computer: nothing touches it before the user agrees', async (t) => {
  const seen = [];
  const realStat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (p, ...rest) => { seen.push(String(p)); return realStat(p, ...rest); });
  t.mock.method(fs.promises, 'readFile', async (p) => { seen.push(String(p)); throw Object.assign(new Error('no'), { code: 'ENOENT' }); });
  const keyPath = '\\\\evil.example\\share\\id_demo';
  const approved = new Set();
  let answer = null;
  const asked = [];
  const make = (platform) => {
    const session = new Session({
      server: { id: 'k', name: 'demo', host: '127.0.0.1', port: 1, username: 'demo', auth: 'key', keyPath },
      prompt: async (kind, data) => { asked.push([kind, data]); return answer; },
      hostkeys: { get: () => null }, secrets: noStorage(), networkKeys: approved, platform,
    });
    session.statuses = [];
    session.on('status', (s, m) => session.statuses.push([s, m]));
    return session;
  };
  for (answer of [null, false, 'yes', { value: true }]) {
    const session = make('win32');
    await session.connect();
    assert.strictEqual(session.status, 'closed');
    assert.match(session.statuses.at(-1)[1], /was not opened/);
  }
  assert.deepStrictEqual(seen, []);
  assert.strictEqual(approved.size, 0);
  assert.deepStrictEqual([asked[0][0], asked[0][1].computer, asked[0][1].path], ['network-key', 'evil.example', keyPath]);
  answer = true;
  await make('win32').connect();
  assert.deepStrictEqual([[...approved], seen.filter((p) => p === keyPath).length], [[keyPath], 1]);
  /* Allowed for exactly this path: not asked again. */
  const before = asked.length;
  await make('win32').connect();
  assert.strictEqual(asked.length, before);
  /* Elsewhere it is an ordinary file name. */
  approved.clear();
  await make('linux').connect();
  assert.strictEqual(asked.length, before);
});

/* A server that only asks questions: `rounds` lists how many in each round. */
async function quizServer(t, rounds, wording = {}) {
  const answered = [];
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
      let round = 0;
      const next = () => {
        if (round >= rounds.length) return ctx.accept();
        const prompts = Array.from({ length: rounds[round++] }, () => ({ prompt: wording.prompt ?? 'Code: ', echo: false }));
        return ctx.prompt(prompts, wording.title ?? 'Quiz', wording.instructions ?? '', (a) => { answered.push(a); next(); });
      };
      return next();
    });
    client.on('ready', () => client.on('session', (accept) => accept().on('pty', (a) => a()).on('shell', (a) => a().write('hi'))));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { port: server.address().port, answered };
}

async function quiz(t, rounds, { wording, password } = {}) {
  const server = await quizServer(t, rounds, wording);
  const asked = [];
  const session = new Session({
    server: { id: 'q', name: 'quiz', host: '127.0.0.1', port: server.port, username: 'demo', auth: 'password', keyPath: '' },
    hostkeys: createHostKeys(path.join(tmp(), 'known_hosts.json')), secrets: noStorage(),
    prompt: async (kind, data) => {
      if (kind === 'hostkey') return true;
      if (kind === 'password') return { value: password || 'pw' };
      asked.push(data);
      return data.prompts.map(() => 'x');
    },
  });
  let message = '';
  session.on('status', (s, m) => { message = m; });
  t.after(() => session.close());
  await session.connect();
  return { session, asked, message, answered: server.answered };
}

test('server questions: at most ten at once and ten rounds', async (t) => {
  const ten = await quiz(t, [10]);
  assert.deepStrictEqual([ten.session.status, ten.asked[0].prompts.length], ['connected', 10], ten.message);
  const eleven = await quiz(t, [11]);
  assert.deepStrictEqual([eleven.session.status, eleven.asked.length, eleven.answered.length], ['error', 0, 0]);
  assert.match(eleven.message, /asked 11 questions at once \(at most 10/);
  const rounds = await quiz(t, Array(10).fill(1));
  assert.strictEqual(rounds.session.status, 'connected', rounds.message);
  const many = await quiz(t, Array(11).fill(1));
  assert.deepStrictEqual([many.session.status, many.asked.length], ['error', 10]);
  assert.match(many.message, /more than 10 times/);
});

test('server questions: text is cut short and cannot hide or reorder itself', async (t) => {
  const bad = 'a\x00\x07\x1b\r\x9b\u202a\u202e\u2066\u2069b\n\tc';
  const r = await quiz(t, [1], { wording: { title: bad + 'T'.repeat(500), instructions: bad + '😀'.repeat(3000), prompt: bad + 'Q'.repeat(500) } });
  const { title, instructions, prompts } = r.asked[0];
  for (const text of [title, instructions, prompts[0].prompt]) assert.ok(text.startsWith('ab\n\tc'), JSON.stringify(text.slice(0, 20)));
  assert.deepStrictEqual([title, instructions, prompts[0].prompt].map((s) => Array.from(s).length), [200, 2000, 300]);
  /* The saved or typed password is matched against what the server really sent. */
  const auto = await quiz(t, [1], { wording: { prompt: `${'x'.repeat(400)} password: ` }, password: 'typed-once' });
  assert.deepStrictEqual([auto.session.status, auto.asked.length, auto.answered], ['connected', 0, [['typed-once']]], auto.message);
});

test('links in folders and large edits against OpenSSH sshd', { timeout: 300000, skip: LINUX }, async (t) => {
  const server = await startSshd();
  const session = new Session({
    server: { id: 's', name: 'test', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '' },
    hostkeys: createHostKeys(path.join(tmp(), 'known_hosts.json')), secrets: noStorage(),
    prompt: async (kind) => (kind === 'hostkey' ? true : { value: server.password }),
  });
  session.on('data', (d) => session.ack(d.length));
  const managers = [];
  t.after(async () => {
    for (const m of managers) m.dispose();
    session.close();
    await server.destroy();
  });
  await session.connect();
  assert.strictEqual(session.status, 'connected');
  const sftp = await session.sftp();
  const remote = tmp(server.dir);
  server.own(remote);
  fs.chmodSync(remote, 0o755);

  /* Readable by the server user too, so that the download can follow it. */
  const outside = tmp(server.dir);
  fs.chmodSync(outside, 0o755);
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'outside the folder', { mode: 0o644 });

  /* A folder with six links to a file, one to a folder and one ordinary file. */
  function fill(dir, outside) {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plain.txt'), 'plain');
    for (let i = 0; i < 6; i++) fs.symlinkSync(outside, path.join(dir, 'sub', `link${i}`));
    fs.symlinkSync(path.dirname(outside), path.join(dir, 'dirlink'));
  }

  for (const direction of ['up', 'down']) {
    await t.test(`${direction}load: one question, before conflicts and folders; skip, follow or cancel`, async () => {
      const source = path.join(direction === 'up' ? tmp() : remote, 'tree');
      fill(source, secret);
      const target = direction === 'up' ? tmp(server.dir) : tmp();
      if (direction === 'up') { server.own(target); fs.chmodSync(target, 0o755); } else server.own(source);
      const queue = new TransferQueue(() => session.sftp());
      const calls = [];
      const run = (answer, conflict = async () => { throw new Error('unexpected'); }) => {
        const links = async (data) => { calls.push({ data, made: fs.readdirSync(target) }); return answer; };
        const args = [links].filter(() => answer !== undefined);
        return direction === 'up' ? queue.addUploads([source], target, conflict, ...args) : queue.addDownloads(remote, ['tree'], target, conflict, ...args);
      };
      const finished = () => until(() => !queue.busy(), 'transfers');
      const states = () => queue.list().filter((j) => j.name.startsWith('link')).map((j) => [j.state, j.error]);
      const got = (name) => path.join(target, 'tree', name);

      for (const answer of [null, 'yes', true]) {
        await run(answer);
        assert.deepStrictEqual([queue.list().length, fs.readdirSync(target)], [0, []], String(answer));
      }
      assert.strictEqual(calls.length, 3);
      assert.deepStrictEqual([calls[0].data.count, calls[0].data.examples.length, calls[0].made], [6, 5, []]);
      assert.ok(calls[0].data.examples.every((e) => /tree\/sub\/link\d$/.test(e.path) && e.target === secret), JSON.stringify(calls[0].data.examples));

      for (const answer of ['skip', undefined]) {
        await run(answer, async () => ({ action: 'overwrite', all: true }));
        await finished();
        assert.deepStrictEqual(states(), Array(6).fill(['skipped', 'Link to a file was not followed']), String(answer));
        assert.deepStrictEqual(fs.readdirSync(got('sub')), []);
        assert.strictEqual(fs.readFileSync(got('plain.txt'), 'utf8'), 'plain');
        assert.strictEqual(queue.list().find((j) => j.name === 'dirlink').error, 'Link to a folder was not followed');
        queue.jobs.clear();
        fs.rmSync(path.join(target, 'tree'), { recursive: true });
      }

      await run('follow');
      await finished();
      assert.strictEqual(fs.readFileSync(got('sub/link0'), 'utf8'), 'outside the folder');
      assert.ok(!fs.existsSync(got('dirlink')));
      queue.jobs.clear();

      /* Skipped links are not asked about as conflicts; the link question comes first. */
      const order = [];
      const links = async () => { order.push('links'); return 'skip'; };
      const conflict = async (name) => { order.push(name); return { action: 'skip' }; };
      if (direction === 'up') await queue.addUploads([source], target, conflict, links);
      else await queue.addDownloads(remote, ['tree'], target, conflict, links);
      await finished();
      assert.deepStrictEqual(order, ['links', 'plain.txt']);
      queue.jobs.clear();

      /* A link the user picked is followed without a question. */
      const before = calls.length;
      if (direction === 'up') await queue.addUploads([path.join(source, 'sub', 'link1')], target, null, async () => { throw new Error('asked'); });
      else await queue.addDownloads(`${remote}/tree/sub`, ['link1'], target, null, async () => { throw new Error('asked'); });
      await finished();
      assert.deepStrictEqual([queue.list()[0].state, calls.length], ['done', before]);
      assert.strictEqual(fs.readFileSync(path.join(target, 'link1'), 'utf8'), 'outside the folder');
    });
  }

  await t.test('edit: over the limit is refused before downloading; a grown copy is not read or sent', async (s) => {
    assert.strictEqual(new EditManager({}).maxBytes, 100 * 1024 * 1024);
    const asked = [];
    const m = new EditManager({
      root: path.join(tmp(), 'edit'), connect: async () => session.sftp(), ask: async (tab, kind) => { asked.push(kind); return true; },
      trash: async () => {}, stableMs: 100, pollMs: 200, largeBytes: 1024 * 1024, maxBytes: 3 * 1024 * 1024,
    });
    managers.push(m);
    const target = { serverId: 's', host: '127.0.0.1', port: server.port, username: server.user };
    const open = (file) => m.open({ tabId: 't', target, serverName: 'test', remotePath: file });
    const big = path.join(remote, 'big.log');
    fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024 + 1, 'a'));
    const middle = path.join(remote, 'middle.log');
    fs.writeFileSync(middle, Buffer.alloc(2 * 1024 * 1024, 'a'));
    server.own(remote);
    const opened = s.mock.method(sftp, 'open');
    await assert.rejects(open(big), /"big\.log" is 4 MB; files over 3 MB cannot be edited\. Use Download instead\./);
    assert.deepStrictEqual([opened.mock.callCount(), asked, fs.existsSync(m.root)], [0, [], false]);
    const { id } = await open(middle);
    assert.deepStrictEqual(asked, ['edit-open']);
    const read = s.mock.method(fs.promises, 'readFile');
    fs.writeFileSync(m.file(id), Buffer.alloc(3 * 1024 * 1024 + 1, 'b'));
    await until(() => m.list()[0].state === 'not-uploaded', 'refusal');
    assert.match(m.list()[0].note, /local copy is 4 MB; files over 3 MB are not uploaded/);
    assert.strictEqual(read.mock.calls.filter((c) => c.arguments[0] === m.file(id)).length, 0);
    assert.strictEqual(fs.statSync(middle).size, 2 * 1024 * 1024);
    /* It still counts as a change that would be lost. */
    assert.strictEqual((await m.unsaved()).length, 1);
    assert.strictEqual((await m.stop(id)).removed, false);
  });
});

test('CI: actions are pinned to commits; only the release job may attest', () => {
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  for (const name of fs.readdirSync(dir)) {
    for (const [, used] of fs.readFileSync(path.join(dir, name), 'utf8').matchAll(/uses:\s*(\S.*)$/gm)) {
      assert.match(used.trim(), /^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${used}`);
    }
  }
  const build = fs.readFileSync(path.join(dir, 'build.yml'), 'utf8');
  const [before, release] = build.split('\n  release:\n');
  for (const permission of ['id-token: write', 'attestations: write']) assert.ok(release.includes(permission) && !before.includes(permission), permission);
  assert.match(before, /npm audit --omit=dev --audit-level=high/);
  assert.match(release, /npm sbom --sbom-format cyclonedx[\s\S]*attest-build-provenance[\s\S]*sbom\.cdx\.json"\)\n\s+sha256sum/);
});
