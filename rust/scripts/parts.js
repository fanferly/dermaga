// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The independent parts of the drive test: one that fails is noted, what it left open is closed
 * and the next one runs, so that one round shows everything. The run fails at the end.
 */
const failed = [];

async function part({ w, shot }, name, run) {
  try {
    await run();
  } catch (e) {
    failed.push(`${name}: ${e.message}`);
    console.log(`FAILED, ${name}: ${e.stack}`);
    await shot(w, `failed-${name.replace(/\W+/g, '-')}`).catch(() => {});
    await w.press(['Escape']).catch(() => {});
    await w.run("document.querySelectorAll('dialog[open]').forEach((d) => d.close());").catch(() => {});
  }
}

/* What a wait that ran out says about the window, so that the failure explains itself. */
const LAYOUT = `const box = (n) => { const r = n.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(); };
  const seen = {};
  for (const s of ['#app', '#center', '#panel', '#localpanel', '#filelist', '#locallist', '#activity', '#split-bar', '.term-pane', '#empty', 'dialog[open]', '#menu']) {
    const list = [...document.querySelectorAll(s)];
    if (list.length) seen[s] = list.map((n) => box(n) + (n.matches('.filelist') ? ' scroll ' + [n.scrollTop, n.clientHeight, n.scrollHeight].join() : '') + (n.hidden ? ' hidden' : ''));
  }
  const term = typeof Tabs === 'object' && Tabs.current()?.term;
  return JSON.stringify({ viewport: [innerWidth, innerHeight], terminal: term ? [term.cols, term.rows] : null, app: document.querySelector('#app')?.className, seen });`;

function check() {
  if (failed.length) throw new Error(`${failed.length} of the parts failed:\n- ${failed.join('\n- ')}`);
}

module.exports = { part, check, LAYOUT };
