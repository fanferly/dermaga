// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Runs the JavaScript modules of the Electron app on a fixed set of inputs, valid and not,
 * and writes down what they do. The Rust tests give the same inputs to the Rust code and
 * expect the same. Every name is invented.
 *   node scripts/parity.js            writes core/tests/fixtures/parity.json
 *   node scripts/parity.js --check    fails when the file is not up to date
 *   node scripts/parity.js --read <export file> <file password>   reads an export
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, cleanServer } = require('../../src/core/store');
const exchange = require('../../src/core/exchange');
const importers = require('../../src/core/importers');
const { isNetworkPath, safeLocalName, isEntryName, joinRemote } = require('../../src/core/paths');
const { looksBinary, localName } = require('../../src/core/edit');
const { copyName, destination } = require('../../src/core/remoteops');
const { cleanPath, cleanName, entryName, isHiddenName } = require('../../src/core/localfs');
const { notificationText } = require('../../src/core/notify');
const { parseRegValue } = require('../../src/core/editors');
const { CWD_COMMAND } = require('../../src/core/cwd');

const attempt = (work) => {
  try {
    const value = work();
    return { ok: value === undefined ? null : value };
  } catch (e) {
    return { err: e.message };
  }
};

/* ---------- cleanServer ---------- */
const base = { host: 'files.example.test', username: 'sam', auth: 'password' };
const long = (n, c = 'a') => c.repeat(n);
const serverInputs = [
  null, 5, 'text', [], {}, base,
  { ...base, port: '2222' }, { ...base, port: '' }, { ...base, port: ' 22 ' }, { ...base, port: '0x16' }, { ...base, port: '2.2e1' },
  { ...base, port: 0 }, { ...base, port: 65536 }, { ...base, port: 22.5 }, { ...base, port: '22a' }, { ...base, port: null }, { ...base, port: true }, { ...base, port: [] },
  { ...base, port: {} }, { ...base, host: '' }, { ...base, host: '  padded.example.test  ' }, { ...base, host: 'a b' }, { ...base, host: '-oX' }, { ...base, host: 'a\u0001' },
  { ...base, host: 'a\u00a0b' }, { ...base, host: 7 }, { ...base, host: long(256) }, { ...base, host: long(255) }, { ...base, username: 'a\tb' }, { ...base, username: long(201) },
  { ...base, username: null }, { ...base, username: '\ufeff sam \u2028' }, { ...base, auth: 'none' }, { ...base, auth: null }, { host: 'h.example.test' }, { ...base, auth: 'key' },
  { ...base, auth: 'key', keyPath: '/home/sam/key' }, { ...base, auth: 'ask' }, { ...base, keyPath: long(1001) }, { ...base, name: long(201) }, { ...base, name: long(100, '😀') },
  { ...base, name: long(101, '😀') }, { ...base, folderId: 5 }, { ...base, folderId: '' }, { ...base, startDir: 5 }, { ...base, startDir: '~/www', startInTerminal: true },
  { ...base, startInTerminal: 'yes' }, { ...base, legacyAlgorithms: true }, { ...base, legacyAlgorithms: 1 }, { ...base, note: long(2001) }, { ...base, kind: 'ssh' },
  { ...base, kind: null }, { ...base, kind: 'serial' }, { ...base, extra: 'dropped', id: 'zz', favorite: true },
  { kind: 'wsl' }, { kind: 'wsl', distro: 'Ubuntu-24.04' }, { kind: 'wsl', distro: '-d' }, { kind: 'wsl', distro: 'A b (c)' }, { kind: 'wsl', distro: 'ends ' },
  { kind: 'wsl', distro: 'bad/name' }, { kind: 'wsl', distro: 'Debian', username: 'sam$' }, { kind: 'wsl', distro: 'Debian', username: '*' },
  { kind: 'wsl', distro: 'Debian', username: long(33) }, { kind: 'wsl', distro: 'Debian', name: 'Work', startInTerminal: true, note: 'n', startDir: '/srv' },
];

