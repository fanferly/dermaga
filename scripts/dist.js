// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Builds the Windows installer and zip (x64). Configuration is in package.json.
 * On Linux, NSIS normally needs wine only to produce the uninstaller. electron-builder
 * has a built-in reader that extracts it instead (used on macOS); use it here too.
 */
if (process.platform === 'linux') require('app-builder-lib/out/util/macosVersion').isMacOsCatalina = () => true;
const { build, Platform, Arch } = require('electron-builder');
const { check } = require('./check-package');

build({ targets: Platform.WINDOWS.createTarget(null, Arch.x64), publish: 'never', config: { afterPack: check } }).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
