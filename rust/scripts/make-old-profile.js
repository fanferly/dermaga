// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * A data folder of the Electron version with invented content, written by its own modules,
 * so that passwords are encrypted exactly as it does. For the import tests.
 *   electron scripts/make-old-profile.js <new folder> [<host> <port> <user>]
 * The password of the first server comes from DERMAGA_TEST_PASSWORD, if set.
 */
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const { createSecrets } = require('../../src/core/secrets');

const [dir, host = 'web.example.test', port = '22', user = 'sam'] = process.argv.slice(process.argv.findIndex((a) => a.endsWith('make-old-profile.js')) + 1);
const target = path.resolve(dir);
fs.mkdirSync(target, { recursive: true });
app.setPath('userData', target);
app.whenReady().then(() => {
  const write = (name, value) => fs.writeFileSync(path.join(target, name), JSON.stringify(value, null, 2));
  const server = (id, extra) => ({ id, name: id, folderId: 'invented-group', host, port: Number(port), username: user, auth: 'password', keyPath: '', startDir: '', legacyAlgorithms: false, note: '', ...extra });
  write('servers.json', {
    version: 1,
    folders: [{ id: 'invented-group', name: 'Imported group', parentId: null, color: 'teal' }],
    servers: [server('invented-web', { favorite: true }), server('invented-key', { host: 'db.example.test', auth: 'key', keyPath: 'C:\\invented\\key' })],
  });
  write('settings.json', { updateCheck: false, fontSize: 15 });
  write('known_hosts.json', {});
  const secrets = createSecrets(path.join(target, 'secrets.json'), safeStorage, () => {});
  if (!secrets.set('invented-web', 'password', process.env.DERMAGA_TEST_PASSWORD || 'invented-password-é-✓')) throw new Error('encryption is not available');
  secrets.set('invented-key', 'passphrase', 'invented passphrase');
  console.log(`Written by Electron ${process.versions.electron}`);
  app.quit();
}).catch((e) => { console.error(e.message); app.exit(1); });