/* ---------- store ---------- */
/* Ids made while running are written as $0, $1, … in the order they appear. */
const server = (extra) => ({ name: 'Build box', host: 'build.example.test', port: 22, username: 'sam', auth: 'password', ...extra });
const storeCases = [
  {
    name: 'servers and groups',
    steps: [
      ['saveFolder', { name: 'Work', color: 'blue' }],
      ['saveFolder', { name: 'Inner', parentId: '$0' }],
      ['saveFolder', { name: '  ' }],
      ['saveFolder', { name: 'Odd', parentId: 'nowhere', color: 'red' }],
      ['saveServer', server({ folderId: '$1' })],
      ['saveServer', server({ name: 'Lost', folderId: 'gone' })],
      ['saveServer', server({ id: 'gone' })],
      ['saveServer', server({ id: '$3', name: 'Renamed', startInTerminal: true, startDir: '/srv' })],
      ['saveServer', server({ id: '$3', name: 'Renamed' })],
      ['saveServer', { id: '$3', kind: 'wsl', distro: 'Debian' }],
      ['saveServer', { kind: 'wsl', distro: 'Debian' }],
      ['setFavorite', '$3', true],
      ['setFavorite', '$4', true],
      ['setFavorite', '$4', false],
      ['setFavorite', 'gone', true],
      ['saveFolder', { id: '$1', color: 'pink' }],
      ['saveFolder', { id: '$1', name: 'Deeper', color: '' }],
      ['saveFolder', { id: '$1', name: '' }],
      ['saveFolder', { id: 'gone', name: 'x' }],
      ['moveItems', { servers: ['$3', '$4'], folders: [] }, '$0'],
      ['moveItems', { servers: [], folders: ['$0'] }, '$1'],
      ['moveItems', { servers: ['gone'], folders: [] }, null],
      ['moveItems', { servers: [], folders: [] }, 'gone'],
      ['moveItems', { servers: ['$3', '$3'], folders: ['$1'] }, null],
      ['undo', 1],
      ['moveItems', { servers: ['$4'], folders: ['$2'] }, '$0'],
      ['removeFolder', '$0'],
      ['undo', 2],
      ['removeFolder', 'gone'],
      ['ensureFolder', ['Work', 'Inner', 'New'], { '["Work"]': 'green', '["Work","Inner","New"]': 'teal' }],
      ['removeServer', '$4'],
      ['removeServers', ['$3', '$5', 'gone']],
    ],
  },
  {
    name: 'bookmarks, recent folders and settings',
    files: {
      'servers.json': { version: 1, folders: [], servers: [{ id: 's1', ...server(), later: { field: 1 } }], unknownTop: [1, 2] },
      'settings.json': { concurrency: 9, fontSize: 40, columns: { remote: { shown: ['link', 'size', 'bad'], widths: { size: 1, type: 900, x: 5 } }, other: 1 }, bookmarks: { s1: ['/a', '/a', '', 7, '/b'], '../x': ['/c'] }, recent: { s1: ['1', '2', '3', '4', '5', '6'] }, futureSetting: true },
    },
    steps: [
      ['places', 's1'],
      ['addBookmark', 's1', '/srv/www'],
      ['addBookmark', 's1', '/srv/www'],
      ['addBookmark', '@local', 'C:\\work'],
      ['addBookmark', 's1', ''],
      ['removeBookmark', 's1', '/a'],
      ['removeBookmark', '@local', 'C:\\work'],
      ['addRecent', 's1', '/var/log'],
      ['addRecent', 's1', '/var/log'],
      ['addRecent', 's1', '3'],
      ['addRecent', 's1', ''],
      ['setSettings', { fontSize: 13.5, sidebarWidth: 10, panelWidth: 5000, concurrency: 3, localSplit: 0.9, panelOpen: false, showHidden: 'yes', lastShell: 'cmd', unknown: 1, editor: 'kate', splitDirection: 'col', defaultShell: long(121), tabColors: false, termHeight: -5 }],
      ['setSettings', { columns: { local: { shown: ['mtime', 'size'], widths: { mtime: 120.5 } } }, networkKeys: ['\\\\host.example.test\\share\\key', 5], localDirs: { s1: '/home' }, localSplit: 0.5, activityHeight: 150.4 }],
      ['setFavorite', 's1', true],
      ['saveServer', { ...server({ id: 's1', note: 'kept fields' }) }],
      ['removeServer', 's1'],
    ],
  },
  { name: 'damaged files', files: { 'servers.json': '{"version":1,"folders":{}}', 'settings.json': 'not json' }, steps: [['list'], ['saveFolder', { name: 'After' }]] },
  { name: 'byte order mark', files: { 'servers.json': '\ufeff{"version":1,"folders":[],"servers":[]}' }, steps: [['list']] },
  {
    name: 'import',
    steps: [
      ['importServers', [
        { ...server(), folderPath: ['A', 'B'] }, { host: '' }, { ...server({ name: 'Two' }), folderPath: ['A'] },
        { ...server({ name: 'Three' }), folderPath: ['  ', long(120)] }, { kind: 'wsl', distro: 'Debian', folderPath: [] },
      ], { '["A"]': 'orange', '["A","B"]': 'nothing' }],
    ],
  },
];

