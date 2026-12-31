// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Experiment: recordings of the pseudo console put into xterm.js. Temporary.
 *   node scripts/conpty-replay.js <folder of recordings> <folder with node_modules> */
const fs = require('fs');
const path = require('path');
const [dir, modules] = process.argv.slice(2);
const { Terminal } = require(path.resolve(modules, 'node_modules', '@xterm/headless'));

async function replay(events, pty) {
  const term = new Terminal({ cols: 84, rows: 37, scrollback: 10000, allowProposedApi: true, ...(pty ? { windowsPty: { backend: 'conpty', buildNumber: pty } } : {}) });
  const write = (d) => new Promise((r) => term.write(d, r));
  const lines = () => { const b = term.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true).trimEnd()); };
  const screen = () => lines().slice(term.buffer.active.baseY);
  const checks = [];
  let tag = null;
  const check = () => {
    if (!tag) return;
    const all = lines();
    const at = all.indexOf(`${tag}-1 the quick brown fox`);
    const whole = [1, 2, 3, 4, 5].every((i, n) => all[at + n] === `${tag}-${i} the quick brown fox`);
    const numbered = all.filter((l) => /^line-\d+$/.test(l)).map((l) => Number(l.slice(5)));
    const missing = [];
    const twice = [];
    for (let i = 1; i <= 200; i++) {
      const n = numbered.filter((x) => x === i).length;
      if (!n) missing.push(i);
      if (n > 1) twice.push(i);
    }
    const ordered = numbered.every((x, i) => !i || x > numbered[i - 1]);
    checks.push(`${tag}: text ${at >= 0 && whole ? 'ok' : 'BROKEN'}; missing ${missing.slice(0, 8)}${missing.length > 8 ? `…(${missing.length})` : ''}; twice ${twice.slice(0, 8)}${twice.length > 8 ? `…(${twice.length})` : ''}; ${ordered ? 'ordered' : 'OUT OF ORDER'}`);
  };
  for (const e of events) {
    if (e.o) await write(Buffer.from(e.o, 'base64'));
    else if (e.x) term.resize(e.x[0], e.x[1]);
    else if (e.m) { check(); tag = e.m; }
  }
  check();
  return { checks, screen: screen(), all: lines() };
}

(async () => {
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const events = JSON.parse(fs.readFileSync(path.join(dir, file)));
    for (const pty of [26100, 19045, 0]) {
      const r = await replay(events, pty);
      console.log(`${file} build ${pty || 'none'} | ${r.checks.join(' | ')}`);
    }
  }
})();
