// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * 200 MB up and down against the same private sshd: the prototype's core and the Electron
 * app's core, three runs each, taking turns. Linux, root:
 *   node scripts/bench-transfer.js <release bench binary> <electron binary>
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { startSshd } = require('../../test/sshd');

const MB = 200;
const [rust, electron] = process.argv.slice(2).map((p) => path.resolve(p));
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function main() {
  const sshd = await startSshd();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-bench-'));
  const up = path.join(work, 'up');
  const down = path.join(work, 'down');
  fs.mkdirSync(up);
  fs.mkdirSync(down);
  const source = path.join(up, 'bench.bin');
  execFileSync('dd', ['if=/dev/urandom', `of=${source}`, 'bs=1M', `count=${MB}`], { stdio: 'ignore' });
  const want = hash(source);
  const remoteDir = path.join(sshd.home, 'bench');
  fs.mkdirSync(remoteDir);
  sshd.own(remoteDir);
  const remote = path.join(remoteDir, 'bench.bin');
  const apps = {
    prototype: (args) => [rust, args, process.env],
    electron: (args) => [electron, [path.join(__dirname, 'bench-electron.js'), ...args], { ...process.env, ELECTRON_RUN_AS_NODE: '1' }],
  };
  const results = {};
  try {
    for (let i = 0; i < 3; i++) {
      for (const [name, make] of Object.entries(apps)) {
        for (const direction of ['up', 'down']) {
          const local = direction === 'up' ? source : path.join(down, 'bench.bin');
          fs.rmSync(local === source ? remote : local, { force: true });
          const [bin, args, env] = make([String(sshd.port), sshd.user, sshd.key, path.join(work, `known-${name}.json`), direction, local, remote]);
          const out = await new Promise((resolve, reject) => execFile(bin, args, { env, timeout: 300000 }, (e, o, err) => (e ? reject(new Error(err || e.message)) : resolve(o))));
          const seconds = Number(out.trim().split('\n').pop());
          assert.strictEqual(hash(direction === 'up' ? remote : local), want, `${name} ${direction}: wrong content`);
          (results[`${name} ${direction}`] ||= []).push(MB / seconds);
          console.log(`run ${i + 1} ${name} ${direction}: ${seconds} s, ${(MB / seconds).toFixed(1)} MB/s`);
        }
      }
    }
    console.log(JSON.stringify(results));
  } finally {
    await sshd.destroy();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
