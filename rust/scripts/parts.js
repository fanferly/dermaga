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

function check() {
  if (failed.length) throw new Error(`${failed.length} of the parts failed:\n- ${failed.join('\n- ')}`);
}

module.exports = { part, check };
