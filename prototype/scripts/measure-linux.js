// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The prototype and the packaged Electron app on one Linux machine, three runs each, taking
 * turns: start times, memory (PSS of every process of the program), idle CPU, and the time to
 * print 60,000 lines in a local terminal. Root (Electron then needs --no-sandbox), under xvfb:
 *   xvfb-run -a -s "-screen 0 1280x800x24" node scripts/measure-linux.js <prototype> <Electron app>
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const { start, sleep, ROWS } = require('./webdriver');

const [prototype, electron] = process.argv.slice(2).map((p) => path.resolve(p));
const WINDOW = (process.env.PROTOTYPE_WINDOW || '1206 640').split(' ');
const TICKS = Number(execFileSync('getconf', ['CLK_TCK']).toString());
const LINES = {
  short: 'seq 1 60000',
  long: "seq -f 'line %g: the quick brown fox jumps over the lazy dog and runs' 1 60000",
};

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const stat = (pid) => { const s = read(`/proc/${pid}/stat`); return s ? s.slice(s.lastIndexOf(')') + 2).split(' ') : null; };

/* The process, everything under it, and helpers of the same program that detached themselves. */
function tree(root, dir) {
  const all = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number);
  const parents = new Map(all.map((pid) => [pid, Number(stat(pid)?.[1])]));
  const found = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, parent] of parents) if (!found.has(pid) && found.has(parent)) { found.add(pid); grew = true; }
  }
  for (const pid of all) {
    try { if (dir && fs.readlinkSync(`/proc/${pid}/exe`).startsWith(dir + path.sep)) found.add(pid); } catch { /* gone */ }
  }
  return [...found];
}
const pss = (pids) => pids.reduce((sum, pid) => sum + Number(/^Pss:\s+(\d+)/m.exec(read(`/proc/${pid}/smaps_rollup`))?.[1] || 0), 0) / 1024;
const cpu = (pids) => new Map(pids.map((pid) => { const s = stat(pid); return [pid, s ? (Number(s[11]) + Number(s[12])) / TICKS : 0]; }));
async function idle(pids) {
  const before = cpu(pids);
  const t = Date.now();
  await sleep(10000);
  const after = cpu(pids);
  let used = 0;
  for (const [pid, v] of after) used += Math.max(0, v - (before.get(pid) || 0));
  return (used * 100000) / (Date.now() - t);
}

function fresh(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `proto-measure-${tag}-`));
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash' };
  for (const k of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) delete env[k];
  return { home, env };
}

function electronArgs(home, port) {
  const profile = path.join(home, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ updateCheck: false }));
  return ['--no-sandbox', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`];
}

async function attach(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const page = browser.contexts()[0]?.pages()[0];
      if (page) return { browser, page };
      await browser.close();
    } catch { /* not yet */ }
    await sleep(200);
  }
  throw new Error('no page');
}

const ms = (text, label) => Number(new RegExp(`^${label}: (\\d+) ms`, 'm').exec(text)?.[1]);

/* Started plainly: no automation is attached while it starts or idles. */
async function plain(app) {
  const { home, env } = fresh(app);
  const report = path.join(home, 'report.txt');
  const port = 9500;
  const child = app === 'prototype'
    ? spawn(prototype, [`--report-file=${report}`], { env, stdio: 'ignore', detached: true })
    : spawn(electron, electronArgs(home, port), { env, stdio: 'ignore', detached: true });
  await sleep(15000);
  const pids = tree(child.pid, app === 'electron' ? path.dirname(electron) : null);
  const out = { processes: pids.length, ram: pss(pids), cpu: await idle(pids) };
  let text;
  if (app === 'prototype') text = read(report);
  else {
    const { browser, page } = await attach(port);
    text = (await page.evaluate(() => window.dermaga.startupInfo())).text;
    await browser.close();
  }
  out.usable = ms(text, app === 'prototype' ? 'Usable' : 'Server list usable');
  out.window = ms(text, 'Window shown');
  out.loaded = ms(text, 'Page loaded');
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await sleep(2000);
  fs.rmSync(home, { recursive: true, force: true });
  return out;
}

/* One local terminal: memory, idle CPU, then the two floods of lines. */
async function terminal(app) {
  const { home, env } = fresh(app);
  let rows; let type; let focus; let stop; let root;
  if (app === 'prototype') {
    const w = await start(prototype, env, 4460);
    await w.until("return document.querySelectorAll('[data-shell]').length", 'shell');
    /* The same number of rows and columns as the Electron app has, whose bars take room. */
    execFileSync('xdotool', ['search', '--onlyvisible', '--name', '^Dermaga Prototype$', 'windowsize', ...WINDOW]);
    await sleep(500);
    await w.click('[data-shell]');
    rows = () => w.run(ROWS);
    type = (text) => w.type(text);
    focus = () => w.run("document.querySelector('.term-pane.shown textarea').focus()");
    root = () => Number(execFileSync('pgrep', ['-n', '-x', 'dermaga-prototy']).toString());
    stop = () => w.stop();
  } else {
    const child = spawn(electron, electronArgs(home, 9501), { env, stdio: 'ignore', detached: true });
    const { browser, page } = await attach(9501);
    await page.waitForSelector('#btn-new');
    await sleep(1500);
    await page.keyboard.press('Control+Shift+T');
    await page.waitForSelector('.term-pane .xterm-rows');
    /* Without the file panel the terminal is as wide as the prototype's. */
    await sleep(500);
    await page.keyboard.press('Control+Shift+E');
    rows = () => page.evaluate(() => [...document.querySelectorAll('.term-pane.shown .xterm-rows > div')].map((d) => d.textContent).join('\n'));
    type = (text) => page.keyboard.type(text);
    focus = () => page.evaluate(() => document.querySelector('.term-pane.shown textarea').focus());
    root = () => child.pid;
    stop = async () => {
      await browser.close();
      for (const pid of tree(child.pid, path.dirname(electron))) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    };
  }
  const has = async (text) => {
    for (const end = Date.now() + 180000; !(await rows()).includes(text);) {
      if (Date.now() > end) throw new Error(`no ${text}`);
      await sleep(20);
    }
  };
  await sleep(1500);
  await focus();
  await type('stty size\n');
  await sleep(10000);
  const pids = tree(root(), app === 'electron' ? path.dirname(electron) : null);
  const out = { size: /^(\d+ \d+)\s*$/m.exec(await rows())?.[1], processes: pids.length, ram: pss(pids), cpu: await idle(pids) };
  for (const [name, command] of Object.entries(LINES)) {
    await focus();
    await type(`clear; ${command}; echo en''d-${name}`);
    const began = Date.now();
    await type('\n');
    await has(`end-${name}`);
    out[name] = Date.now() - began;
    await sleep(2000);
  }
  out.ramAfter = pss(tree(root(), app === 'electron' ? path.dirname(electron) : null));
  await stop();
  await sleep(2000);
  fs.rmSync(home, { recursive: true, force: true });
  return out;
}

async function main() {
  const results = {};
  for (let i = 1; i <= 3; i++) {
    for (const app of ['prototype', 'electron']) {
      for (const [kind, work] of [['start', plain], ['terminal', terminal]]) {
        const out = await work(app);
        (results[`${app} ${kind}`] ||= []).push(out);
        console.log(`run ${i} ${app} ${kind}: ${JSON.stringify(out)}`);
      }
    }
  }
  console.log(JSON.stringify(results));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
