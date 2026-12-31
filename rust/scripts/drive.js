// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Uses the built app as a person would, on invented data, and takes pictures.
 *
 * Linux, as root under xvfb, with tauri-driver and WebKitWebDriver; with a keyring
 * (dbus-run-session -- sh scripts/with-keyring.sh …) saved passwords are tried too:
 *   node scripts/drive.js <app> <out folder>
 * Windows, on a machine where neither Dermaga nor Dermaga Next has data; the server is
 * ./test-server.js and the debugging port of WebView2 must be open for the app (see the
 * workflow):
 *   node scripts/drive.js <app.exe> <out folder>
 * DERMAGA_FAKE_SERVER=1 uses ./test-server.js on Linux too.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync, spawnSync } = require('child_process');
const { start, sleep, ROWS } = require('./webdriver');

const [app, out] = process.argv.slice(2).map((p) => path.resolve(p));
const windows = process.platform === 'win32';
const fake = windows || !!process.env.DERMAGA_FAKE_SERVER;
const IDENTIFIER = 'io.github.fanferly.dermaga.next';
const shot = (w, name) => w.screenshot(path.join(out, `${name}.png`));

/* The same few calls as ./webdriver.js, through the debugging port of WebView2. */
async function startWindows(application) {
  const { chromium } = require('playwright-core');
  const port = 9402;
  const child = spawn(application, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: 'ignore' });
  let browser;
  let page;
  for (let i = 0; !page; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      page = browser.contexts()[0]?.pages()[0];
      if (!page) await browser.close();
    } catch (e) {
      if (i > 100) throw e;
    }
    if (!page) await sleep(300);
  }
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const run = (script, ...args) => page.evaluate(`(function () { ${script} }).apply(null, ${JSON.stringify(args)})`);
  const until = async (script, what, timeout = 30000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await run(script);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out: ${what}`);
      await sleep(50);
    }
  };
  const type = async (text) => {
    for (const [i, line] of text.split('\n').entries()) {
      if (i) await page.keyboard.press('Enter');
      await page.keyboard.type(line);
    }
  };
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 10, from.y + 10, { steps: 3 });
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
  };
  const stop = async () => {
    await browser.close().catch(() => {});
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
    await sleep(2000);
    assert.deepStrictEqual(errors, [], 'errors in the page');
  };
  return { run, until, type, drag, screenshot: (file) => page.screenshot({ path: file }), stop };
}

/* Every file below a folder with what is in it. */
function snapshot(dir) {
  const out_ = {};
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isFile()) out_[name] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return out_;
}

/* What the Electron version would have written. Passwords only on Windows, by Electron itself. */
function makeOldProfile(dir, sshd) {
  if (windows) {
    const electron = require(path.join(__dirname, '..', '..', 'node_modules', 'electron'));
    execFileSync(electron, [path.join(__dirname, 'make-old-profile.js'), dir, '127.0.0.1', String(sshd.port), sshd.user],
      { env: { ...process.env, DERMAGA_TEST_PASSWORD: sshd.password }, stdio: 'inherit' });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
  const server = (id, extra) => ({ id, name: id, folderId: 'invented-group', host: '127.0.0.1', port: sshd.port, username: sshd.user, auth: 'password', keyPath: '', startDir: '', legacyAlgorithms: false, note: '', ...extra });
  write('servers.json', {
    version: 1,
    folders: [{ id: 'invented-group', name: 'Imported group', parentId: null, color: 'teal' }],
    servers: [server('invented-web', { favorite: true }), server('invented-key', { host: 'db.example.test', auth: 'key', keyPath: '/invented/key' })],
  });
  write('settings.json', { updateCheck: false, fontSize: 15 });
  write('known_hosts.json', {});
}

async function environment() {
  const server = () => (fake ? require('./test-server').startServer() : require('../../test/sshd').startSshd());
  if (windows) {
    const { APPDATA, LOCALAPPDATA } = process.env;
    const old = path.join(APPDATA, 'Dermaga');
    const made = [old, path.join(APPDATA, IDENTIFIER), path.join(LOCALAPPDATA, IDENTIFIER)];
    for (const dir of made) assert(!fs.existsSync(dir), `${dir} exists: this is only for an empty test machine`);
    const sshd = await server();
    return {
      old,
      data: made[1],
      sshd,
      keyring: true,
      start: () => startWindows(app),
      destroy: async () => {
        await sshd.destroy();
        for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dnext-home-'));
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash' };
  for (const k of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) delete env[k];
  const sshd = await server();
  return {
    home,
    old: path.join(home, '.config', 'Dermaga'),
    data: path.join(home, '.local', 'share', IDENTIFIER),
    sshd,
    keyring: !!process.env.DERMAGA_KEYRING,
    start: () => start(app, env),
    destroy: async () => {
      await sshd.destroy();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/* Helpers that work in both drivers: everything is done in the page. */
function page(w) {
  const q = JSON.stringify;
  const present = (selector, what = selector) => w.until(`return !!document.querySelector(${q(selector)})`, what);
  const click = async (selector) => {
    await present(selector);
    await w.run('document.querySelector(arguments[0]).click();', selector);
  };
  const fill = (selector, value) => w.run(`const n = document.querySelector(arguments[0]); n.value = arguments[1];
    n.dispatchEvent(new Event('input', { bubbles: true })); n.dispatchEvent(new Event('change', { bubbles: true }));`, selector, value);
  const dialog = (title) => w.until(`return [...document.querySelectorAll('dialog[open] h2')].some((h) => h.textContent === ${q(title)})`, `dialog ${title}`);
  const closed = () => w.until("return !document.querySelector('dialog[open]')", 'the dialog closes');
  const primary = () => click('dialog[open] button.primary');
  const button = async (scope, text) => {
    const find = `[...document.querySelectorAll(${q(scope)})].find((b) => b.textContent.startsWith(${q(text)}))`;
    await w.until(`return !!${find}`, `${text} in ${scope}`);
    await w.run(`${find}.click();`);
  };
  /* The row of the server list with this name, outside the favourites. */
  const ROW = (kind, name) => `[...document.querySelectorAll('#tree .row.${kind}:not(.fav)')].find((r) => r.querySelector('.label, .name')?.textContent === ${q(name)} || r.textContent.startsWith(${q(name)}))`;
  const hasRow = (kind, name) => w.until(`return !!(${ROW(kind, name)})`, `${kind} ${name}`);
  const mouse = async (kind, name, type, init = {}) => {
    await hasRow(kind, name);
    await w.run(`const row = ${ROW(kind, name)}; const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent(arguments[0], { bubbles: true, cancelable: true, clientX: box.x + 20, clientY: box.y + 5, ...arguments[1] }));`, type, init);
  };
  const centre = async (kind, name) => {
    await hasRow(kind, name);
    return w.run(`const b = ${ROW(kind, name)}.getBoundingClientRect(); return { x: Math.round(b.x + 40), y: Math.round(b.y + b.height / 2) };`);
  };
  const saved = () => w.run('return window.dermaga.listServers();');
  /* Keys typed before the shell has shown its prompt would be lost. */
  const terminal = async (command, answer) => {
    await w.until("const rows = [...document.querySelectorAll('.term-pane.shown')].at(-1)?.querySelector('.xterm-rows'); return !!rows && /[$#>]\\s*$/.test(rows.textContent.trimEnd())", 'a prompt');
    await w.run("[...document.querySelectorAll('.term-pane.shown textarea')].at(-1).focus();");
    await w.type(`${command}\n`);
    await w.until(`${ROWS}.includes(${q(answer)})`, `${answer} in the terminal`);
  };
  return { present, click, fill, dialog, closed, primary, button, hasRow, mouse, centre, saved, terminal };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const env = await environment();
  const { sshd } = env;
  let w;
  try {
    if (!fake) {
      fs.mkdirSync(path.join(sshd.home, 'projects'));
      fs.writeFileSync(path.join(sshd.home, 'notes.txt'), 'invented\n');
      fs.writeFileSync(path.join(sshd.home, '<img src=x onerror=alert(1)>.txt'), 'text, not markup');
      sshd.own(sshd.home);
    }
    makeOldProfile(env.old, sshd);
    const before = snapshot(env.old);
    const started = Date.now();
    w = await env.start();
    let p = page(w);

    /* The first start offers what the other version has. */
    await p.dialog('Import from Dermaga?');
    console.log(`First start: asked after ${Date.now() - started} ms`);
    await shot(w, '01-offer');
    const first = await w.run('return window.dermaga.startupInfo();');
    fs.writeFileSync(path.join(out, 'start-first.txt'), first.text);
    console.log(first.text);
    await p.primary();
    await p.dialog('Import from Dermaga (this computer)');
    await shot(w, '02-import-preview');
    await p.primary();
    await p.closed();
    await p.hasRow('server', 'invented-web');
    await p.hasRow('folder', 'Imported group');
    let list = await p.saved();
    assert.deepStrictEqual(list.servers.map((s) => s.name).sort(), ['invented-key', 'invented-web']);
    assert.strictEqual(list.servers.find((s) => s.name === 'invented-web').hasPassword, windows);
    assert.deepStrictEqual(snapshot(env.old), before, 'the old data folder changed');
    await shot(w, '03-imported');

    /* Connect from the imported connection. On Windows the password came along. */
    await p.mouse('server', 'invented-web', 'dblclick');
    /* A password that is not saved is asked for before connecting. */
    if (!windows) {
      await p.dialog('Password for invented-web');
      await p.fill('dialog[open] input[type=password]', sshd.password);
      if (env.keyring) await p.click('dialog[open] input[type=checkbox]');
      await shot(w, '04-password');
      await p.primary();
    }
    await p.dialog('Trust this server?');
    await shot(w, '05-host-key');
    await p.primary();
    await p.closed();
    /* What is typed on the server and what comes back. */
    const say = (word) => (fake ? [word, `ran: ${word}`] : [`echo ${word}-$((6*7))`, `${word}-42`]);
    await p.terminal(...say('done'));
    await p.present('#filelist .file', 'files in the panel');
    assert.strictEqual(await w.run("return document.querySelectorAll('#filelist img').length"), 0, 'a file name became markup');
    await shot(w, '06-ssh-files');

    /* Add a server, a group; move by dragging, undo, move again; edit; delete. */
    await p.click('#btn-add');
    await p.dialog('Add server');
    await p.fill('dialog[open] label.c9 input', 'made.example.test');
    await p.fill('dialog[open] label.c7 input', 'made-here');
    await shot(w, '07-add-server');
    await p.primary();
    await p.closed();
    await p.hasRow('server', 'made-here');
    await p.click('#btn-folder');
    await p.dialog('New group');
    await p.fill('dialog[open] input', 'Made group');
    await p.primary();
    await p.closed();
    await p.hasRow('folder', 'Made group');
    const groupOf = async (name) => {
      const data = await p.saved();
      const server = data.servers.find((s) => s.name === name);
      return data.folders.find((f) => f.id === server.folderId)?.name ?? null;
    };
    const dragIn = async () => {
      await w.drag(await p.centre('server', 'made-here'), await p.centre('folder', 'Made group'));
      await w.until("return [...document.querySelectorAll('button')].some((b) => b.textContent === 'Undo')", 'the Undo button');
    };
    await dragIn();
    assert.strictEqual(await groupOf('made-here'), 'Made group');
    await shot(w, '08-moved');
    await p.button('button', 'Undo');
    await w.until('return window.dermaga.listServers().then((d) => !d.servers.find((s) => s.name === "made-here").folderId)', 'the move is undone');
    await sleep(300);
    await dragIn();
    assert.strictEqual(await groupOf('made-here'), 'Made group');

    await p.mouse('server', 'made-here', 'contextmenu');
    await shot(w, '09-menu');
    await p.button('#menu button', 'Edit');
    await p.dialog('Edit server');
    await p.fill('dialog[open] label.c7 input', 'renamed-here');
    await p.primary();
    await p.closed();
    await p.hasRow('server', 'renamed-here');
    await p.mouse('server', 'invented-key', 'contextmenu');
    await p.button('#menu button', 'Delete');
    await p.dialog('Delete server?');
    await p.button('dialog[open] button', 'Delete');
    await w.until('return window.dermaga.listServers().then((d) => d.servers.length === 2)', 'the server is deleted');

    /* Split: the same server twice. */
    await p.click('#btn-split');
    await p.button('#menu button', 'Same server again');
    await w.until("return document.querySelectorAll('.term-pane.shown').length === 2", 'two panes');
    await w.until("return [...document.querySelectorAll('.term-pane.shown .xterm-rows')].every((r) => r.textContent.trim())", 'both panes say something');
    await sleep(500);
    await shot(w, '10-split');

    /* A terminal of this computer. */
    await p.click('#btn-new');
    await p.present('#menu button');
    await shot(w, '11-new-menu');
    await w.run("document.querySelector('#menu button').click();");
    await w.until("return document.querySelectorAll('.tab').length === 3", 'a third tab');
    await sleep(1500);
    await p.terminal(windows ? "echo ('local-' + (6*7))" : 'echo local-$((6*7))', 'local-42');
    await shot(w, '12-local');

    await p.click('#btn-settings');
    await p.present('dialog[open]');
    await shot(w, '13-settings');
    await p.button('dialog[open] button', 'About');
    await p.button('dialog[open] summary', 'Startup times');
    await w.until("return document.querySelectorAll('dialog[open] .startup tr').length > 5", 'the start times', 20000);
    await shot(w, '14-about');
    await p.button('dialog[open] .modal-buttons button', 'Done');
    await p.closed();

    /* Tabs are closed first: quitting with a connected one asks a question of the system. */
    for (let left = 3; left > 0; left--) {
      await p.click('.tab button[aria-label="Close tab"]');
      await sleep(500);
      if (await w.run("return !!document.querySelector('dialog[open]')")) await p.button('dialog[open] button', 'Close tab');
      await w.until(`return document.querySelectorAll('.tab').length < ${left}`, 'the tab closes');
    }
    await w.stop();

    /* Everything is still there, and the saved password still works. */
    w = await env.start();
    p = page(w);
    await p.hasRow('server', 'renamed-here');
    await p.hasRow('folder', 'Made group');
    await sleep(2000);
    assert.strictEqual(await w.run("return !!document.querySelector('dialog[open]')"), false, 'the import is offered once only');
    list = await p.saved();
    assert.deepStrictEqual(list.servers.map((s) => s.name).sort(), ['invented-web', 'renamed-here']);
    await shot(w, '15-reopened');
    if (env.keyring) {
      await p.mouse('server', 'invented-web', 'dblclick');
      await p.terminal(...say('again'));
      assert.strictEqual(await w.run("return !!document.querySelector('dialog[open]')"), false, 'no question the second time');
      await shot(w, '16-reconnected');
    }
    const second = await w.run('return window.dermaga.startupInfo();');
    fs.writeFileSync(path.join(out, 'start-second.txt'), second.text);
    console.log(second.text);
    for (const text of [first.text, second.text]) assert(!text.includes(sshd.user) && !text.includes('127.0.0.1'), 'the report names something');
    if (env.keyring) {
      await p.click('.tab button[aria-label="Close tab"]');
      await sleep(500);
      if (await w.run("return !!document.querySelector('dialog[open]')")) await p.button('dialog[open] button', 'Close tab');
    }
    await w.stop();
    w = null;

    /* No saved file has the password in clear. */
    for (const name of fs.readdirSync(env.data, { recursive: true })) {
      const file = path.join(env.data, name);
      if (fs.statSync(file).isFile()) assert(!fs.readFileSync(file).includes(sshd.password), `the password is in ${name}`);
    }
    if (!windows) assert.strictEqual(spawnSync('grep', ['-rqF', sshd.password, env.home]).status, 1, 'the password was stored');
    assert.deepStrictEqual(snapshot(env.old), before, 'the old data folder changed');
    console.log(`All checks passed${env.keyring ? '' : ' (without a keyring: saved passwords not tried)'}.`);
  } catch (e) {
    if (w) await shot(w, 'failed').catch(() => {});
    throw e;
  } finally {
    if (w) await w.stop().catch(() => {});
    await env.destroy();
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
