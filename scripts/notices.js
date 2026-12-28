// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Writes THIRD_PARTY_NOTICES.txt from the production dependencies that are packaged with the
 * app, including the ones they depend on, with the full text of each license.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/* Licenses that may be combined into a GPL-3.0 program. Anything else stops the build. */
const COMPATIBLE = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Unlicense', 'Apache-2.0'];
/* Optional native speed-ups that package.json leaves out of the app. */
const LEFT_OUT = ['cpu-features', 'nan', 'buildcheck'];

/* The folder Node would load `name` from when required by the package in `from`. */
function locate(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const found = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(found, 'package.json'))) return found;
    if (dir === root || dir === path.dirname(dir)) return null;
  }
}

function shipped() {
  const found = new Map();
  const visit = (from, pkg) => {
    const optional = pkg.optionalDependencies || {};
    for (const name of Object.keys({ ...pkg.dependencies, ...optional })) {
      if (LEFT_OUT.includes(name)) continue;
      const dir = locate(name, from);
      if (!dir) {
        if (name in optional) continue;
        throw new Error(`Dependency ${name} is not installed. Run npm ci first.`);
      }
      if (found.has(dir)) continue;
      const meta = readJson(path.join(dir, 'package.json'));
      found.set(dir, meta);
      visit(dir, meta);
    }
  };
  visit(root, readJson(path.join(root, 'package.json')));
  return [...found].map(([dir, meta]) => ({ dir, name: meta.name, version: meta.version, license: meta.license || (meta.licenses || []).map((l) => l.type).join(' OR ') }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/* Not a dependency of the app, but the icon shapes copied from it are (src/renderer/icons.js). */
function copied() {
  const dir = path.join(root, 'node_modules', 'lucide-static');
  if (!fs.existsSync(path.join(dir, 'package.json'))) throw new Error('lucide-static is not installed. Run npm ci first.');
  const meta = readJson(path.join(dir, 'package.json'));
  return [{ dir, name: meta.name, version: meta.version, license: meta.license }];
}

function licenseTexts({ dir, name }) {
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(f)).sort();
  if (!files.length) throw new Error(`No license file in ${name}`);
  return files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trim()).join('\n\n');
}

/*
 * Microsoft's console host from Windows Terminal, which node-pty carries as programs for
 * Windows. The Windows package includes conpty.dll and OpenConsole.exe.
 */
const CONPTY = () => {
  const [version] = fs.readdirSync(path.join(root, 'node_modules', 'node-pty', 'third_party', 'conpty'));
  return [`Windows Console (ConPTY): conpty.dll and OpenConsole.exe ${version} (MIT)`,
    'From https://github.com/microsoft/terminal, as shipped in node-pty. In the',
    'Windows package only.',
    '',
    'Copyright (c) Microsoft Corporation. All rights reserved.',
    '',
    'MIT License',
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED *AS IS*, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.'];
};

function build() {
  const list = [...shipped(), ...copied()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const p of list) {
    if (!COMPATIBLE.includes(p.license)) throw new Error(`Check the license of ${p.name}: ${p.license}`);
  }
  const rule = '='.repeat(78);
  return [
    'Third-party software in Dermaga',
    '',
    'Dermaga is licensed under GPL-3.0-or-later (see LICENSE). It includes the',
    'packages below, each under its own license. Of lucide-static only the shapes of',
    'the icons in use are included.',
    '',
    'The app runs on Electron, which includes Chromium and Node.js. Their license',
    'files ship beside the program as LICENSE.electron.txt and LICENSES.chromium.html.',
    '',
    ...list.map((p) => `- ${p.name} ${p.version} (${p.license})`),
    '',
    ...list.flatMap((p) => [rule, `${p.name} ${p.version} (${p.license})`, rule, '', licenseTexts(p), '']),
    rule, ...CONPTY().slice(0, 1), rule, '', ...CONPTY().slice(1), '',
  ].join('\n');
}

if (require.main === module) {
  const text = build();
  fs.writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.txt'), text);
  console.log(`THIRD_PARTY_NOTICES.txt: ${[...shipped(), ...copied()].map((p) => `${p.name} (${p.license})`).join(', ')}`);
}

module.exports = { shipped, copied, build };
