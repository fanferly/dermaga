// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * For the test that Rust can read what Electron's safeStorage wrote: makes a throwaway
 * profile with invented secrets, stored exactly as the app stores them.
 *   electron scripts/make-secret.js <new folder>
 */
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const { createSecrets } = require('../../src/core/secrets');

const dir = path.resolve(process.argv[process.argv.length - 1]);
fs.mkdirSync(dir);
app.setPath('userData', dir);
app.whenReady().then(() => {
  const secrets = createSecrets(path.join(dir, 'secrets.json'), safeStorage, () => {});
  if (!secrets.set('invented-server', 'password', 'invented-password-é-✓')) throw new Error('encryption is not available');
  secrets.set('invented-server', 'passphrase', 'invented passphrase');
  console.log(`Written by Electron ${process.versions.electron}`);
  app.quit();
}).catch((e) => { console.error(e.message); app.exit(1); });
