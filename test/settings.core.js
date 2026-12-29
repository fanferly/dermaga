// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* What the Settings window reads and removes. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/core/store');
const { createHostKeys } = require('../src/core/hostkeys');

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-settings-'));

test('a trusted key is removed only by its exact server and fingerprint', (t) => {
  const dir = folder();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'known.json');
  const keys = createHostKeys(file, () => {});
  keys.set('b.example', 22, 'ssh-ed25519', 'SHA256:bbb');
  keys.set('A.example', 2222, 'ssh-rsa', 'SHA256:aaa');
  assert.deepStrictEqual(keys.list().map((k) => [k.server, k.type, k.fingerprint]),
    [['a.example:2222', 'ssh-rsa', 'SHA256:aaa'], ['b.example:22', 'ssh-ed25519', 'SHA256:bbb']]);
  for (const [server, print] of [['b.example:22', 'SHA256:aaa'], ['b.example', 'SHA256:bbb'], ['__proto__', undefined], ['constructor', undefined]]) {
    assert.strictEqual(keys.removeEntry(server, print), false, `${server} ${print}`);
  }
  assert.strictEqual(keys.list().length, 2);
  assert.strictEqual(keys.removeEntry('b.example:22', 'SHA256:bbb'), true);
  assert.deepStrictEqual(createHostKeys(file, () => {}).list().map((k) => k.server), ['a.example:2222']);
});

test('new settings are checked, and old settings files get the defaults', (t) => {
  const dir = folder();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"fontSize":16,"concurrency":9}');
  const store = createStore(dir, () => {});
  const s = store.settings();
  assert.deepStrictEqual([s.fontSize, s.concurrency, s.tabColors, s.defaultShell, s.notifyTransfers, s.splitDirection], [16, 2, true, '', true, 'row']);
  const next = store.setSettings({ tabColors: 'no', defaultShell: 'x'.repeat(121), concurrency: 40, splitDirection: 'diagonal', activityHeight: 1 });
  assert.deepStrictEqual([next.tabColors, next.defaultShell, next.concurrency, next.splitDirection, next.activityHeight], [true, '', 4, 'row', 100]);
  const changed = store.setSettings({ tabColors: false, defaultShell: 'bash' });
  assert.deepStrictEqual([changed.tabColors, changed.defaultShell], [false, 'bash']);
});
