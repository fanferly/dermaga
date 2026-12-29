// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The file panels: what is listed, what is kept in the settings, and the work on files. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../src/core/files');
const { createStore } = require('../src/core/store');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-test-')); made.push(d); return d; };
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
