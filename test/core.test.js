// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { startSshd } = require('./sshd');
const { createStore } = require('../src/core/store');
const { createSecrets } = require('../src/core/secrets');
const { createHostKeys } = require('../src/core/hostkeys');
const { Session, HIGH_WATER } = require('../src/core/session');
const { TransferQueue } = require('../src/core/transfers');
const files = require('../src/core/files');
const paths = require('../src/core/paths');
const exchange = require('../src/core/exchange');
const importers = require('../src/core/importers');
const { CWD_COMMAND, parseCwd } = require('../src/core/cwd');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-test-')); made.push(d); return d; };
/* These need Linux: an OpenSSH server, root, or Unix links. Elsewhere they are reported as skipped. */
const LINUX = process.platform === 'win32' && 'needs Linux';
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fakeCipher = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(Buffer.from(`enc:${s}`).map((b) => b ^ 0x5a)),
  decryptString: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString().slice(4),
});
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

test('safe local names and destination containment', () => {
  const { safeLocalName, insideDir } = paths;
  for (const bad of ['../../etc/passwd', '..', '.', 'a\\..\\b', 'CON', 'nul.txt', 'com1', 'LPT9.log', 'a:b*c?"<>|', 'end. . ', '\x01x', 'aux .h']) {
    const s = safeLocalName(bad);
    assert.ok(s && !/[\\/:*?"<>|\x00-\x1f]/.test(s) && s !== '.' && s !== '..' && !/[. ]$/.test(s), `${JSON.stringify(bad)} -> ${s}`);
    assert.ok(!/^(con|nul|com1|lpt9|aux)( *$|\.| +\.)/i.test(s), s);
    insideDir('/tmp/x', s);
  }
  assert.strictEqual(safeLocalName('laporan Q4 "final" ünï.txt'), 'laporan Q4 _final_ ünï.txt');
  assert.throws(() => insideDir('/tmp/x', '..', 'y'));
  assert.throws(() => paths.joinRemote('/a', '../b'));
  assert.strictEqual(paths.cdCommand("/a/it's $(x)"), "cd '/a/it'\\''s $(x)'\r");
  assert.throws(() => paths.cdCommand('/a/x\ny'));
  assert.throws(() => paths.cdCommand('/a/\x1b[201~'));
});

test('store: atomic files, folders, damaged file is kept and reported', () => {
  const dir = tmp();
  const notes = [];
  let store = createStore(dir, (n) => notes.push(n));
  const folder = store.saveFolder({ name: 'Prod' });
  const sub = store.saveFolder({ name: 'DB', parentId: folder.id });
  const server = store.saveServer({ host: 'h', username: 'u', folderId: sub.id, port: '2222' });
  assert.strictEqual(server.port, 2222);
  assert.throws(() => store.saveServer({ host: '' }), /Host/);
  assert.throws(() => store.saveServer({ host: '-oProxyCommand=x' }));
  assert.throws(() => store.saveServer({ host: 'h', port: 70000 }), /Port/);
  store.removeFolder(sub.id);
  assert.strictEqual(createStore(dir).getServer(server.id).folderId, folder.id);
  fs.writeFileSync(path.join(dir, 'servers.json'), '{"version":1,"servers":[');
  store = createStore(dir, (n) => notes.push(n));
  assert.strictEqual(store.list().servers.length, 0);
  assert.strictEqual(notes.length, 1);
  const backup = fs.readdirSync(dir).find((f) => f.startsWith('servers.json.broken-'));
  assert.strictEqual(fs.readFileSync(path.join(dir, backup), 'utf8'), '{"version":1,"servers":[');
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')));
});

test('secrets: encrypted on disk, nothing stored without encryption', () => {
  const file = path.join(tmp(), 'secrets.json');
  const secrets = createSecrets(file, fakeCipher());
  secrets.set('s1', 'password', 'TopSecret-123');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('TopSecret') && !text.includes(Buffer.from('TopSecret-123').toString('base64')));
  assert.strictEqual(secrets.get('s1', 'password'), 'TopSecret-123');
  assert.deepStrictEqual(secrets.has('s1'), { hasPassword: true, hasPassphrase: false });
  secrets.copy('s1', 's2');
  secrets.remove('s1');
  assert.strictEqual(secrets.get('s1', 'password'), null);
  assert.strictEqual(secrets.get('s2', 'password'), 'TopSecret-123');

  const off = path.join(tmp(), 'secrets.json');
  const none = createSecrets(off, fakeCipher(false));
  assert.strictEqual(none.set('s1', 'password', 'x'), false);
  assert.ok(!fs.existsSync(off));
  assert.strictEqual(none.get('s1', 'password'), null);
});

test('terminal folder: answers are checked strictly', () => {
  const answer = (path, before = '') => parseCwd(Buffer.from(`${before}\0DERMAGA\0C\0${path}\n\0`));
  assert.deepStrictEqual(answer('/srv/a b'), { supported: true, path: '/srv/a b' });
  assert.deepStrictEqual(answer("/x/it's \"q\" ü 日本", 'banner from a profile\n'), { supported: true, path: "/x/it's \"q\" ü 日本" });
  assert.deepStrictEqual(answer('/gone (deleted)'), { supported: true, path: '/gone' });
  for (const bad of ['relative', '', '/a\nb', '/a\n', '/a\x1b[0m', '/a\tb', '/a\x7f']) assert.deepStrictEqual(answer(bad), { supported: true, path: null }, JSON.stringify(bad));
  for (const junk of ['', '/home/x\n', 'sh: not found', '\0DERMAGA\0C\0/a', '\0DERMAGA\0C\0/a\n\0trailing', '\0DERMAGA\0C\0/a\0/b\n\0']) {
    assert.strictEqual(parseCwd(Buffer.from(junk)).supported, false, JSON.stringify(junk));
  }
  assert.match(parseCwd(Buffer.from('\0DERMAGA\0P\0')).reason, /\/proc/);
  assert.deepStrictEqual(parseCwd(Buffer.from('\0DERMAGA\0-\0')), { supported: true, path: null });
  assert.ok(CWD_COMMAND.startsWith("exec sh -c '"));
});

/* A store with nested folders, an empty folder and one server of each authentication type. */
function sample() {
  const dir = tmp();
  const store = createStore(dir);
  const secrets = createSecrets(path.join(dir, 'secrets.json'), fakeCipher());
  const prod = store.saveFolder({ name: 'Prod' });
  const db = store.saveFolder({ name: 'DB', parentId: prod.id });
  store.saveFolder({ name: 'Empty', parentId: prod.id });
  const a = store.saveServer({ name: 'A', host: 'a.example', username: 'u', folderId: db.id, startDir: '/srv', note: 'n ü', legacyAlgorithms: true });
  const b = store.saveServer({ name: 'B', host: 'b.example', port: 2222, username: 'u', auth: 'key', keyPath: 'C:\\k', folderId: prod.id });
  store.saveServer({ name: 'C', host: 'c.example', auth: 'ask' });
  secrets.set(a.id, 'password', 'Secret-Password-A');
  secrets.set(b.id, 'passphrase', 'Secret-Phrase-B');
  return { store, secrets, a, b };
}
function target(available = true) {
  const dir = tmp();
  return { dir, store: createStore(dir), secrets: createSecrets(path.join(dir, 'secrets.json'), fakeCipher(available)) };
}
const tree = (store) => {
  const { folders, servers } = store.list();
  const at = (id) => { const f = folders.find((x) => x.id === id); return f ? `${at(f.parentId)}/${f.name}` : ''; };
  return {
    folders: folders.map((f) => at(f.id)).sort(),
    servers: servers.map(({ id, folderId, ...s }) => ({ ...s, folder: at(folderId) })).sort((x, y) => x.name.localeCompare(y.name)),
  };
};
const FILE_PASSWORD = 'correct horse battery';

test('export without passwords: round trip, folders kept, nothing secret in the file', async () => {
  const from = sample();
  const text = await exchange.buildExport(from.store.list());
  for (const word of ['Secret-', '"secrets"', 'hasPassword', 'hasPassphrase', '"password":', '"passphrase":']) assert.ok(!text.includes(word), word);
  const file = JSON.parse(text);
  assert.ok(!('secrets' in file));
  assert.ok(file.servers.every((s) => !('password' in s) && !('passphrase' in s) && !('hasPassword' in s)));
  assert.strictEqual(file.format, 'dermaga-connections');
  const to = target();
  const parsed = exchange.parseExchange(text);
  assert.strictEqual(parsed.envelope, null);
  assert.deepStrictEqual(await exchange.applyImport({ parsed, items: parsed.items, filePassword: null, store: to.store, secrets: to.secrets }), { servers: 3, passwords: 0 });
  assert.deepStrictEqual(tree(to.store), tree(from.store));
  assert.ok(!fs.existsSync(path.join(to.dir, 'secrets.json')));
});

test('export with passwords: round trip; a wrong file password saves nothing', async () => {
  const from = sample();
  const text = await exchange.buildExport(from.store.list(), exchange.collectSecrets(from.store.list().servers, from.secrets), FILE_PASSWORD);
  for (const word of ['Secret-', FILE_PASSWORD, from.secrets.get(from.a.id, 'password')]) assert.ok(!text.includes(word), word);
  const { secrets: envelope } = JSON.parse(text);
  assert.deepStrictEqual([envelope.kdf, envelope.N, envelope.r, envelope.p, Buffer.from(envelope.salt, 'base64').length, Buffer.from(envelope.iv, 'base64').length], ['scrypt', 131072, 8, 1, 16, 12]);
  const to = target();
  const parsed = exchange.parseExchange(text);
  const apply = (filePassword) => exchange.applyImport({ parsed, items: parsed.items, filePassword, store: to.store, secrets: to.secrets });
  await assert.rejects(apply('wrong horse battery'), /Wrong file password, or the file has been changed/);
  assert.deepStrictEqual(to.store.list(), { folders: [], servers: [] });
  assert.ok(!fs.existsSync(path.join(to.dir, 'servers.json')));
  assert.deepStrictEqual(await apply(FILE_PASSWORD), { servers: 3, passwords: 2 });
  const byName = Object.fromEntries(to.store.list().servers.map((s) => [s.name, s.id]));
  assert.strictEqual(to.secrets.get(byName.A, 'password'), 'Secret-Password-A');
  assert.strictEqual(to.secrets.get(byName.B, 'passphrase'), 'Secret-Phrase-B');
  assert.deepStrictEqual(tree(to.store), tree(from.store));
  await assert.rejects(exchange.buildExport(from.store.list(), {}, 'short'), /at least 10/);
});

test('export: a changed file is refused', async () => {
  const from = sample();
  const text = await exchange.buildExport(from.store.list(), exchange.collectSecrets(from.store.list().servers, from.secrets), FILE_PASSWORD);
  const flip = (s) => { const b = Buffer.from(s, 'base64'); b[0] ^= 1; return b.toString('base64'); };
  const changes = [
    (f) => { f.secrets.data = flip(f.secrets.data); },
    (f) => { f.secrets.tag = flip(f.secrets.tag); },
    (f) => { f.secrets.iv = flip(f.secrets.iv); },
    (f) => { f.secrets.salt = flip(f.secrets.salt); },
    /* A redirected host must not receive the stored password. */
    (f) => { f.servers[0].host = 'evil.example'; },
  ];
  for (const change of changes) {
    const file = JSON.parse(text);
    change(file);
    const to = target();
    const parsed = exchange.parseExchange(JSON.stringify(file));
    await assert.rejects(exchange.applyImport({ parsed, items: parsed.items, filePassword: FILE_PASSWORD, store: to.store, secrets: to.secrets }), /changed/);
    assert.strictEqual(to.store.list().servers.length, 0);
  }
  /* Only the layout of the file changed. */
  assert.strictEqual((await exchange.decryptSecrets(exchange.parseExchange(JSON.stringify(JSON.parse(text))).envelope, FILE_PASSWORD)).size, 2);
});

test('export: scrypt settings out of range are refused before any derivation', async (t) => {
  const from = sample();
  const text = await exchange.buildExport(from.store.list(), {}, FILE_PASSWORD);
  const spy = t.mock.method(crypto, 'scrypt');
  for (const bad of [{ N: 2 ** 30 }, { N: 2 ** 21 }, { N: 1024 }, { N: 100000 }, { N: '131072' }, { r: 0 }, { r: 1000 }, { p: 0 }, { p: 100 }, { N: 2 ** 20, r: 16 }, { kdf: 'none' }, { salt: 'AA==' }, { tag: 'AAAA' }]) {
    const file = JSON.parse(text);
    Object.assign(file.secrets, bad);
    assert.throws(() => exchange.parseExchange(JSON.stringify(file)), /not accepted|not a valid/, JSON.stringify(bad));
  }
  await assert.rejects(exchange.decryptSecrets({ N: 2 ** 30, r: 8, p: 1 }, FILE_PASSWORD), /not accepted/);
  assert.strictEqual(spy.mock.callCount(), 0);
  /* The spy does see a derivation when the settings are accepted. */
  await exchange.decryptSecrets(exchange.parseExchange(text).envelope, FILE_PASSWORD);
  assert.strictEqual(spy.mock.callCount(), 1);
});

test('export: malformed and oversized files are refused', () => {
  const ok = { format: 'dermaga-connections', version: 1, folders: [], servers: [] };
  const bad = ['', 'x', '[]', 'null', '{}', JSON.stringify({ ...ok, format: 'other' }), JSON.stringify({ ...ok, version: 2 }),
    JSON.stringify({ ...ok, servers: {} }), JSON.stringify({ ...ok, servers: [null] }), JSON.stringify({ ...ok, folders: [{ id: 1 }] }),
    JSON.stringify({ ...ok, servers: Array(5001).fill({ host: 'h' }) }), JSON.stringify({ ...ok, secrets: 'x' }), JSON.stringify({ ...ok, secrets: null })];
  for (const text of bad) assert.throws(() => exchange.parseExchange(text), Error, text.slice(0, 80));
  assert.throws(() => exchange.parseExchange(`${JSON.stringify(ok)}${' '.repeat(exchange.MAX_BYTES)}`), /too large/);
  /* Fields are checked like the form; bad servers are left out and unknown fields dropped. */
  const parsed = exchange.parseExchange(JSON.stringify({ ...ok,
    folders: [{ id: 'x', name: 'Loop', parentId: 'x' }],
    servers: [{ host: '-oProxy' }, { host: 'a b' }, { host: 'h', port: 70000 }, { host: 'h', auth: 'agent' }, { host: 'h', note: 5 },
      { host: ' good ', folderId: 'x', password: 'plain', extra: 1 }] }));
  assert.strictEqual(parsed.skipped, 5);
  assert.deepStrictEqual([parsed.items[0].host, parsed.items[0].folderPath, 'password' in parsed.items[0], 'extra' in parsed.items[0]], ['good', ['Loop'], false, false]);
});

test('import: duplicates never overwrite; without secure storage nothing secret is stored', async () => {
  const from = sample();
  const text = await exchange.buildExport(from.store.list(), exchange.collectSecrets(from.store.list().servers, from.secrets), FILE_PASSWORD);
  const parsed = exchange.parseExchange(text);
  const before = from.store.list();
  const marked = importers.markDuplicates(parsed.items, before.servers);
  assert.ok(marked.every((i) => i.duplicate));
  /* Even when a duplicate is ticked, it is added beside the original. */
  await exchange.applyImport({ parsed, items: marked.slice(0, 1), filePassword: FILE_PASSWORD, store: from.store, secrets: from.secrets });
  const after = from.store.list();
  assert.strictEqual(after.servers.length, before.servers.length + 1);
  assert.deepStrictEqual(after.servers.slice(0, 3), before.servers);
  assert.strictEqual(after.folders.length, before.folders.length);
  assert.strictEqual(from.secrets.get(from.a.id, 'password'), 'Secret-Password-A');

  const off = target(false);
  assert.throws(() => exchange.collectSecrets(before.servers, off.secrets), /Secure storage is not available/);
  assert.deepStrictEqual(await exchange.applyImport({ parsed, items: parsed.items, filePassword: FILE_PASSWORD, store: off.store, secrets: off.secrets }), { servers: 3, passwords: 0 });
  assert.ok(!fs.existsSync(path.join(off.dir, 'secrets.json')));
});

test('PuTTY import parser', () => {
  const key = 'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions';
  const session = (name, values) => `${key}\\${name}\r\n${Object.entries(values).map(([k, [t, v]]) => `    ${k}    ${t}    ${v}\r\n`).join('')}\r\n`;
  const sz = (v) => ['REG_SZ', v];
  const out = session('Default%20Settings', { HostName: sz(''), Protocol: sz('ssh') })
    + session('Web%20Server%201', { HostName: sz('admin@192.0.2.5'), PortNumber: ['REG_DWORD', '0x8ae'], Protocol: sz('ssh') })
    + session('keyed', { HostName: sz('k.example'), PortNumber: ['REG_DWORD', '0x16'], UserName: sz('deploy'), PublicKeyFile: sz('C:\\keys\\my key.ppk') })
    + session('serial', { HostName: sz('x'), Protocol: sz('serial') });
  const r = importers.parseRegQuery(out);
  assert.deepStrictEqual(r.items.map((i) => [i.name, i.host, i.port, i.username, i.auth]), [
    ['Web Server 1', '192.0.2.5', 2222, 'admin', 'password'], ['keyed', 'k.example', 22, 'deploy', 'key']]);
  assert.strictEqual(r.items[1].keyPath, 'C:\\keys\\my key.ppk');
  assert.strictEqual(r.skipped, 2);
  for (const junk of ['', 'ERROR: not found', '\0\0\u0001', `${key}\\a\r\n    HostName    REG_SZ`, `${key}\\%E9%zz\r\n    HostName    REG_SZ    h`]) {
    assert.doesNotThrow(() => importers.parseRegQuery(junk));
  }
});

/* Invented data in the shape of a real MTPuTTY export. */
const node = (o) => `<Node Type="1">\n${Object.entries({
  SavedSession: 'Default Settings', DisplayName: ' Example A', UID: '{00000000-0000-0000-0000-000000000001}', ServerName: ' host.example',
  PuttyConType: '4', Port: '0', UserName: 'demo', Password: 'ZmFrZQ==', PasswordDelay: '0', CLParams: 'host.example -ssh -l demo -pw *****', ScriptDelay: '0', ...o,
}).map(([k, v]) => `    <${k}>${v}</${k}>`).join('\n')}\n  </Node>`;
const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<Servers><Putty>\n  ${body}\n</Putty></Servers>`;

test('MTPuTTY import: real export shape', () => {
  const sessions = new Map([['Default Settings', { host: 'from-default', port: 2200, username: 'x', keyPath: 'k' }], ['Saved One', { host: 'linked.example', port: 2022, username: 'linked', keyPath: '' }]]);
  const r = importers.parseMtputty(xml([
    node({}),
    node({ DisplayName: 'Same host other port', Port: ' 2222 ' }),
    node({ DisplayName: 'Default is not a reference', ServerName: '  ' }),
    node({ DisplayName: 'Linked', ServerName: '', SavedSession: 'Saved One', UserName: '' }),
    node({ DisplayName: 'Telnet', PuttyConType: '1', CLParams: 'old.example -telnet' }),
    node({ DisplayName: 'Other type but ssh switch', PuttyConType: '0', CLParams: 'h -ssh -l demo', ServerName: 'h &amp; co'.replace(' &amp; co', '2') }),
    node({ DisplayName: ' user in host ', ServerName: ' ops@gw.example ', UserName: '' }),
  ].join('\n')), sessions);
  assert.deepStrictEqual(r.items.map((i) => [i.name, i.host, i.port, i.username]), [
    ['Example A', 'host.example', 22, 'demo'],
    ['Same host other port', 'host.example', 2222, 'demo'],
    ['Linked', 'linked.example', 2022, 'linked'],
    ['Other type but ssh switch', 'h2', 22, 'demo'],
    ['user in host', 'gw.example', 22, 'ops'],
  ]);
  assert.strictEqual(r.skipped, 2);
  const serialized = JSON.stringify(r.items);
  for (const secret of ['ZmFrZQ', 'fake', '-pw', '-ssh', 'CLParams', 'Password']) assert.ok(!serialized.includes(secret), secret);
  const marked = importers.markDuplicates(r.items, [{ host: 'HOST.example', port: 22, username: 'demo' }]);
  assert.deepStrictEqual(marked.map((i) => i.duplicate), [true, false, false, false, false]);
});

test('MTPuTTY import: folders, encodings and damaged input', () => {
  const nested = xml(`<Node Type="0"><DisplayName> Prod </DisplayName><Node Type="0"><DisplayName>DB</DisplayName>${node({})}</Node></Node>`);
  assert.deepStrictEqual(importers.parseMtputty(nested).items[0].folderPath, ['Prod', 'DB']);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(nested, 'utf16le')]);
  assert.strictEqual(importers.parseMtputty(importers.decodeText(utf16)).items.length, 1);
  for (const junk of ['', '<', '<<<>>>', 'not xml', nested.slice(0, nested.length / 2), '<Node>'.repeat(50000), '</a></b>', '<a x="&#999999999;">', Buffer.from(crypto.randomBytes(4096)).toString('latin1')]) {
    assert.doesNotThrow(() => importers.parseMtputty(junk));
  }
  assert.strictEqual(importers.parseMtputty('<html/>').nodes, 0);
});

test('against OpenSSH sshd', { timeout: 600000, skip: LINUX }, async (t) => {
  const server = await startSshd();
  const appDir = tmp();
  const work = tmp();
  const notes = [];
  const secrets = createSecrets(path.join(appDir, 'secrets.json'), fakeCipher(), (n) => notes.push(n));
  const hostkeys = createHostKeys(path.join(appDir, 'known_hosts.json'));
  const open = [];
  t.after(async () => {
    for (const s of open) s.close();
    await server.destroy();
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  });

  let serial = 0;
  function make(extra, answers = {}) {
    const asked = [];
    const spec = { id: `srv${++serial}`, name: 'test', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', keyPath: '', legacyAlgorithms: false, ...extra };
    const session = new Session({
      server: spec, hostkeys, secrets,
      prompt: async (kind, data) => {
        asked.push({ kind, data });
        const a = answers[kind];
        const value = Array.isArray(a) ? a.shift() : a;
        return value === undefined ? null : value;
      },
    });
    const out = { session, asked, text: '', bytes: 0, statuses: [], autoAck: true };
    session.on('data', (d) => { out.text += d.toString('utf8'); out.bytes += d.length; if (out.autoAck) session.ack(d.length); });
    session.on('status', (s, m) => out.statuses.push([s, m]));
    open.push(session);
    out.run = async (command, marker) => {
      const from = out.text.length;
      session.write(`${command}\r`);
      await until(() => out.text.slice(from).includes(marker), `${marker} after ${command}`);
      return out.text.slice(from);
    };
    return out;
  }
  const yes = { value: server.password };

  await t.test('new host key: cancel refuses, trust connects', async () => {
    const no = make({}, { password: yes, hostkey: false });
    await no.session.connect();
    assert.strictEqual(no.session.status, 'closed');
    assert.strictEqual(hostkeys.get('127.0.0.1', server.port), null);
    const c = make({}, { password: { value: server.password, remember: true }, hostkey: true });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    assert.match(c.asked.find((a) => a.kind === 'hostkey').data.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    const expected = execFileSync('ssh-keygen', ['-lf', path.join(server.dir, 'host_ed25519.pub')]).toString().split(' ')[1];
    assert.strictEqual(hostkeys.get('127.0.0.1', server.port).fingerprint, expected);
    assert.strictEqual(secrets.get(c.session.server.id, 'password'), server.password);
    assert.ok(!fs.readFileSync(path.join(appDir, 'secrets.json'), 'utf8').includes(server.password));
    c.session.close();
    /* The saved password is used without a question. */
    const again = make({ id: c.session.server.id });
    await again.session.connect();
    assert.strictEqual(again.session.status, 'connected', JSON.stringify(again.statuses));
    assert.strictEqual(again.asked.length, 0);
    again.session.close();
  });

  await t.test('wrong password, then right; saved wrong password is tried once', async () => {
    const c = make({}, { password: [{ value: 'nope' }, yes] });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    assert.deepStrictEqual(c.asked.map((a) => [a.kind, !!a.data.failed]), [['password', false], ['password', true]]);
    c.session.close();
    secrets.set('stale', 'password', 'old-password');
    const before = (server.log().match(/Failed password/g) || []).length;
    const s = make({ id: 'stale' });
    await s.session.connect();
    assert.strictEqual(s.session.status, 'closed');
    await sleep(200);
    assert.strictEqual((server.log().match(/Failed password/g) || []).length - before, 1);
    assert.ok(!JSON.stringify([s.statuses, s.asked]).includes('old-password'));
  });

  await t.test('private keys: plain, encrypted with wrong then right passphrase, PPK v3 hint', async () => {
    const c = make({ auth: 'key', keyPath: server.key });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    c.session.close();
    const locked = make({ auth: 'key', keyPath: server.lockedKey }, { passphrase: [{ value: 'wrong' }, { value: server.passphrase }] });
    await locked.session.connect();
    assert.strictEqual(locked.session.status, 'connected', JSON.stringify(locked.statuses));
    assert.deepStrictEqual(locked.asked.map((a) => !!a.data.failed), [false, true]);
    locked.session.close();
    const ppk = path.join(work, 'x.ppk');
    fs.writeFileSync(ppk, 'PuTTY-User-Key-File-3: ssh-ed25519\r\nEncryption: none\r\n');
    const p = make({ auth: 'key', keyPath: ppk });
    await p.session.connect();
    assert.strictEqual(p.session.status, 'error');
    assert.match(p.statuses.at(-1)[1], /PuTTYgen.*Export OpenSSH key/);
  });

  await t.test('legacy algorithms option still connects', async () => {
    const c = make({ legacyAlgorithms: true }, { password: yes });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    c.session.close();
  });

  await t.test('shell: colour, UTF-8, resize, vim, screen', async () => {
    const c = make({}, { password: yes });
    c.session.resize(100, 30);
    await c.session.connect();
    assert.match(await c.run('stty size; echo DONE$((1+1))', 'DONE2'), /30 100/);
    c.session.resize(132, 43);
    assert.match(await c.run('stty size; echo DONE$((1+2))', 'DONE3'), /43 132/);
    assert.ok((await c.run("printf '\\033[31mred\\033[0m %s\\n' \"$TERM\"", 'xterm-256color\r\n')).includes('\x1b[31mred\x1b[0m'));
    assert.match(await c.run("echo 'héllo wörld 日本語 €' | tee u.txt; echo U$((2+2))", 'U4'), /héllo wörld 日本語 €/);
    c.session.write('vim -u NONE -i NONE vimfile.txt\r');
    await sleep(800);
    c.session.write('itext from vim\x1b');
    await sleep(500);
    c.session.write(':wq\r');
    await sleep(500);
    assert.match(await c.run('cat vimfile.txt; echo V$((3+2))', 'V5'), /text from vim/);
    c.session.write('screen\r');
    await sleep(1000);
    c.session.write('\r');
    await sleep(300);
    assert.match(await c.run('echo inscreen-$STY; echo S$((3+3))', 'S6'), /inscreen-\d+\./);
    c.session.write('exit\r');
    await until(() => c.text.includes('screen is terminating'), 'screen to end');
    c.session.write('exit\r');
    await until(() => c.session.status === 'closed', 'exit');
    assert.match(c.statuses.at(-1)[1], /Session ended \(exit 0\)/);
  });

  await t.test('large output is paused, resumes on ack, Ctrl+C works', async () => {
    const c = make({}, { password: yes });
    await c.session.connect();
    await c.run('echo R$((3+4))', 'R7');
    c.autoAck = false;
    c.session.write('yes abcdefghijklmnop\r');
    await until(() => c.session.paused, 'pause');
    const held = c.bytes;
    await sleep(700);
    assert.ok(c.bytes - held < 3 * HIGH_WATER, `received ${c.bytes - held} bytes while paused`);
    const unacked = c.session.unacked;
    c.session.autoAckStart = true;
    c.autoAck = true;
    c.session.ack(unacked);
    const at = c.bytes;
    await until(() => c.bytes > at + 2 * HIGH_WATER, 'output to resume');
    c.text = '';
    c.session.write('\x03');
    await c.run('echo STOP$((4+4))', 'STOP8');
    c.text = '';
    c.session.close();
  });

  await t.test('lost connection is reported and reconnect works', async () => {
    const c = make({}, { password: [yes, yes] });
    await c.session.connect();
    c.session.write('kill -9 $PPID\r');
    await until(() => c.session.status === 'closed', 'disconnect');
    assert.match(c.statuses.at(-1)[1], /lost|reset|ended/i);
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected');
    c.session.close();
  });

  const names = ["plain", "with space", "it's \"quoted\" $(x)", 'ünïcode 日本', 'back\\slash * ?'];
  const cwdRoot = path.join(server.home, 'cwd');
  for (const name of names) fs.mkdirSync(path.join(cwdRoot, name), { recursive: true });
  server.own(cwdRoot);
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  /* The shell needs a moment to act on what was typed, so ask until the answer matches. */
  async function folder(c, expected) {
    const end = Date.now() + 10000;
    for (;;) {
      const r = await c.session.terminalCwd();
      if (r.path === expected) return;
      if (Date.now() > end) assert.deepStrictEqual(r, { supported: true, path: expected });
      await sleep(100);
    }
  }
  const stays = async (c, expected) => {
    await sleep(700);
    assert.deepStrictEqual(await c.session.terminalCwd(), { supported: true, path: expected });
  };

  for (const shell of ['/bin/bash', '/bin/sh']) {
    await t.test(`terminal folder follows cd, login shell ${shell}`, async () => {
      execFileSync('usermod', ['-s', shell, server.user]);
      try {
        const c = make({}, { password: yes });
        await c.session.connect();
        await folder(c, server.home);
        for (const name of names) {
          c.session.write(`cd ${q(path.join(cwdRoot, name))}\r`);
          await folder(c, path.join(cwdRoot, name));
        }
        const start = Date.now();
        await c.session.terminalCwd();
        t.diagnostic(`folder query with ${shell}: ${Date.now() - start} ms`);
        c.session.close();
        assert.deepStrictEqual(await c.session.terminalCwd(), { supported: true, path: null });
      } finally {
        execFileSync('usermod', ['-s', '/bin/bash', server.user]);
      }
    });
  }

  await t.test('terminal folder: nested shells, running programs, removed folder', async () => {
    const c = make({}, { password: yes });
    await c.session.connect();
    const a = path.join(cwdRoot, 'plain');
    const b = path.join(cwdRoot, 'with space');
    c.session.write(`cd ${q(a)}\r`);
    await folder(c, a);
    c.session.write('bash\r');
    c.session.write(`cd ${q(b)}\r`);
    await folder(c, b);
    c.session.write('sleep 30\r');
    await stays(c, b);
    c.session.write('\x03');
    c.session.write('dash\r');
    c.session.write('cd /usr/share\r');
    await folder(c, '/usr/share');
    c.session.write('exit\r');
    await folder(c, b);
    c.session.write('exit\r');
    await folder(c, a);
    c.session.write('mkdir gone && cd gone && rmdir ../gone\r');
    await folder(c, path.join(a, 'gone'));
    c.session.close();
  });

  await t.test('terminal folder: inside screen nothing changes', async () => {
    const c = make({}, { password: yes });
    await c.session.connect();
    const a = path.join(cwdRoot, 'plain');
    c.session.write(`cd ${q(a)}\r`);
    await folder(c, a);
    c.session.write('screen\r');
    await sleep(1000);
    c.session.write('\r');
    await sleep(300);
    c.session.write('cd /usr/share\r');
    await stays(c, a);
    assert.match(await c.run('echo at-$PWD-$((5+5))', '-10'), /at-\/usr\/share-10/);
    c.session.write('exit\r');
    await until(() => c.text.includes('screen is terminating'), 'screen to end');
    c.session.close();
  });

  await t.test('terminal folder queries leave the terminal alone and do not pile up', async () => {
    const c = make({}, { password: yes });
    await c.session.connect();
    await c.run('echo READY$((1+1))', 'READY2');
    c.session.write('cat\r');
    await sleep(500);
    const before = c.text;
    let execs = 0;
    const exec = c.session.client.exec.bind(c.session.client);
    c.session.client.exec = (...args) => { execs++; return exec(...args); };
    const answers = await Promise.all(Array.from({ length: 6 }, () => c.session.terminalCwd()));
    assert.strictEqual(execs, 2, 'one query and one follow-up');
    assert.deepStrictEqual(answers, Array(6).fill({ supported: true, path: server.home }));
    await sleep(300);
    assert.strictEqual(c.text, before);
    await c.run('typed-into-cat', 'typed-into-cat\r\ntyped-into-cat');
    c.session.write('\x04');
    assert.match(await c.run('echo OK$((2+2))', 'OK4'), /OK4/);
    assert.strictEqual(c.session.status, 'connected');
    c.session.close();
  });

  await t.test('terminal folder: a server without exec support is asked once and keeps its terminal', async () => {
    const { Server } = require('ssh2');
    const hostKey = fs.readFileSync(path.join(server.dir, 'host_ed25519'));
    for (const [mode, reason] of [['refuse', /refused/], ['garbage', /did not answer/], ['silent', null]]) {
      let execs = 0;
      let echoed = '';
      const clients = [];
      const fake = new Server({ hostKeys: [hostKey] }, (client) => {
        clients.push(client);
        client.on('error', () => {});
        client.on('authentication', (ctx) => ctx.accept());
        client.on('ready', () => client.on('session', (accept) => {
          const session = accept();
          session.on('pty', (ok) => ok?.());
          session.on('shell', (ok) => ok().on('data', (d) => { echoed += d; }));
          session.on('exec', (ok, no) => {
            execs++;
            if (mode === 'refuse') return no?.();
            const stream = ok();
            if (mode === 'garbage') { stream.write('This account is restricted.\n'); stream.exit(1); stream.end(); }
            return undefined;
          });
        }));
      });
      await new Promise((r) => fake.listen(0, '127.0.0.1', r));
      const c = make({ port: fake.address().port }, { password: yes, hostkey: true });
      await c.session.connect();
      assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
      const start = Date.now();
      const first = await c.session.terminalCwd();
      if (reason) {
        assert.strictEqual(first.supported, false);
        assert.match(first.reason, reason);
        assert.deepStrictEqual(await c.session.terminalCwd(), first);
        assert.strictEqual(execs, 1);
      } else {
        /* No answer is not a verdict on the server: give up after 3 seconds. */
        assert.deepStrictEqual(first, { supported: true, path: null });
        assert.ok(Date.now() - start >= 2900 && Date.now() - start < 6000);
      }
      c.session.write('still-works');
      await until(() => echoed === 'still-works', 'input on the fake server');
      assert.strictEqual(c.session.status, 'connected');
      c.session.close();
      for (const client of clients) client.end();
      fake.close();
      hostkeys.remove('127.0.0.1', fake.address()?.port ?? c.session.server.port);
    }
  });

  const main = make({}, { password: yes });
  await main.session.connect();
  const sftp = await main.session.sftp();
  const remote = path.join(server.home, 'area');
  fs.mkdirSync(remote);
  server.own(remote);
  const queue = new TransferQueue(() => main.session.sftp());
  const finished = () => until(() => !queue.busy(), 'transfers', 120000);
  const overwrite = async () => ({ action: 'overwrite', all: true });
  const never = async () => { throw new Error('unexpected conflict'); };
  const states = () => queue.list().map((j) => `${j.name}:${j.state}:${j.error}`).join(' | ');
  const reset = async () => { await finished(); queue.jobs.clear(); };

  const local = path.join(work, 'up');
  const tree = path.join(local, 'folder with space');
  fs.mkdirSync(path.join(tree, "it's \"deep\"", 'ünïcode 日本'), { recursive: true });
  fs.mkdirSync(path.join(tree, 'empty'));
  fs.writeFileSync(path.join(tree, 'a b.txt'), 'alpha');
  fs.writeFileSync(path.join(tree, "it's \"deep\"", 'zero'), '');
  fs.writeFileSync(path.join(tree, "it's \"deep\"", 'ünïcode 日本', 'ñ $(x) `y`.bin'), crypto.randomBytes(100001));
  const big = path.join(local, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(50 * 1024 * 1024));
  const listFiles = (root) => fs.readdirSync(root, { recursive: true }).map(String).sort();
  const sameTree = (a, b) => {
    assert.deepStrictEqual(listFiles(b), listFiles(a));
    for (const f of listFiles(a)) if (fs.statSync(path.join(a, f)).isFile()) assert.strictEqual(sha(path.join(b, f)), sha(path.join(a, f)), f);
  };

  await t.test('upload and download 50 MB and a nested folder, checksums equal', async () => {
    let start = Date.now();
    await queue.addUploads([big, tree], remote, never);
    await finished();
    assert.ok(queue.list().every((j) => j.state === 'done'), states());
    t.diagnostic(`upload 50 MB + folder: ${Date.now() - start} ms`);
    assert.strictEqual(sha(path.join(remote, 'big.bin')), sha(big));
    sameTree(tree, path.join(remote, 'folder with space'));
    await reset();
    const down = path.join(work, 'down');
    fs.mkdirSync(down);
    start = Date.now();
    await queue.addDownloads(remote, ['big.bin', 'folder with space'], down, never);
    await finished();
    t.diagnostic(`download 50 MB + folder: ${Date.now() - start} ms`);
    assert.strictEqual(sha(path.join(down, 'big.bin')), sha(big));
    const expected = path.join(down, 'folder with space');
    /* The quote character is not allowed in Windows names. */
    assert.ok(fs.existsSync(path.join(expected, "it's _deep_", 'ünïcode 日本', 'ñ $(x) `y`.bin')));
    assert.strictEqual(sha(path.join(expected, "it's _deep_", 'ünïcode 日本', 'ñ $(x) `y`.bin')), sha(path.join(tree, "it's \"deep\"", 'ünïcode 日本', 'ñ $(x) `y`.bin')));
    assert.ok(!listFiles(down).some((f) => f.includes('.part')) && !listFiles(remote).some((f) => f.includes('.part')));
    await reset();
  });

  await t.test('conflicts: skip and overwrite; permissions and owner survive overwrite', async () => {
    const target = path.join(remote, 'keep.txt');
    fs.writeFileSync(target, 'old content');
    server.own(target);
    fs.chmodSync(target, 0o640);
    const inode = fs.statSync(target).ino;
    const source = path.join(local, 'keep.txt');
    fs.writeFileSync(source, 'new');
    await queue.addUploads([source], remote, async () => ({ action: 'skip' }));
    await finished();
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'old content');
    assert.strictEqual(queue.list()[0].state, 'skipped');
    await queue.addUploads([source], remote, async () => null);
    assert.strictEqual(queue.list().length, 1);
    await reset();
    await queue.addUploads([source], remote, overwrite);
    await finished();
    const st = fs.statSync(target);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepStrictEqual([st.mode & 0o7777, st.uid, st.ino], [0o640, server.uid, inode]);
    await reset();
  });

  await t.test('cancel leaves no .part and does not damage existing files', async () => {
    const huge = path.join(local, 'huge.bin');
    fs.writeFileSync(huge, '');
    fs.truncateSync(huge, 600 * 1024 * 1024);
    const cancelWhenMoving = async () => {
      await until(() => [...queue.jobs.values()].some((j) => j.state === 'active' && j.done > 0), 'progress');
      const job = [...queue.jobs.values()].find((j) => j.state === 'active');
      queue.cancel(job.id);
      await finished();
      return job;
    };
    await queue.addUploads([huge], remote, never);
    let job = await cancelWhenMoving();
    assert.strictEqual(job.state, 'cancelled', states());
    assert.ok(!fs.readdirSync(remote).some((f) => f.startsWith('huge')), fs.readdirSync(remote).join());
    await reset();

    /* A file the user already has under the temporary name is left alone. */
    fs.writeFileSync(path.join(remote, 'huge.bin.part'), 'mine');
    await queue.addUploads([huge], remote, never);
    job = await cancelWhenMoving();
    assert.strictEqual(fs.readFileSync(path.join(remote, 'huge.bin.part'), 'utf8'), 'mine');
    await reset();

    const down = path.join(work, 'cancel');
    fs.mkdirSync(down);
    fs.copyFileSync(huge, path.join(remote, 'huge.bin'));
    fs.writeFileSync(path.join(down, 'huge.bin'), 'existing local');
    await queue.addDownloads(remote, ['huge.bin'], down, overwrite);
    job = await cancelWhenMoving();
    assert.strictEqual(job.state, 'cancelled', states());
    assert.deepStrictEqual(fs.readdirSync(down), ['huge.bin']);
    assert.strictEqual(fs.readFileSync(path.join(down, 'huge.bin'), 'utf8'), 'existing local');
    await reset();

    fs.writeFileSync(path.join(remote, 'huge.bin'), 'existing remote');
    server.own(path.join(remote, 'huge.bin'));
    await queue.addUploads([huge], remote, overwrite);
    job = await cancelWhenMoving();
    assert.strictEqual(job.state, 'incomplete', states());
    assert.match(job.error, /Incomplete/);
    assert.ok(fs.existsSync(path.join(remote, 'huge.bin')));
    queue.retry(job.id);
    await finished();
    assert.strictEqual(job.state, 'done', states());
    assert.strictEqual(fs.statSync(path.join(remote, 'huge.bin')).size, fs.statSync(huge).size);
    fs.rmSync(path.join(remote, 'huge.bin'));
    fs.rmSync(path.join(down, 'huge.bin'));
    await reset();
  });

  await t.test('permission denied is explained and can be retried', async () => {
    const locked = path.join(remote, 'locked');
    fs.mkdirSync(locked, { mode: 0o555 });
    server.own(locked);
    const source = path.join(local, 'keep.txt');
    await queue.addUploads([source], locked, never);
    await finished();
    const [job] = queue.list();
    assert.deepStrictEqual([job.state, job.error], ['failed', 'Permission denied']);
    fs.chmodSync(locked, 0o755);
    queue.retry(job.id);
    await finished();
    assert.strictEqual(queue.list()[0].state, 'done', states());
    await reset();
  });

  await t.test('hostile names and symlinks in a recursive download', async () => {
    const hostile = path.join(remote, 'hostile');
    fs.mkdirSync(hostile);
    for (const name of ['..\\..\\escape.txt', 'CON', 'a:b', 'A_B', 'a?b', 'trail.']) fs.writeFileSync(path.join(hostile, name), name);
    fs.symlinkSync('/etc', path.join(hostile, 'dirlink'));
    fs.symlinkSync('CON', path.join(hostile, 'filelink'));
    fs.symlinkSync('/nowhere', path.join(hostile, 'broken'));
    server.own(hostile);
    const down = path.join(work, 'hostile-out', 'inner');
    fs.mkdirSync(down, { recursive: true });
    /* Links to files inside a folder are followed only when allowed. */
    await queue.addDownloads(remote, ['hostile'], down, never, async () => 'follow');
    await finished();
    assert.deepStrictEqual(fs.readdirSync(path.join(work, 'hostile-out')), ['inner']);
    const got = fs.readdirSync(path.join(down, 'hostile'));
    assert.strictEqual(got.length, 7, got.join());
    assert.strictEqual(new Set(got.map((g) => g.toLowerCase())).size, 7);
    assert.ok(got.includes('_CON') && got.every((g) => !/[\\/:?]/.test(g)), got.join());
    const byName = Object.fromEntries(queue.list().map((j) => [j.name, j.state]));
    assert.deepStrictEqual([byName.dirlink, byName.broken], ['skipped', 'skipped']);
    await reset();
  });

  await t.test('connection lost during transfers: jobs fail, retry works after reconnect', async () => {
    const c = make({}, { password: [yes, yes] });
    await c.session.connect();
    const q = new TransferQueue(() => c.session.sftp());
    const source = path.join(local, 'drop.bin');
    fs.writeFileSync(source, '');
    fs.truncateSync(source, 600 * 1024 * 1024);
    const folder = path.join(remote, 'lost');
    fs.mkdirSync(folder);
    server.own(folder);
    const down = path.join(work, 'lost');
    fs.mkdirSync(down);
    fs.copyFileSync(source, path.join(remote, 'drop.bin'));
    await q.addUploads([source], folder, never);
    await q.addDownloads(remote, ['drop.bin'], down, never);
    await until(() => [...q.jobs.values()].every((j) => j.done > 0), 'both moving');
    c.session.client._sock.destroy();
    await until(() => !q.busy(), 'jobs to stop', 30000);
    assert.deepStrictEqual(q.list().map((j) => j.state), ['failed', 'failed']);
    assert.deepStrictEqual(fs.readdirSync(down), []);
    await until(() => c.session.status === 'closed', 'closed');
    await c.session.connect();
    for (const j of q.list()) q.retry(j.id);
    await until(() => !q.busy(), 'retry', 120000);
    assert.deepStrictEqual(q.list().map((j) => j.state), ['done', 'done'], JSON.stringify(q.list()));
    assert.deepStrictEqual(fs.readdirSync(folder), ['drop.bin']);
    assert.deepStrictEqual(fs.readdirSync(down), ['drop.bin']);
    fs.rmSync(path.join(remote, 'drop.bin'));
    fs.rmSync(folder, { recursive: true });
    c.session.close();
  });

  await t.test('file operations; deleting a folder keeps symlink targets', async () => {
    const outside = path.join(remote, 'outside');
    const victim = path.join(remote, 'victim');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'precious'), 'keep me');
    fs.mkdirSync(path.join(victim, 'sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(victim, 'to-dir'));
    fs.symlinkSync(path.join(outside, 'precious'), path.join(victim, 'sub', 'to-file'));
    fs.writeFileSync(path.join(victim, 'sub', 'f'), 'x');
    server.own(outside);
    server.own(victim);
    const listed = await files.list(sftp, victim);
    assert.deepStrictEqual(listed.find((e) => e.name === 'to-dir'), { ...listed.find((e) => e.name === 'to-dir'), type: 'link', targetDir: true });
    await files.remove(sftp, remote, ['victim']);
    assert.ok(!fs.existsSync(victim));
    assert.strictEqual(fs.readFileSync(path.join(outside, 'precious'), 'utf8'), 'keep me');
    fs.symlinkSync(outside, path.join(remote, 'link'));
    await files.remove(sftp, remote, ['link']);
    assert.ok(fs.existsSync(path.join(outside, 'precious')));

    await files.mkdir(sftp, remote, "new dir 'x'");
    await files.rename(sftp, remote, "new dir 'x'", 'renamed ü');
    await assert.rejects(files.rename(sftp, remote, 'renamed ü', 'outside'), /already exists/);
    await files.chmod(sftp, remote, ['renamed ü'], 0o700);
    assert.strictEqual(fs.statSync(path.join(remote, 'renamed ü')).mode & 0o7777, 0o700);
    await assert.rejects(files.remove(sftp, remote, ['..']), /Invalid/);

    const many = path.join(remote, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
    server.own(many);
    const start = Date.now();
    assert.strictEqual((await files.list(sftp, many)).length, 5000);
    t.diagnostic(`listing 5000 files: ${Date.now() - start} ms`);
  });
  main.session.close();

  await t.test('keyboard-interactive only server (PAM)', async () => {
    await server.restart({ kbdOnly: true });
    const c = make({}, { password: yes });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', `${JSON.stringify(c.statuses)} ${server.log().slice(-600)}`);
    assert.deepStrictEqual(c.asked.map((a) => a.kind), ['password']);
    c.session.close();
    const k = make({ auth: 'ask' }, { password: [{ value: 'bad' }, yes] });
    await k.session.connect();
    assert.strictEqual(k.session.status, 'connected', JSON.stringify(k.statuses));
    k.session.close();
  });

  await t.test('changed host key is refused until the saved key is removed', async () => {
    await server.restart({ hostKey: 'host_other' });
    const saved = hostkeys.get('127.0.0.1', server.port).fingerprint;
    const c = make({}, { password: yes, hostkey: true });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'error');
    assert.match(c.statuses.at(-1)[1], /CHANGED/);
    const warning = c.asked.find((a) => a.kind === 'hostkey-changed');
    assert.strictEqual(warning.data.oldFingerprint, saved);
    assert.notStrictEqual(warning.data.fingerprint, saved);
    assert.ok(!c.asked.some((a) => a.kind === 'hostkey'));
    assert.strictEqual(hostkeys.get('127.0.0.1', server.port).fingerprint, saved);
    const r = make({}, { password: [yes, yes], hostkey: true, 'hostkey-changed': { remove: true } });
    await r.session.connect();
    assert.strictEqual(r.session.status, 'error');
    await sleep(50);
    assert.strictEqual(hostkeys.get('127.0.0.1', server.port), null);
    await r.session.connect();
    assert.strictEqual(r.session.status, 'connected', JSON.stringify(r.statuses));
    r.session.close();
  });

  await t.test('keyboard prompts other than a single password are shown to the user', async () => {
    const { Server } = require('ssh2');
    const hostKey = fs.readFileSync(path.join(server.dir, 'host_ed25519'));
    let answers = null;
    const otp = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('error', () => {});
      client.on('authentication', (ctx) => {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        return ctx.prompt([{ prompt: 'Verification code: ', echo: false }], 'OTP', 'Enter the code', (a) => { answers = a; ctx.accept(); });
      });
      client.on('ready', () => client.on('session', (accept) => accept().on('pty', (a) => a()).on('shell', (a) => a().write('hi'))));
    });
    await new Promise((r) => otp.listen(0, '127.0.0.1', r));
    const c = make({ port: otp.address().port }, { password: yes, hostkey: true, keyboard: [['123456']] });
    await c.session.connect();
    assert.strictEqual(c.session.status, 'connected', JSON.stringify(c.statuses));
    assert.strictEqual(c.asked.find((a) => a.kind === 'keyboard').data.instructions, 'Enter the code');
    assert.deepStrictEqual(answers, ['123456']);
    c.session.close();
    otp.close();
  });
});
require('./features.core');
require('./local.core');
require('./wsl.core');
require('./updates.core');
require('./terminal.core');
require('./safety.core');
require('./groups.core');
require('./panels.core');
require('./transfers.core');
require('./settings.core');
