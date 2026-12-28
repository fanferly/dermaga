// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Builds the Linux AppImage and .deb (x64). Configuration is in package.json.
 * node-pty has no Linux build in its package: `npm ci` compiles it, so build on Linux.
 */
const fs = require('fs');
const path = require('path');
const { build, Platform, Arch } = require('electron-builder');
const { check } = require('./check-package');

const root = path.join(__dirname, '..');
const linux = (target) => Platform.LINUX.createTarget(target, Arch.x64);

async function main() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('The Linux packages are built on x64 Linux.');
  if (!fs.existsSync(path.join(root, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'))) {
    throw new Error('node-pty is not compiled. Run "npm ci" (needs python3, make and a C++ compiler).');
  }
  /*
   * electron-builder's own AppImage start script adds the flag that turns Chromium's sandbox
   * off where it cannot start. Ours replaces it (it is copied over the generated one). The two
   * targets are built separately so that the .deb does not carry the file.
   */
  const afterPack = async (context) => {
    check(context);
    const { appOutDir } = context;
    const appRun = path.join(appOutDir, 'AppRun');
    fs.copyFileSync(path.join(root, 'build', 'AppRun'), appRun);
    fs.chmodSync(appRun, 0o755);
  };
  await build({ targets: linux('AppImage'), publish: 'never', config: { afterPack } });
  await build({ targets: linux('deb'), publish: 'never', config: { afterPack: check } });
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
