// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The built prototype and Dermaga 0.6.0 on the same Windows machine:
 *   node scripts/smoke-windows.js <dermaga-prototype.exe> <Dermaga.exe> <out folder>
 * Three plain starts of each for the start times, then both with one local terminal for the
 * memory report. The pages are driven through the debugging port that WebView2 and
 * Electron open on request; nothing in either program is changed for it.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright-core');

const [prototype, dermaga, out] = process.argv.slice(2).map((p) => path.resolve(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kill = (child) => {
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-smoke-'));
const profile = path.join(work, 'dermaga-profile');
fs.mkdirSync(profile);
/* A test must not ask GitHub for updates. */
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ updateCheck: false }));
const children = [];
const run = (exe, args, env = process.env) => {
  const child = spawn(exe, args, { env, stdio: 'ignore' });
  children.push(child);
  return child;
};

async function connect(port) {
  let last;
  for (let i = 0; i < 100; i++) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const page = browser.contexts()[0]?.pages()[0];
      if (page) return { browser, page };
      await browser.close();
    } catch (e) { last = e; }
    await sleep(300);
  }
  throw new Error(`No page on port ${port}: ${last?.message}`);
}

const startDermaga = () => run(dermaga, ['--remote-debugging-port=9401', `--user-data-dir=${profile}`]);
const startPrototype = (args, debugging) => run(prototype, args, debugging
  ? { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9402' } : process.env);

async function dermagaStartTimes(page) {
  for (let i = 0; i < 60; i++) {
    const info = await page.evaluate(() => window.dermaga.startupInfo());
    if (info.rows.some(([name]) => name === 'Server list usable')) return info.text;
    await sleep(500);
  }
  throw new Error('Dermaga did not say that it was usable');
}

async function prototypeReport(file) {
  for (let i = 0; i < 300 && !(fs.existsSync(file) && fs.statSync(file).size); i++) await sleep(200);
  assert(fs.existsSync(file), 'no report was written');
  await sleep(500);
  return fs.readFileSync(file, 'utf8');
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const times = [];
  for (let i = 1; i <= 3; i++) {
    const file = path.join(out, `prototype-start-${i}.txt`);
    fs.rmSync(file, { force: true });
    const proto = startPrototype([`--report-file=${file}`], false);
    const protoText = await prototypeReport(file);
    kill(proto);
    await sleep(2000);
    const app = startDermaga();
    await sleep(8000);
    const { browser, page } = await connect(9401);
    const appText = await dermagaStartTimes(page);
    await browser.close();
    kill(app);
    await sleep(2000);
    times.push(`----- start ${i}: Dermaga Prototype -----\n${protoText}\n\n----- start ${i}: Dermaga 0.6.0 -----\n${appText}`);
  }
  console.log(times.join('\n\n'));
  fs.writeFileSync(path.join(out, 'start-times.txt'), times.join('\n\n'));

  /* Both at once, each with one local terminal. */
  startDermaga();
  await sleep(8000);
  const old = await connect(9401);
  await dermagaStartTimes(old.page);
  await old.page.keyboard.press('Control+Shift+T');
  await old.page.waitForSelector('.term-pane .xterm-rows', { timeout: 30000 });
  await sleep(3000);
  await old.page.screenshot({ path: path.join(out, 'dermaga-local.png') });

  startPrototype([], true);
  const { page } = await connect(9402);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.waitForSelector('[data-shell]');
  await page.screenshot({ path: path.join(out, '1-connect.png') });
  const ids = await page.$$eval('[data-shell]', (nodes) => nodes.map((n) => n.dataset.shell));
  console.log(`Shells: ${ids.join(', ')}`);
  assert(ids.includes('cmd') && ids.includes('powershell'));
  const rows = () => page.$$eval('.term-pane.shown .xterm-rows > div', (nodes) => nodes.map((n) => n.textContent).join('\n'));
  const says = async (text) => {
    for (let i = 0; i < 300; i++) {
      if ((await rows()).includes(text)) return;
      await sleep(100);
    }
    throw new Error(`no "${text}" in the terminal:\n${await rows()}`);
  };
  /* Every shell has to work; the first one stays open for the report. */
  for (const id of [...ids].reverse()) {
    await page.click(`[data-shell="${id}"]`);
    await says('>');
    await page.keyboard.type(id === 'cmd' ? 'set /a 6*7*1000\r' : "echo ('local-' + (6*7))\r");
    await says(id === 'cmd' ? '42000' : 'local-42');
    await page.screenshot({ path: path.join(out, `2-local-${id}.png`) });
    if (id !== ids[0]) await page.click('.tab.active button[aria-label="Close tab"]');
  }
  await sleep(10000);
  await page.click('#btn-report');
  const report = await page.locator('#report-text').textContent({ timeout: 30000 });
  await page.screenshot({ path: path.join(out, '3-report.png') });
  fs.writeFileSync(path.join(out, 'report-side-by-side.txt'), report);
  console.log('===== Report with both programs open, one local terminal each =====');
  console.log(report);
  assert(report.includes('Memory of the running Dermaga.exe'), 'Dermaga was not seen');
  assert(report.includes('msedgewebview2.exe'), 'WebView2 is missing from the tree');
  assert.deepStrictEqual(errors, []);
  console.log('Smoke test passed.');
}

main()
  .then(() => 0, (e) => { console.error(e); return 1; })
  .then((code) => {
    children.forEach(kill);
    process.exit(code);
  });