function runStore({ name, files = {}, steps }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  const written = Object.fromEntries(Object.entries(files).map(([file, v]) => [file, typeof v === 'string' ? v : JSON.stringify(v)]));
  for (const [file, text] of Object.entries(written)) fs.writeFileSync(path.join(dir, file), text);
  const notices = [];
  const store = createStore(dir, (m) => notices.push(m));
  const made = [];
  const known = new Set(store.list().folders.concat(store.list().servers).map((x) => x.id));
  const fill = (v) => (typeof v === 'string' && /^\$\d+$/.test(v) ? made[Number(v.slice(1))] : Array.isArray(v) ? v.map(fill)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
  const moves = [];
  const results = steps.map(([op, ...args]) => {
    const a = fill(args);
    const out = attempt(() => {
      if (op === 'moveItems') { const undo = store.moveItems(a[0], a[1]); moves.push(undo); return [undo.servers.length, undo.folders.length]; }
      if (op === 'undo') return store.undoMove(moves[a[0] - 1]);
      if (op === 'ensureFolder') { store.ensureFolder(a[0], new Map(Object.entries(a[1]))); return null; }
      if (op === 'importServers') return store.importServers(a[0], undefined, new Map(Object.entries(a[1]))).length;
      if (op === 'saveServer' || op === 'saveFolder' || op === 'places') return store[op](a[0]);
      store[op](...a);
      return op === 'list' ? store.list() : null;
    });
    for (const x of store.list().folders.concat(store.list().servers)) {
      if (!known.has(x.id)) { known.add(x.id); made.push(x.id); }
    }
    return out;
  });
  const normal = (text) => made.reduce((t, id, i) => t.split(id).join(`$${i}`), text).replace(/broken-[0-9TZ-]+/g, 'broken-T');
  const after = {};
  for (const file of fs.readdirSync(dir).sort()) after[normal(file)] = normal(fs.readFileSync(path.join(dir, file), 'utf8'));
  const settings = store.settings();
  fs.rmSync(dir, { recursive: true, force: true });
  return { name, files: written, steps, results: JSON.parse(normal(JSON.stringify(results))), after, settings: JSON.parse(normal(JSON.stringify(settings))), notices: notices.map(normal) };
}

/* ---------- connections files ---------- */
const data = {
  folders: [{ id: 'f1', name: 'Work', parentId: null, color: 'blue', extra: 1 }, { id: 'f2', name: ' Inner ', parentId: 'f1', color: 'no' }, { id: 'f3', name: 'Empty', parentId: null }],
  servers: [
    { id: 's1', folderId: 'f2', favorite: true, ...server({ legacyAlgorithms: true, note: 'é "quoted" \u2028' }) },
    { id: 's2', folderId: null, ...server({ name: 'Key', auth: 'key', keyPath: 'C:\\keys\\id', startDir: '/srv', startInTerminal: true }) },
    { id: 's3', kind: 'wsl', distro: 'Debian', name: 'Debian', folderId: 'f1', username: '', startDir: '', note: '' },
  ],
};
const file = (patch) => JSON.stringify({ format: 'dermaga-connections', version: 1, folders: data.folders, servers: data.servers, ...patch });
const exchangeInputs = [
  file({}), `\ufeff${file({})}`, 'nonsense', '[]', '{}', file({ version: 2 }), file({ format: 'other' }), file({ servers: {} }), file({ folders: [1] }),
  file({ folders: [{ id: 'x', name: ' ' }] }), file({ folders: [{ name: 'n' }] }),
  file({ servers: [{ host: '' }, server({ id: 7, folderId: 'f1' })] }),
  file({ folders: [{ id: 'a', name: 'A', parentId: 'b' }, { id: 'b', name: 'B', parentId: 'a' }], servers: [server({ folderId: 'a' })] }),
  file({ secrets: null }), file({ secrets: { kdf: 'pbkdf2' } }),
  file({ secrets: { kdf: 'scrypt', N: 3, r: 8, p: 1 } }), file({ secrets: { kdf: 'scrypt', N: 1048576, r: 16, p: 4 } }),
  file({ secrets: { kdf: 'scrypt', N: 16384, r: 8, p: 1, salt: 'AAAA', iv: 'AAAA', tag: 'AAAA', data: '' } }),
];
const parsed = (text) => {
  const p = exchange.parseExchange(text);
  return { items: p.items, emptyFolders: p.emptyFolders, skipped: p.skipped, colors: Object.fromEntries(p.colors), secrets: !!p.envelope };
};

/* ---------- other programs ---------- */
const reg = [
  'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings', '    HostName    REG_SZ    ', '',
  'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\web%20one', '    HostName    REG_SZ    sam@web.example.test', '    PortNumber    REG_DWORD    0x8ae', '    Protocol    REG_SZ    ssh', '    Password    REG_SZ    never-read', '',
  'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\%C3%A9t%ZZ', '    HostName    REG_SZ    db.example.test', '    UserName    REG_SZ    admin', '    PublicKeyFile    REG_SZ    C:\\keys\\db.ppk', '    PortNumber    REG_DWORD    0x0', '',
  'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\serial', '    HostName    REG_SZ    COM1', '    Protocol    REG_SZ    serial', '',
  'HKEY_LOCAL_MACHINE\\Other', '    HostName    REG_SZ    stray.example.test',
].join('\r\n');
const node = (attrs, inner = '') => `<Node ${attrs}>${inner}</Node>`;
const server2 = (fields) => `<Node Type="1">${Object.entries(fields).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</Node>`;
const xml = [
  '',
  'not xml <',
  `<?xml version="1.0"?><!-- c --><Servers><Putty>${node('Type="0"', `<DisplayName>Prod &amp; &#x41;&#66; &bad;</DisplayName>${server2({ DisplayName: 'one', ServerName: 'sam@one.example.test', Port: '2200', PuttyConType: '4', Password: 'never-read' })}${node('', '<DisplayName></DisplayName>' + server2({ DisplayName: '<![CDATA[two <x>]]>', ServerName: 'two.example.test', UserName: ' kim ' }))}`)}</Putty></Servers>`,
  `<a>${server2({ ServerName: 'telnet.example.test', PuttyConType: '1' })}${server2({ ServerName: 'sshswitch.example.test', PuttyConType: '1', CLParams: 'x -ssh y' })}${server2({ SavedSession: 'web one' })}${server2({ SavedSession: 'Default Settings' })}${server2({ ServerName: 'has space' })}${server2({ DisplayName: 'bigport', ServerName: 'p.example.test', Port: '70000' })}</a>`,
  `<Node Type="0" DisplayName="A"><Node Type="0" DisplayName="B"><Node Type="1" ServerName='x.example.test' DisplayName='q"uote'/></Node></Node></Nope>`,
  `${'<Node Type="0" DisplayName="d">'.repeat(12)}<Node ServerName="deep.example.test"/>${'</Node>'.repeat(12)}`,
];
const bytes = [
  Buffer.from('plain é'), Buffer.from('\ufeffbom'), Buffer.from('\ufeffwide é', 'utf16le'), Buffer.from('\ufeffwide é', 'utf16le').swap16(),
  Buffer.from('<?xml version="1.0" encoding="windows-1252"?>é', 'latin1'), Buffer.from([0xff, 0xfe, 0x41]), Buffer.from([0xfe, 0xff, 0, 0x41, 0]), Buffer.from([0x61, 0xc3]),
];
const existing = [{ host: 'WEB.example.test', port: 22, username: 'sam' }, { kind: 'wsl', distro: 'Debian', username: 'kim' }];
const incoming = [
  { host: 'web.example.test', port: 22, username: 'sam' }, { host: 'web.example.test', port: 23, username: 'sam' }, { host: 'web.example.test', port: 23, username: 'sam' },
  { kind: 'wsl', distro: 'debian', username: '' }, { kind: 'wsl', distro: 'Debian', username: 'sam' }, { kind: 'wsl', distro: 'Arch', username: '' }, { kind: 'wsl', distro: 'arch', username: 'x' },
];
const paths = ['', 'C:\\a', '/home/a', '\\\\host\\share', '//host/share', '\\\\?\\C:\\x', '\\\\.\\c:\\x', '\\\\?\\C:\\x\\..\\y', '\\??\\D:\\k', '\\\\?\\UNC\\host\\s', '\\\\.\\pipe\\x', 'relative\\..\\x'];
const restrict = [];
for (const item of [server({ auth: 'key', keyPath: 'C:\\k', legacyAlgorithms: true }), server({ auth: 'key', keyPath: '\\\\nas.example.test\\k' }), server({ auth: 'password', keyPath: '//nas/k' }), { kind: 'wsl', distro: 'Debian' }]) {
  for (const allow of [true, false]) for (const platform of ['win32', 'linux']) restrict.push({ item, allow, platform, out: importers.restrictImport(item, allow, platform) });
}

/* ---------- files: names, paths and limits ---------- */
const names = [
  'a.txt', '', '.', '..', '...', 'a.', 'a ', ' a', '.hidden', 'CON', 'con.txt', 'nul .a', 'COM1', 'com10', 'LPT9.x', 'aux.', 'a<b>c:d"e|f?g*h', 'a/b', 'a\\b', 'a\u0001b', 'a\u007f',
  'héllo ✓.bin', 'tab\there', 'ntuser.dat', 'desktop.ini', '$Recycle.Bin', 'AppData', 'Cookies', 'Thumbs.db', long(199), long(201), `${long(210)}.extension`, `x.${long(260)}`, long(256), long(255), long(130, '😀'), `${long(119)}.tar.gz`,
];
const localPaths = [
  '', '/', '/a/b/', '/a/../b', '/a/./b//c', 'a/b', '..', '~/x', 'C:', 'C:\\', 'c:\\a\\..\\b\\', 'C:a', 'C:/x/y', '\\a', '\\\\host', '\\\\host\\share', '\\\\host\\share\\a\\..\\..\\x',
  '//host/share/', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '\\??\\C:\\x', 'C:\\a\u0001', 'C:\\a. ', 'C:\\CON', long(32001),
];
const destinations = ['', 'a', '/', '/a/', '/a//b/../c/', '/a/./b', '/..', '/a\nb', '/a b', `/${long(5000)}`];
const heads = [[], [0], [0xff, 0xfe, 0, 0], [0xfe, 0xff, 0, 0], [65, 66], [65, 0, 66]];
const registry = ['', '    (Default)    REG_SZ    C:\\Tools\\notepad++.exe\r\n', '    (Standaard)    REG_EXPAND_SZ    "C:\\A B\\notepad++.exe"  ', '    x    REG_DWORD    0x1', 'REG_SZ    unindented'];
const batches = [
  { done: ['a'], failed: [] }, { done: [], failed: ['a'] }, { done: ['a', 'b'], failed: [] }, { done: ['a'], failed: ['b', 'c'] }, { done: [], failed: ['a', 'b'] },
  { done: [`${long(100)}<&>`], failed: [] }, { done: ['line\nbreak \u202eturned'], failed: [] },
];
const platforms = ['win32', 'linux'];
const each = (work) => (input) => platforms.map((p) => attempt(() => work(input, p)));
const filesCases = () => ({
  names: names.map((name) => ({
    name,
    safe: safeLocalName(name),
    local: localName(`/srv/${name}`),
    entry: isEntryName(name),
    copies: [[false, 1], [false, 2], [true, 1]].map(([dir, n]) => copyName(name, dir, n)),
    join: attempt(() => joinRemote('/srv', name)),
    clean: each(cleanName)(name),
    listed: each(entryName)(name),
    hidden: platforms.map((p) => [isHiddenName(name, p), isHiddenName(name, p, true)]),
  })),
  paths: localPaths.map((input) => ({ input, clean: each(cleanPath)(input) })),
  destinations: destinations.map((input) => ({ input, ...attempt(() => destination(input)) })),
  binary: heads.map((head) => ({ head, binary: looksBinary(Buffer.from(head)) })),
  registry: registry.map((text) => ({ text, value: parseRegValue(text) })),
  notices: batches.flatMap((batch) => [false, true].map((markup) => ({ ...batch, markup, ...notificationText(batch, 'My <server> & co', { markup }) }))),
});

async function build() {
  const exports = {
    data,
    plain: await exchange.buildExport(data),
    password: 'invented file password',
    secrets: { s1: { password: 'pässword ✓' }, s2: { passphrase: 'phrase' } },
  };
  exports.sealed = await exchange.buildExport(data, exports.secrets, exports.password);
  const mt = importers.parseRegQuery(reg).byName;
  return {
    servers: serverInputs.map((input) => ({ input, ...attempt(() => cleanServer(input)) })),
    stores: storeCases.map(runStore),
    exchange: exchangeInputs.map((text) => ({ text, ...attempt(() => parsed(text)) })),
    exports,
    reg: { text: reg, ...(() => { const r = importers.parseRegQuery(reg); return { items: r.items, skipped: r.skipped }; })() },
    mtputty: xml.map((text) => ({ text, ...importers.parseMtputty(text, mt) })),
    decode: bytes.map((b) => ({ bytes: b.toString('base64'), text: importers.decodeText(b) })),
    duplicates: { existing, incoming, out: importers.markDuplicates(incoming, existing) },
    cwdCommand: CWD_COMMAND,
    network: paths.map((p) => ({ path: p, win32: isNetworkPath(p, 'win32'), linux: isNetworkPath(p, 'linux') })),
    restrict,
    files: filesCases(),
  };
}

/* Times and random bytes differ from run to run. */
const stable = (text) => text.replace(/\\?"exportedAt\\?": ?\\?"[^"\\]+/g, 'T').replace(/\\?"(salt|iv|tag|data)\\?": ?\\?"[A-Za-z0-9+/=]+/g, '$1');

async function main() {
  const out = path.join(__dirname, '..', 'core', 'tests', 'fixtures', 'parity.json');
  if (process.argv[2] === '--read') {
    const p = exchange.parseExchange(fs.readFileSync(process.argv[3], 'utf8'));
    const secrets = await exchange.decryptSecrets(p.envelope, process.argv[4]);
    console.log(JSON.stringify({ items: p.items, secrets: Object.fromEntries(secrets) }));
    return;
  }
  const text = `${JSON.stringify(await build(), null, 1)}\n`;
  if (process.argv[2] !== '--check') return void fs.writeFileSync(out, text);
  if (stable(fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n')) !== stable(text)) {
    console.error('core/tests/fixtures/parity.json is not up to date: run node scripts/parity.js');
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
