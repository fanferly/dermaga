// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * How long starting took, step by step, so that a slow start on someone's computer can be
 * told apart: before the program's own code ran, or inside it. Kept in memory only.
 */
const nodePath = require('path');

const STEPS = [
  ['main', 'main.js started'],
  ['ready', 'App ready'],
  ['created', 'Window created'],
  ['shown', 'Window shown'],
  ['loaded', 'Page loaded'],
  ['usable', 'Server list usable'],
];
const GPU = ['gpu_compositing', 'rasterization', '2d_canvas', 'webgl'];

/* Which kind of folder the program runs from. The folder itself is never reported. */
function runsFrom(exe, { temp, downloads, platform = process.platform }) {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const inside = (dir) => {
    if (!dir) return false;
    const fold = (v) => (platform === 'win32' ? p.resolve(v).toLowerCase() : p.resolve(v));
    const rel = p.relative(fold(dir), fold(exe));
    return !!rel && rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
  };
  if (inside(temp)) return 'a temporary folder';
  if (inside(downloads)) return 'the Downloads folder';
  return 'another folder';
}

/*
 * marks: times in ms since the epoch; `process` is when the program was created. Rows give
 * each step as time since then. Nothing here contains a path, a server or a user name.
 */
function report({ marks, version, system, gpu = {}, location }) {
  const start = marks.process || marks.main;
  const rows = [];
  if (marks.process) rows.push(['Process created', '0 ms']);
  for (const [key, label] of STEPS) {
    if (marks[key]) rows.push([label, `${Math.max(0, Math.round(marks[key] - start))} ms`]);
  }
  rows.push(['Runs from', location]);
  for (const key of GPU) if (gpu[key]) rows.push([`GPU ${key.replace(/_/g, ' ')}`, String(gpu[key])]);
  const text = [`Dermaga ${version} on ${system}`, ...rows.map(([label, value]) => `${label}: ${value}`)].join('\n');
  return { rows, text };
}

module.exports = { report, runsFrom };
