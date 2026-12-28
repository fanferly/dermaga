// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Section 17: editing files of this computer, and what the license needs. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const { createLocal } = require('../src/core/localfs');
const { openLocal } = require('../src/core/localedit');
const editors = require('../src/core/editors');
const notices = require('../scripts/notices');

const root = path.join(__dirname, '..');
const made = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-local-'))); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/* editors.launch with a stand-in for spawn, so the exact call is seen. */
function fixture({ answer = true, editor = '/opt/editor', largeBytes } = {}) {
  const dir = tmp();
  const local = createLocal({ trash: async () => {}, reveal: () => {} });
  const calls = { spawned: [], asked: [], programs: 0 };
  const spawn = (exe, args, options) => {
    calls.spawned.push([exe, args, options]);
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  const open = (name, extra = {}) => openLocal({
    local,
    dir,
    name,
    largeBytes,
    program: async () => { calls.programs++; return editor; },
    ask: async (data) => { calls.asked.push(data); return answer; },
    launch: (exe, file) => editors.launch(spawn, exe, file),
    ...extra,
  });
  const put = (name, content) => { fs.writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
  return { dir, calls, open, put };
}
const argv = (file) => ['/opt/editor', [file], { detached: true, stdio: 'ignore', shell: false }];

test('local edit: the editor gets the file itself as its only argument, whatever it is called', async () => {
  const f = fixture();
  const names = ['notes.txt', 'setup.bat', 'run.cmd', 'tool.exe', 'script.js', '-help', "it's $(x) & y.txt"];
  for (const name of names) assert.strictEqual(await f.open((f.put(name, 'plain text\n'), name)), true);
  assert.deepStrictEqual(f.calls.spawned, names.map((n) => argv(path.join(f.dir, n))));
  assert.deepStrictEqual(f.calls.asked, []);
  assert.deepStrictEqual(fs.readdirSync(f.dir).sort(), [...names].sort(), 'no copy is made');
});

test('local edit: binary and large files ask first; declining starts nothing', async () => {
  const no = fixture({ answer: false });
  no.put('tool.exe', Buffer.from([0x4d, 0x5a, 0, 0]));
  assert.strictEqual(await no.open('tool.exe'), null);
  assert.deepStrictEqual(no.calls.asked, [{ name: 'tool.exe', size: 4, binary: true, large: false }]);
  assert.deepStrictEqual(no.calls.spawned, []);

  const yes = fixture({ largeBytes: 8 });
  yes.put('tool.exe', Buffer.from([0x4d, 0x5a, 0, 0]));
  yes.put('big.log', 'x'.repeat(9));
  assert.strictEqual(await yes.open('tool.exe'), true);
  assert.strictEqual(await yes.open('big.log'), true);
  assert.deepStrictEqual(yes.calls.asked.map((a) => [a.name, a.binary, a.large]), [['tool.exe', true, false], ['big.log', false, true]]);
  assert.deepStrictEqual(yes.calls.spawned, ['tool.exe', 'big.log'].map((n) => argv(path.join(yes.dir, n))));
});

test('local edit: folders, missing files and names that leave the folder are refused before anything else', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.dir, 'sub'));
  f.put('a', 'a');
  await assert.rejects(f.open('sub'), /Only regular files/);
  await assert.rejects(f.open('gone'), /not found/);
  for (const bad of ['..', '.', '', 'sub/../a', '../a', 'a\0']) await assert.rejects(f.open(bad), /Invalid file name/, JSON.stringify(bad));
  await assert.rejects(f.open('a', { dir: 'relative' }), /full path/);
  assert.strictEqual(f.calls.programs, 0);
  assert.deepStrictEqual(f.calls.spawned, []);
});

test('local edit: links to files are followed; links to folders and pipes are refused', { skip: process.platform === 'win32' && 'uses Unix links and pipes' }, async () => {
  const f = fixture();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'target'), 'text');
  fs.symlinkSync(path.join(outside, 'target'), path.join(f.dir, 'to-file'));
  fs.symlinkSync(outside, path.join(f.dir, 'to-folder'));
  fs.symlinkSync('/no/where', path.join(f.dir, 'broken'));
  execFileSync('mkfifo', [path.join(f.dir, 'pipe')]);
  assert.strictEqual(await f.open('to-file'), true);
  assert.deepStrictEqual(f.calls.spawned, [argv(path.join(f.dir, 'to-file'))]);
  await assert.rejects(f.open('to-folder'), /Only regular files/);
  await assert.rejects(f.open('pipe'), /Only regular files/);
  await assert.rejects(f.open('broken'), /not found/);
  assert.strictEqual(f.calls.spawned.length, 1);
});

test('local edit: no editor chosen does nothing; a file replaced while asking is refused', async () => {
  const none = fixture({ editor: null });
  none.put('a', Buffer.from([0]));
  assert.strictEqual(await none.open('a'), null);
  assert.deepStrictEqual([none.calls.asked, none.calls.spawned], [[], []]);
  const f = fixture();
  const file = f.put('a', Buffer.from([0]));
  await assert.rejects(f.open('a', { ask: async () => { fs.rmSync(file); fs.mkdirSync(file); return true; } }), /Only regular files/);
  assert.deepStrictEqual(f.calls.spawned, []);
});

test('the app never asks the system to open a file', () => {
  const sources = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const external = [];
  for (const file of sources(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/\.openPath\(/.test(text), file);
    external.push(...(text.match(/\.openExternal\(.*/g) || []));
  }
  /* The one address the system is asked to open is the release page, put together by the program. */
  assert.deepStrictEqual(external, ['.openExternal(updates.releaseUrl(found.version));']);
});

test('license: the notices list every shipped package and the file is up to date', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.license, 'GPL-3.0-or-later');
  assert.match(fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'), /GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/);
  const names = notices.shipped().map((p) => p.name);
  for (const name of [...Object.keys(pkg.dependencies), 'asn1', 'safer-buffer', 'bcrypt-pbkdf', 'tweetnacl']) assert.ok(names.includes(name), name);
  assert.strictEqual(fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.txt'), 'utf8'), notices.build(), 'run: npm run notices');
});
