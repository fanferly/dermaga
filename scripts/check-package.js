// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Run by both builds on what was just packed: stops the build when the package holds anything
 * but the program, or lacks a binary of node-pty or has one too many.
 */
const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');

const PTY = 'node_modules/node-pty';
const BINARIES = {
  win32: [`${PTY}/prebuilds/win32-x64/conpty.node`, `${PTY}/prebuilds/win32-x64/conpty/OpenConsole.exe`, `${PTY}/prebuilds/win32-x64/conpty/conpty.dll`],
  linux: [`${PTY}/build/Release/pty.node`],
};
const ALLOWED = /^(src|assets|node_modules)(\/|$)|^package\.json$/;

function check({ appOutDir, electronPlatformName }) {
  const resources = path.join(appOutDir, 'resources');
  const files = asar.listPackage(path.join(resources, 'app.asar')).map((f) => f.split(path.sep).join('/').replace(/^\//, ''));
  const stray = files.filter((f) => !ALLOWED.test(f));
  if (stray.length) throw new Error(`Files that do not belong in the package: ${stray.slice(0, 10).join(', ')}`);
  const binaries = files.filter((f) => /\.(node|dll|exe|pdb)$/.test(f)).sort();
  const expected = [...BINARIES[electronPlatformName]].sort();
  if (binaries.join() !== expected.join()) throw new Error(`Binaries in the package: ${binaries.join(', ') || 'none'}; expected: ${expected.join(', ')}`);
  for (const file of expected) {
    if (!fs.existsSync(path.join(resources, 'app.asar.unpacked', file))) throw new Error(`Not unpacked from app.asar: ${file}`);
  }
}

module.exports = { check };
