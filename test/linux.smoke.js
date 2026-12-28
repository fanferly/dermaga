// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Starts a Linux package the way a person does (no extra switches but a debugging port and a
 * temporary profile), as a normal user, and checks that Chromium's sandbox is on, that a local
 * terminal works and that nothing is left running.
 * Run: xvfb-run -a node test/linux.smoke.js <the installed program or the AppImage>
 */
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const { version } = require('../package.json');
const executable = process.argv[2] || '/usr/bin/dermaga';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const processes = () => fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map((n) => {
  const stat = read(`/proc/${n}/stat`);
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { pid: Number(n), state: fields[0], ppid: Number(fields[1]), command: read(`/proc/${n}/cmdline`).replace(/\0/g, ' ') };
}).filter((p) => p.state && p.state !== 'Z');
function family(pid) {
  const all = processes();
  const found = all.filter((p) => p.pid === pid);
  for (const parent of found) found.push(...all.filter((p) => p.ppid === parent.pid && !found.includes(p)));
  return found;
}

(async () => {
  assert.ok(process.getuid() !== 0, 'run this as a normal user: the sandbox is another one for root');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-smoke-'));
  fs.writeFileSync(path.join(work, 'settings.json'), JSON.stringify({ updateCheck: false }));
  const app = spawn(executable, ['--remote-debugging-port=0', `--user-data-dir=${work}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let ended = null;
  app.on('exit', (code, signal) => { ended = signal || code; });
  app.on('error', (e) => { ended = e.message; });
  for (const stream of [app.stdout, app.stderr]) stream.on('data', (d) => { output += d; });
  const errors = [];
  let failed = false;
  let seen = [];
  try {
    const address = await until(() => {
      if (ended !== null) throw new Error(`the program ended (${ended})`);
      return /DevTools listening on (ws:\S+)/.exec(output)?.[1];
    }, 'the program');
    const browser = await chromium.connectOverCDP(address);
    const page = await until(() => browser.contexts()[0]?.pages()[0], 'the window');
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.waitForSelector('#tree > *', { state: 'attached' });
    assert.strictEqual((await page.evaluate(() => window.dermaga.info())).version, version);
    console.log('ok   the window is there');

    seen = family(app.pid);
    assert.deepStrictEqual(seen.filter((p) => p.command.includes('--no-sandbox')).map((p) => p.command), []);
    const renderers = seen.filter((p) => p.command.includes('--type=renderer'));
    assert.ok(renderers.length, 'no renderer process found');
    for (const p of renderers) assert.match(read(`/proc/${p.pid}/status`), /^Seccomp:\s*2$/m, `renderer ${p.pid} has no system call filter`);
    console.log('ok   the sandbox is on');

    await page.getByRole('button', { name: 'Open a local terminal' }).click();
    await page.waitForSelector('.tab.active.connected');
    const text = () => page.evaluate(() => document.querySelector('.term-pane.active .xterm-rows')?.textContent.replace(/\u00a0/g, ' ') || '');
    const run = async (command) => {
      await page.locator('.term-pane.active .xterm-screen').click();
      await page.keyboard.type(command);
      await page.keyboard.press('Enter');
    };
    await run('echo smoke-$((6*7)) uid-$(id -u)');
    await until(async () => (await text()).includes(`smoke-42 uid-${process.getuid()}`), 'the output of a command');
    await run('sleep 987 & echo started-$((1+1))');
    await until(async () => (await text()).includes('started-2'), 'the background program');
    const sleeper = await until(() => family(app.pid).find((p) => /sleep 987/.test(p.command)), 'the program');
    console.log('ok   a local terminal runs commands as this user');

    await page.locator('.tab.active button').click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Close tab', exact: true }).click();
    await until(() => !processes().some((p) => p.pid === sleeper.pid), 'the program in the closed tab to end', 10000);
    console.log('ok   closing the tab ends its programs');
    assert.deepStrictEqual(errors, []);

    seen = family(app.pid);
    await page.evaluate(() => window.close()).catch(() => {});
    await until(() => ended !== null, 'the program to quit');
    await until(() => !processes().some((p) => seen.some((s) => s.pid === p.pid)), 'all its processes to end');
    console.log('ok   quitting leaves nothing running');
  } catch (e) {
    failed = true;
    console.error(`FAIL ${e.message}`);
    console.error(output.slice(-3000));
    if (errors.length) console.error(errors.join('\n'));
  } finally {
    for (const p of ended === null ? family(app.pid) : []) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    console.log(failed ? '\nLinux smoke test FAILED' : '\nLinux smoke test passed');
    process.exit(failed ? 1 : 0);
  }
})();
