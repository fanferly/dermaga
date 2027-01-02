// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Drives the real app against a private sshd. Run: xvfb-run -a -s "-screen 0 2200x1300x24" node test/ui.test.js */
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { startSshd } = require('./sshd');

const root = process.env.DERMAGA_APP || path.join(__dirname, '..');
const shots = path.join(__dirname, 'shots');
delete process.env.DERMAGA_WSL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

(async () => {
  fs.mkdirSync(shots, { recursive: true });
  const server = await startSshd();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-ui-'));
  const userData = path.join(work, 'profile');
  const local = path.join(work, 'local');
  const down = path.join(work, 'down');
  for (const d of [userData, local, down]) fs.mkdirSync(d);
  const results = [];
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.destroy().finally(() => process.exit(1)));
  let app;
  let page;
  const errors = [];
  /* Only the log of a CI run can be read, so a failed step says what the window looked like. */
  const describe = async () => {
    if (!page) return 'no window';
    return page.evaluate(() => {
      const text = (sel) => [...document.querySelectorAll(sel)].filter((n) => n.offsetParent || n.getClientRects().length).map((n) => n.innerText.replace(/\s+/g, ' ').trim().slice(0, 300));
      const value = (sel) => document.querySelector(sel)?.value;
      const active = document.activeElement;
      return JSON.stringify({
        size: [innerWidth, innerHeight], app: document.querySelector('#app')?.className, visibility: document.visibilityState,
        focus: active ? `${active.tagName}#${active.id}` : null, windowFocused: document.hasFocus(),
        localPath: value('#local-path'), path: value('#path'), toasts: text('.toast'), localMessage: text('#local-message'),
        panelMessage: text('#panel-message'), localCount: text('#localcount'), dialogs: text('dialog[open]'), menu: text('#menu'),
      });
    }).catch((e) => `unreadable (${e.message.split('\n')[0]})`);
  };
  const step = async (name, fn) => {
    const start = Date.now();
    try {
      await fn();
      results.push(['pass', name, Date.now() - start]);
      console.log(`ok   ${name} (${Date.now() - start} ms)`);
    } catch (e) {
      results.push(['fail', name]);
      console.log(`FAIL ${name}: ${e.message.split('\n').slice(0, 6).join(' | ')}`);
      console.log(`     state after "${name}": ${await describe()}`);
      if (page) console.log(`     terminal: ${JSON.stringify((await terminalText().catch(() => '')).replace(/ +/g, ' ').slice(-600))}`);
      if (page) await page.screenshot({ path: path.join(shots, `fail-${results.length}.png`) }).catch(() => {});
      /* Escape only closes dialogs; sent to the shell it would swallow the next key. */
      for (let i = 0; i < 3 && page && await page.locator('dialog[open], #menu').count().catch(() => 0); i++) await page.keyboard.press('Escape').catch(() => {});
    }
  };

  const launch = async (profile = userData) => {
    app = await _electron.launch({ executablePath: require('electron'), args: ['--no-sandbox', ...(process.env.DERMAGA_SCALE ? [`--force-device-scale-factor=${process.env.DERMAGA_SCALE}`] : []), root, `--user-data-dir=${profile}`], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
    /* Attached is enough: the list is hidden while the sidebar is collapsed. */
    await page.waitForSelector('#tree > *', { state: 'attached' });
  };
  const size = async (w, h) => {
    await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height), [w, h]);
    await /* Scaled displays can round a size by one pixel. */
    await until(() => page.evaluate(([width, height]) => Math.abs(innerWidth - width) <= 1 && Math.abs(innerHeight - height) <= 1, [w, h]), `window ${w}x${h}`);
    await sleep(400);
  };
  const shot = (name) => page.screenshot({ path: path.join(shots, `${name}.png`) });
  const both = async (name) => {
    await size(1920, 1080);
    await shot(`${name}-1920`);
    await size(1280, 800);
    await shot(`${name}-1280`);
  };
  const openDialog = (paths) => app.evaluate(({ dialog }, list) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: list });
  }, paths);
  const dialogButton = (text) => page.locator('dialog[open]').last().getByRole('button', { name: text, exact: true });
  const terminalText = () => page.evaluate(() => document.querySelector('.term-pane.active .xterm-rows')?.textContent.replace(/\u00a0/g, ' ') || '');
  const type = async (command) => {
    await page.locator('.term-pane.active .xterm-screen').click();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  };
  const see = (text) => until(async () => (await terminalText()).includes(text), `"${text}" in the terminal`);
  const file = (name) => page.locator('#filelist .file', { has: page.locator('.label', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( ↪)?$`) }) });
  const connected = () => page.waitForSelector('.tab.active.connected', { timeout: 20000 });
  const hiddenFiles = async () => {
    await page.click('#panel [data-act=more]');
    await page.getByRole('menuitemcheckbox', { name: 'Hidden files' }).click();
  };

  try {
    await launch();
    await size(1280, 800);

    await step('empty state, About', async () => {
      await both('01-empty');
      await page.click('#btn-settings');
      await page.locator('dialog nav').getByRole('button', { name: 'About', exact: true }).click();
      assert.match(await page.locator('dialog').innerText(), /Dermaga 0\.6\.0\s+by Lumiera\s+Copyright \(C\) 2026 Lumiera \(fanferly\)\s+Free software under GPL-3\.0-or-later, with no warranty/);
      await shot('02-about');
      await dialogButton('Done').click();
    });

    await step('renderer is sandboxed; navigation and new windows are denied', async () => {
      const r = await page.evaluate(() => ({ req: typeof require, proc: typeof process, opened: window.open('https://example.com'), api: Object.keys(window.dermaga) }));
      assert.deepStrictEqual([r.req, r.proc, r.opened], ['undefined', 'undefined', null]);
      assert.ok(!r.api.some((k) => /invoke|^send$|readFile|getPath/i.test(k)), r.api.join());
      const prefs = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences());
      assert.deepStrictEqual([prefs.contextIsolation, prefs.sandbox, prefs.nodeIntegration], [true, true, false]);
      const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu());
      assert.strictEqual(menu, null);
    });

    await step('add a server; without secure storage no password field is offered', async () => {
      await page.click('#btn-add');
      const dialog = page.locator('dialog');
      const available = await page.evaluate(async () => await window.dermaga.secretsAvailable());
      console.log(`     secure storage available on this machine: ${available}`);
      if (!available) {
        assert.match(await dialog.innerText(), /Secure storage is not available/);
        assert.strictEqual(await dialog.locator('input[type=password]:visible').count(), 0);
      }
      await dialog.getByLabel('Name').first().fill('Test server');
      await dialog.getByLabel('Host').fill('127.0.0.1');
      await dialog.getByLabel('Port').fill('99999');
      await dialog.getByLabel('User name').fill(server.user);
      await dialogButton('Save').click();
      await page.waitForSelector('.form-error:not([hidden])');
      await dialog.getByLabel('Port').fill(String(server.port));
      await shot('03-add-server');
      await dialogButton('Save').click();
      await page.waitForSelector('#tree .row.server');
    });

    await step('connect: password prompt, host key prompt, shell', async () => {
      await page.dblclick('#tree .row.server');
      await page.waitForSelector('dialog input[type=password]');
      await shot('04-password');
      await page.locator('dialog input[type=password]').fill('wrong-password');
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog >> text=Trust this server?');
      assert.match(await page.locator('dialog').innerText(), /SHA256:/);
      await shot('05-hostkey');
      await dialogButton('Trust').click();
      await page.waitForSelector('dialog >> text=Authentication failed');
      await shot('06-password-wrong');
      await page.locator('dialog input[type=password]').fill(server.password);
      await dialogButton('Sign in').click();
      await connected();
      await see('$');
      assert.ok(!fs.existsSync(path.join(userData, 'secrets.json')) || !fs.readFileSync(path.join(userData, 'secrets.json'), 'utf8').includes(server.password));
    });

    await step('no saved password anywhere in the profile or in data given to the window', async () => {
      const data = await page.evaluate(async () => JSON.stringify([await window.dermaga.listServers(), await window.dermaga.info()]));
      assert.ok(!data.includes(server.password));
      for (const f of fs.readdirSync(userData)) {
        const p = path.join(userData, f);
        if (fs.lstatSync(p).isFile()) assert.ok(!fs.readFileSync(p).includes(server.password), f);
      }
    });

    const sizeMatches = async (label) => {
      await sleep(300);
      const rows = await page.locator('.term-pane.active .xterm-rows > div').count();
      const tag = `SZ${label}`;
      await type(`clear; echo ${tag} $(stty size) END`);
      await until(async () => new RegExp(`${tag} \\d+ \\d+ END`).test(await terminalText()), 'stty');
      const [, r, c] = (await terminalText()).match(new RegExp(`${tag} (\\d+) (\\d+) END`));
      assert.strictEqual(Number(r), rows);
      const gap = await page.evaluate(() => {
        const host = document.querySelector('.term-pane.active .term-host').getBoundingClientRect();
        const screen = document.querySelector('.term-pane.active .xterm-screen').getBoundingClientRect();
        return { x: host.width - screen.width, y: host.height - screen.height };
      });
      assert.ok(gap.x >= 0 && gap.x < 30 && gap.y >= 0 && gap.y < 22, `terminal does not fill its area: ${JSON.stringify(gap)}`);
      return Number(c);
    };

    await step('terminal fills its area and stty size follows window and panel', async () => {
      const a = await sizeMatches('a');
      await size(1920, 1080);
      const b = await sizeMatches('b');
      await size(1280, 800);
      await page.keyboard.press('Control+Shift+E');
      await until(async () => !(await page.locator('#panel').isVisible()), 'panel hidden');
      const c = await sizeMatches('c');
      await page.keyboard.press('Control+Shift+E');
      await page.waitForSelector('#panel', { state: 'visible' });
      /* The shell redraws its line when the new size arrives; the next step types into it. */
      await sleep(500);
      assert.ok(b > a && c > a, `${a} ${b} ${c}`);
    });

    await step('colour, UTF-8, Ctrl+C/W/R reach the shell', async () => {
      await type("clear; mkdir -p 'demo folder' && printf 'x' > 'demo folder/n.txt'; ln -sfn 'demo folder' shortcut; echo 'héllo 日本語 €' > utf.txt; ls --color=always; cat utf.txt");
      await see('héllo 日本語 €');
      await type('clear; sleep 30');
      await sleep(400);
      await page.keyboard.press('Control+C');
      await type('echo back$((1+1))');
      await see('back2');
      await page.keyboard.type('echo one two');
      await page.keyboard.press('Control+W');
      await page.keyboard.type('three');
      await page.keyboard.press('Enter');
      await see('one three');
      await page.keyboard.press('Control+R');
      await see('reverse-i-search');
      await page.keyboard.press('Control+C');
    });

    await step('file panel: listing, breadcrumbs, navigation, hidden files, sorting', async () => {
      await page.click('[data-act=refresh]');
      await file('demo folder').waitFor();
      assert.strictEqual(await file('.bashrc').count(), 0);
      await hiddenFiles();
      await file('.bashrc').waitFor();
      await hiddenFiles();
      await file('shortcut').dblclick();
      await file('n.txt').waitFor();
      assert.match(await page.inputValue('#path'), /shortcut$/);
      await page.locator('#filelist').press('Backspace');
      await file('demo folder').waitFor();
      await page.click('#path ~ .edit-path');
      await page.fill('#path', '/no/such/folder');
      await page.press('#path', 'Enter');
      await page.waitForSelector('.toast');
      await page.locator('.toast button').first().click();
      await page.click('#columns [data-sort=size]');
      await page.click('#columns [data-sort=name]');
      await both('07-connected');
    });

    await step('eye button in the password dialog: show, hide, keeps the caret, resets', async () => {
      await page.dblclick('#tree .row.server');
      const dialog = page.locator('dialog[open]');
      const input = dialog.locator('.secret input');
      await input.waitFor();
      const state = () => input.evaluate((n) => [n.type, document.activeElement === n, n.selectionStart, n.value]);
      await input.pressSequentially('abcdef');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      assert.deepStrictEqual(await state(), ['password', true, 4, 'abcdef']);
      await dialog.getByRole('button', { name: 'Show password' }).click();
      assert.deepStrictEqual(await state(), ['text', true, 4, 'abcdef']);
      await shot('22-password-shown');
      await dialog.getByRole('button', { name: 'Hide password' }).click();
      assert.deepStrictEqual(await state(), ['password', true, 4, 'abcdef']);
      await dialog.getByRole('button', { name: 'Show password' }).click();
      await dialogButton('Cancel').click();
      await until(async () => (await page.locator('dialog[open]').count()) === 0, 'closed');
      await page.keyboard.press('Control+Shift+W');
      await until(async () => (await page.locator('.tab').count()) === 1, 'tab closed');
      await page.dblclick('#tree .row.server');
      await input.waitFor();
      assert.strictEqual(await input.getAttribute('type'), 'password');
      await dialogButton('Cancel').click();
      await page.keyboard.press('Control+Shift+W');
      await until(async () => (await page.locator('.tab').count()) === 1, 'tab closed');
    });

    await step('eye button in the server form (password and passphrase), resets on reopen', async () => {
      /* This machine has no secure storage, so pretend it has to show the fields. Nothing is saved. */
      await page.evaluate(() => { App.info.secretsAvailable = true; });
      try {
        const dialog = page.locator('dialog[open]');
        for (const round of [1, 2]) {
          await page.click('#btn-add');
          const input = dialog.locator('.secret input:visible');
          assert.strictEqual(await input.getAttribute('type'), 'password', `round ${round}`);
          await input.fill('typed secret');
          await dialog.getByRole('button', { name: 'Show password' }).click();
          assert.strictEqual(await input.getAttribute('type'), 'text');
          if (round === 1) await shot('23-server-form-shown');
          await dialog.getByLabel('Sign in with').selectOption('key');
          assert.strictEqual(await input.getAttribute('type'), 'password', 'passphrase');
          await dialog.getByRole('button', { name: 'Show password' }).filter({ visible: true }).click();
          assert.strictEqual(await input.getAttribute('type'), 'text');
          await dialogButton('Cancel').click();
        }
      } finally {
        await page.evaluate(() => { App.info.secretsAvailable = false; });
      }
    });

    const message = () => page.locator('#panel-message');
    const footer = () => page.locator('#filecount').innerText();

    await step('empty folder messages, hidden count and Show hidden', async () => {
      for (const d of ['only-hidden', 'truly-empty']) fs.mkdirSync(path.join(server.home, d));
      for (const f of ['.a', '.b', '.c']) fs.writeFileSync(path.join(server.home, 'only-hidden', f), '');
      server.own(path.join(server.home, 'only-hidden'));
      server.own(path.join(server.home, 'truly-empty'));
      await page.click('[data-act=refresh]');
      await file('only-hidden').dblclick();
      await message().getByText('No visible items. 3 hidden.').waitFor();
      assert.strictEqual(await footer(), '0 items (3 hidden)');
      const gap = await page.evaluate(() => document.querySelector('#panel-message').getBoundingClientRect().top - document.querySelector('#columns').getBoundingClientRect().bottom);
      assert.ok(Math.abs(gap) < 2, `message is not at the top of the list: ${gap}`);
      await both('24-hidden-only');
      await message().getByRole('button', { name: 'Show hidden' }).click();
      await file('.a').waitFor();
      assert.strictEqual(await footer(), '3 items');
      assert.ok(!(await message().isVisible()));
      await hiddenFiles();
      await page.click('[data-act=home]');
      await file('truly-empty').dblclick();
      await message().getByText('This folder is empty.').waitFor();
      assert.strictEqual(await message().getByRole('button').count(), 0);
      assert.strictEqual(await footer(), '0 items');
      await shot('25-empty-folder');
      await page.click('[data-act=home]');
      await file('demo folder').waitFor();
      assert.match(await footer(), /^\d+ items \(\d+ hidden\)$/);
    });

    const at = (dir) => until(async () => (await page.inputValue('#path')) === dir, `panel at ${dir}`, 8000);
    const still = async (dir) => { await sleep(1500); assert.strictEqual(await page.inputValue('#path'), dir); };
    const demo = () => path.join(server.home, 'demo folder');
    const emptyDir = () => path.join(server.home, 'truly-empty');

    await step('panel follows cd in the terminal; browsing by hand is kept until the folder changes', async () => {
      assert.strictEqual(await page.getAttribute('[data-act=follow]', 'aria-pressed'), 'true');
      await type("cd ~/'demo folder'");
      await at(demo());
      await file('n.txt').waitFor();
      await shot('26-follow');
      await page.click('[data-act=home]');
      await at(server.home);
      await type('echo same-place');
      await still(server.home);
      await type('cd ~/truly-empty');
      await at(emptyDir());
      await type('cd');
      await at(server.home);
      /* No move while a dialog is open. */
      await type("sleep 1; cd ~/'demo folder'");
      await still(server.home);
      await page.click('[data-act=mkdir]');
      await page.keyboard.press('Escape');
      await type('');
      await at(demo());
      await type('cd');
      await at(server.home);
    });

    await step('Follow off keeps the panel; the choice is saved', async () => {
      await page.click('[data-act=follow]');
      assert.strictEqual(await page.getAttribute('[data-act=follow]', 'aria-pressed'), 'false');
      await until(() => JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).followTerminal === false, 'saved');
      await type('cd ~/truly-empty');
      await still(server.home);
      await page.click('[data-act=follow]');
      await still(server.home);
      await type('');
      await at(emptyDir());
      await type('cd; clear');
      await at(server.home);
    });

    await step('new folder, rename (F2), permissions, context menu, delete (keeps link target)', async () => {
      await page.click('[data-act=mkdir]');
      await page.locator('dialog input').fill('made here');
      await page.keyboard.press('Enter');
      await file('made here').waitFor();
      await file('made here').click();
      await page.keyboard.press('F2');
      await page.locator('dialog input').fill("renamed 'ü'");
      await page.keyboard.press('Enter');
      await file("renamed 'ü'").waitFor();
      await file("renamed 'ü'").click({ button: 'right' });
      await shot('08-context-menu');
      await page.getByRole('menuitem', { name: 'Permissions…' }).click();
      await page.locator('dialog input[type=text]').fill('700');
      await shot('09-permissions');
      await dialogButton('Apply').click();
      await until(() => (fs.statSync(path.join(server.home, "renamed 'ü'")).mode & 0o777) === 0o700, 'chmod');
      await file("renamed 'ü'").click();
      await file('shortcut').click({ modifiers: ['Control'] });
      await page.keyboard.press('Delete');
      assert.match(await page.locator('dialog').innerText(), /Delete 2 items[\s\S]*renamed[\s\S]*shortcut/);
      await shot('10-delete-confirm');
      await dialogButton('Delete').click();
      await until(async () => (await file('shortcut').count()) === 0, 'delete');
      assert.ok(fs.existsSync(path.join(server.home, 'demo folder', 'n.txt')));
    });

    await step('Open in terminal quotes the path', async () => {
      fs.mkdirSync(path.join(server.home, "it's $(touch PWNED) here"));
      server.own(path.join(server.home, "it's $(touch PWNED) here"));
      await page.click('[data-act=refresh]');
      await file("it's $(touch PWNED) here").click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Open in terminal' }).click();
      await type('clear; echo IN=$(basename "$PWD")=');
      await see("IN=it's $(touch PWNED) here=");
      assert.ok(!fs.existsSync(path.join(server.home, 'PWNED')));
      await type('cd; clear');
    });

    fs.writeFileSync(path.join(local, 'drop one.txt'), 'first');
    fs.writeFileSync(path.join(local, "quote's ünï.bin"), crypto.randomBytes(300000));
    const drop = async (files) => {
      await page.evaluate(() => {
        const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: 'test-files' });
        input.style.display = 'none';
        document.body.append(input);
      });
      await page.setInputFiles('#test-files', files);
      await page.evaluate(() => {
        const input = document.getElementById('test-files');
        const data = new DataTransfer();
        for (const f of input.files) data.items.add(f);
        const panel = document.getElementById('panel');
        for (const kind of ['dragover', 'drop']) panel.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
        input.remove();
      });
    };

    await step('drag and drop upload (drop event carrying real files)', async () => {
      await drop([path.join(local, 'drop one.txt'), path.join(local, "quote's ünï.bin")]);
      await file("quote's ünï.bin").waitFor();
      await until(() => fs.existsSync(path.join(server.home, "quote's ünï.bin")), 'upload');
      await until(async () => (await page.locator('#transfer-summary').innerText()).includes('2 done'), 'transfers done');
      assert.strictEqual(sha(path.join(server.home, "quote's ünï.bin")), sha(path.join(local, "quote's ünï.bin")));
      await assert.rejects(page.evaluate(() => window.dermaga.uploadDropped('x', '/', [new File(['a'], 'fake.txt')])), /Only files and folders/);
    });

    await step('overwrite question, skip and overwrite', async () => {
      fs.writeFileSync(path.join(local, 'drop one.txt'), 'second');
      await drop([path.join(local, 'drop one.txt')]);
      await page.waitForSelector('dialog >> text=File already exists');
      await shot('11-overwrite');
      await dialogButton('Skip').click();
      await until(async () => (await page.locator('#transfer-summary').innerText()).includes('1 skipped'), 'skip');
      assert.strictEqual(fs.readFileSync(path.join(server.home, 'drop one.txt'), 'utf8'), 'first');
      await drop([path.join(local, 'drop one.txt')]);
      await page.waitForSelector('dialog >> text=File already exists');
      await dialogButton('Overwrite').click();
      await until(() => fs.readFileSync(path.join(server.home, 'drop one.txt'), 'utf8') === 'second', 'overwrite');
    });

    await step('download with chosen folder, upload by button', async () => {
      await openDialog([down]);
      await file('demo folder').click();
      await file("quote's ünï.bin").click({ modifiers: ['Control'] });
      await page.click('[data-act=download]');
      await until(() => fs.existsSync(path.join(down, "quote's ünï.bin")) && fs.existsSync(path.join(down, 'demo folder', 'n.txt')), 'download');
      assert.strictEqual(sha(path.join(down, "quote's ünï.bin")), sha(path.join(local, "quote's ünï.bin")));
      fs.writeFileSync(path.join(local, 'by-button.txt'), 'b');
      await openDialog([path.join(local, 'by-button.txt')]);
      await page.click('[data-act=upload]');
      await page.getByRole('menuitem', { name: 'Upload files…' }).click();
      await file('by-button.txt').waitFor();
    });

    await step('a folder with 5,000 files stays usable', async () => {
      const many = path.join(server.home, 'many');
      fs.mkdirSync(many);
      for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
      server.own(many);
      await page.click('#path ~ .edit-path');
      await page.fill('#path', many);
      const start = Date.now();
      await page.press('#path', 'Enter');
      await file('f0').waitFor();
      console.log(`     5000 files shown after ${Date.now() - start} ms, ${await page.locator('#filelist .file').count()} rows in the page`);
      assert.ok(await page.locator('#filelist .file').count() < 100);
      await page.locator('#filelist').press('End');
      await file('f4999').waitFor();
      await page.click('[data-act=home]');
      await file('demo folder').waitFor();
    });

    await step('transfer bar: progress, cancel, retry button', async () => {
      const huge = path.join(local, 'very large archive file.tar.gz');
      fs.writeFileSync(huge, '');
      fs.truncateSync(huge, 1500 * 1024 * 1024);
      await page.click('#strip-transfers');
      await drop([huge]);
      await page.waitForSelector('.transfer.active');
      await sleep(700);
      await shot('12-transfer-1280');
      await page.locator('.transfer.active button.cancel').click();
      await page.waitForSelector('.transfer.cancelled');
      await until(() => !fs.readdirSync(server.home).some((f) => f.startsWith('very large')), 'part removed');
      assert.strictEqual(await page.locator('.transfer.cancelled button:visible:not(.more)').innerText(), 'Retry');
      await page.click('#transfer-clear');
      await page.waitForSelector('#transfers', { state: 'hidden' });
      await page.click('#activity-close');
    });

    await step('large output keeps the window responsive and Ctrl+C stops it', async () => {
      await type('clear; yes flooding-the-terminal');
      await sleep(3000);
      const lag = await page.evaluate(() => new Promise((resolve) => {
        const start = performance.now();
        requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start), 0));
      }));
      console.log(`     frame delay during flood: ${Math.round(lag)} ms`);
      assert.ok(lag < 500, `lag ${lag}`);
      const start = Date.now();
      await page.keyboard.press('Control+C');
      await page.keyboard.type('clear; echo stopped$((2+3))');
      await page.keyboard.press('Enter');
      await see('stopped5');
      console.log(`     stopped after ${Date.now() - start} ms`);
    });

    await step('multi-line paste asks first; select copies, right click pastes', async () => {
      await type('clear');
      await app.evaluate(({ clipboard }) => clipboard.writeText('echo p1\necho p2\n'));
      await page.locator('.term-pane.active .xterm-screen').click();
      await type('bind "set enable-bracketed-paste off"; clear');
      await sleep(300);
      await page.locator('.term-pane.active .xterm-screen').click({ button: 'right' });
      await page.waitForSelector('dialog >> text=Paste 2 lines?');
      await shot('13-paste');
      await dialogButton('Cancel').click();
      await sleep(300);
      assert.ok(!(await terminalText()).includes('p1'));
      await page.keyboard.press('Control+Shift+V');
      await dialogButton('Paste').click();
      await see('p2');
      await app.evaluate(({ clipboard }) => clipboard.writeText('single'));
      await type('clear');
      await sleep(300);
      await page.keyboard.type('echo ');
      await page.keyboard.press('Control+Shift+V');
      await sleep(300);
      await page.keyboard.press('Enter');
      await see('single');
      assert.ok(!(await terminalText()).includes('echo singlesingle'), 'pasted twice'); /* rows are joined without a break, so the output alone may follow */
      await app.evaluate(({ clipboard }) => clipboard.writeText(''));
      const row = await page.locator('.term-pane.active .xterm-screen').boundingBox();
      await page.mouse.click(row.x + 20, row.y + 8, { clickCount: 3 });
      await until(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())).length > 0, 'selection copied');
    });

    await step('find in terminal', async () => {
      await page.keyboard.press('Control+Shift+F');
      await page.fill('#find-input', 'single');
      await page.press('#find-input', 'Enter');
      assert.ok(!(await page.locator('#find-input.missing').count()));
      await shot('14-find');
      await page.press('#find-input', 'Escape');
      await page.waitForSelector('#findbar', { state: 'hidden' });
    });

    await step('second tab, Ctrl+Tab, close tab asks while connected', async () => {
      await page.dblclick('#tree .row.server');
      await page.locator('dialog input[type=password]').fill(server.password);
      await page.keyboard.press('Enter');
      await connected();
      assert.strictEqual(await page.locator('.tab').count(), 2);
      await type('clear; echo second-tab');
      await see('second-tab');
      await page.keyboard.press('Control+Tab');
      await until(async () => !(await terminalText()).includes('second-tab'), 'switch');
      await page.keyboard.press('Control+Tab');
      await see('second-tab');
      await page.keyboard.press('Control+Shift+W');
      await page.waitForSelector('dialog >> text=still connected');
      await dialogButton('Close tab').click();
      await until(async () => (await page.locator('.tab').count()) === 1, 'tab closed');
    });

    await step('exit keeps the screen and offers Reconnect', async () => {
      await type('clear; echo keep-this-line; exit');
      await page.waitForSelector('.term-status:visible');
      assert.match(await page.locator('.term-status:visible').innerText(), /Session ended \(exit 0\)/);
      /* The status bar can appear a moment before the last output is drawn. */
      await see('keep-this-line');
      await shot('15-ended');
      await page.locator('.term-status:visible button').click();
      await page.locator('dialog input[type=password]').fill(server.password);
      await page.keyboard.press('Enter');
      await connected();
      await see('reconnecting');
      const lines = await page.locator('.term-pane.active .xterm-rows > div').allInnerTexts();
      const at = (t) => lines.findIndex((l) => l.includes(t));
      assert.ok(at('keep-this-line') >= 0 && at('keep-this-line') < at('reconnecting') && at('logout') < at('reconnecting'), lines.slice(0, 8).join('/'));
      await file('demo folder').waitFor();
    });

    await step('changed host key is refused with both fingerprints', async () => {
      await type('exit');
      await page.waitForSelector('.term-status:visible');
      await server.restart({ hostKey: 'host_other' });
      await page.locator('.term-status:visible button').click();
      await page.locator('dialog input[type=password]').fill(server.password);
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog.alarm');
      assert.strictEqual((await page.locator('dialog.alarm').innerText()).match(/SHA256:/g).length, 2);
      await both('16-hostkey-changed');
      assert.strictEqual(await page.evaluate(() => document.activeElement.textContent), 'Close');
      await dialogButton('Close').click();
      await page.waitForSelector('.tab.error');
      await shot('17-error-tab');
      await server.restart();
    });

    await step('import from an MTPuTTY file (invented data), duplicates unticked', async () => {
      const node = (name, host, port, type = '1') => `<Node Type="1"><SavedSession>Default Settings</SavedSession><DisplayName> ${name}</DisplayName><ServerName> ${host}</ServerName><PuttyConType>4</PuttyConType><Port>${port}</Port><UserName>demo</UserName><Password>ZmFrZQ==</Password><CLParams>${host} -ssh -l demo -pw *****</CLParams></Node>`;
      const folder = `<Node Type="0"><DisplayName>Production cluster</DisplayName>${node('Database primary', 'db.example', 0)}${node('Database replica', 'db.example', 2222)}</Node>`;
      const xml = path.join(work, 'mt.xml');
      fs.writeFileSync(xml, `<?xml version="1.0" encoding="UTF-8"?><Servers><Putty>${folder}${node('Web', 'web.example', 0)}${node('Test server again', '127.0.0.1', server.port).replace('demo</UserName>', `${server.user}</UserName>`)}</Putty></Servers>`);
      await openDialog([xml]);
      await page.click('#btn-import');
      await page.getByRole('menuitem', { name: 'From MTPuTTY file…' }).click();
      await page.waitForSelector('.import-list');
      const text = await page.locator('dialog').innerText();
      assert.ok(!/ZmFrZQ|-pw/.test(text));
      assert.match(text, /3 of 4 selected/);
      await shot('18-import');
      await dialogButton('Import').click();
      await until(async () => (await page.locator('#tree .row.server').count()) === 4, 'import');
      assert.ok(!fs.readFileSync(path.join(userData, 'servers.json'), 'utf8').match(/ZmFrZQ|-pw/));
      await page.fill('#search', 'replica');
      assert.strictEqual(await page.locator('#tree .row.server').count(), 1);
      await page.fill('#search', '');
      await page.locator('.toast button').first().click().catch(() => {});
      await both('19-tree');
    });

    await step('panel footer is fully visible at both sizes, zoomed and unzoomed', async () => {
      const clipped = () => page.evaluate(() => {
        const n = document.querySelector('#filecount');
        const box = n.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(n);
        const text = range.getBoundingClientRect();
        return { inner: innerHeight, dpr: devicePixelRatio, bottom: box.bottom, textBottom: text.bottom, height: box.height, content: n.scrollHeight };
      });
      const resetZoom = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
      try {
        for (const [w, h] of [[1280, 800], [1920, 1080], [1920, 1009]]) {
          await size(w, h);
          for (const zoom of [1, 1.25, 1.5]) {
            await app.evaluate(({ BrowserWindow }, z) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(z), zoom);
            await sleep(500);
            const r = await clipped();
            console.log(`     ${w}x${h} zoom ${zoom}: innerHeight ${r.inner}, footer bottom ${r.bottom.toFixed(2)}, height ${r.height.toFixed(2)}`);
            /* innerHeight is a whole number; the real height can be up to 1 px more. */
            assert.ok(r.bottom < r.inner + 1 && r.textBottom <= r.inner && r.content <= Math.ceil(r.height), JSON.stringify(r));
            if (zoom !== 1) {
            /* Captured by the app itself: Playwright crops zoomed pages. */
            const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
            fs.writeFileSync(path.join(shots, `27-footer-${w}x${h}-zoom${zoom * 100}.png`), Buffer.from(png, 'base64'));
          }
          }
          await resetZoom();
        }
      } finally {
        await resetZoom();
      }
      await size(1280, 800);
    });

    await step('minimum window size', async () => {
      await size(900, 560);
      await shot('20-min-window');
      await size(1280, 800);
    });

    await step('closing the app with a live session asks first', async () => {
      await page.locator('.tab.active button').click();
      if (await page.locator('dialog[open]').count()) await dialogButton('Close tab').click();
      await until(async () => (await page.locator('.tab').count()) === 0, 'tab closed');
      await page.dblclick('#tree .row.server:has-text("Test server") >> nth=0');
      await page.locator('dialog input[type=password]').fill(server.password);
      await page.keyboard.press('Enter');
      await page.waitForSelector('dialog >> text=Trust this server?', { timeout: 3000 }).then(() => dialogButton('Trust').click(), () => {});
      await connected();
      await app.evaluate(({ dialog, BrowserWindow }) => {
        global.asked = [];
        dialog.showMessageBox = async (_w, options) => { global.asked.push(options.message); return { response: 1 }; };
        BrowserWindow.getAllWindows()[0].close();
      });
      await sleep(300);
      assert.deepStrictEqual(await app.evaluate(() => global.asked), ['Quit Dermaga?']);
      assert.strictEqual(app.windows().length, 1);
      const closed = app.waitForEvent('close');
      await app.evaluate(({ dialog, BrowserWindow }) => {
        dialog.showMessageBox = async () => ({ response: 0 });
        setTimeout(() => BrowserWindow.getAllWindows()[0].close(), 50);
      });
      await closed;
    });

    await step('servers persist; a damaged file is reported and kept', async () => {
      await launch();
      assert.strictEqual(await page.locator('#tree .row.server').count(), 4);
      await app.close();
      fs.writeFileSync(path.join(userData, 'servers.json'), '{broken');
      await launch();
      await page.waitForSelector('.toast');
      assert.match(await page.locator('.toast').innerText(), /damaged/);
      await shot('21-damaged');
      assert.ok(fs.readdirSync(userData).some((f) => f.startsWith('servers.json.broken-')));
    });

    /* This machine has no secure storage; stand in for it so the password paths can run. */
    const fakeStorage = async () => {
      await app.evaluate(({ safeStorage }) => {
        safeStorage.isEncryptionAvailable = () => true;
        safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
        safeStorage.encryptString = (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a));
        safeStorage.decryptString = (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString();
      });
      await page.evaluate(() => { App.info.secretsAvailable = true; });
    };
    const exported = path.join(work, 'dermaga-connections.json');
    const openExport = async () => {
      await page.click('#btn-import');
      await page.getByRole('menuitem', { name: 'Export connections…' }).click();
      await page.waitForSelector('dialog >> text=Include saved passwords');
    };
    const openImportFile = async () => {
      await openDialog([exported]);
      await page.click('#btn-import');
      await page.getByRole('menuitem', { name: 'Dermaga file…' }).click();
      await page.waitForSelector('.import-list');
    };
    const profileDir = (name) => { const d = path.join(work, name); fs.mkdirSync(d); return d; };
    const relaunch = async (profile) => {
      await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
      await app.close();
      await launch(profile);
      await size(1280, 800);
    };
    const FILE_PASSWORD = 'file password 123';

    await step('export without passwords, import into a clean profile with its folders', async () => {
      await relaunch(profileDir('p-from'));
      await page.click('#btn-folder');
      await page.locator('dialog input').fill('Production');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#tree .row.folder');
      await page.click('#btn-add');
      const dialog = page.locator('dialog');
      await dialog.getByLabel('Name').first().fill('Database');
      await dialog.getByLabel('Host').fill('db.example');
      await dialog.getByLabel('User name').fill('demo');
      await dialog.getByLabel('Group').selectOption({ label: 'Production' });
      await dialogButton('Save').click();
      await page.waitForSelector('#tree .row.server');
      await app.evaluate(({ dialog: d }, file) => { d.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, exported);
      await openExport();
      assert.ok(await page.locator('dialog input[type=checkbox]').isDisabled());
      await shot('28-export-no-storage');
      await dialogButton('Export…').click();
      await page.getByText('Exported 1 server.').waitFor();
      assert.ok(!/"secrets"|hasPassword|"password":/.test(fs.readFileSync(exported, 'utf8')));
      await relaunch(profileDir('p-clean'));
      assert.strictEqual(await page.locator('#tree .row.server').count(), 0);
      await openImportFile();
      assert.match(await page.locator('dialog').innerText(), /1 of 1 selected[\s\S]*This file has no passwords/);
      await shot('29-import-file');
      await dialogButton('Import').click();
      await page.waitForSelector('#tree .row.server');
      assert.deepStrictEqual((await page.locator('#tree .row .label').allInnerTexts()), ['Production', 'Database']);
    });

    await step('export with passwords, import: wrong password keeps the dialog, right one restores', async () => {
      await relaunch(profileDir('p-secret'));
      await fakeStorage();
      await page.evaluate(() => window.dermaga.saveServer({ name: 'Secret server', host: 'db.example', username: 'demo' }, { password: 'server-pass-XYZ' }));
      await app.evaluate(({ dialog: d }, file) => { d.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, exported);
      await openExport();
      await page.locator('dialog input[type=checkbox]').check();
      const inputs = page.locator('dialog .secret input');
      await inputs.nth(0).fill('short');
      await inputs.nth(1).fill('short');
      await dialogButton('Export…').click();
      await page.getByText('at least 10 characters.').last().waitFor();
      await inputs.nth(0).fill(FILE_PASSWORD);
      await inputs.nth(1).fill(`${FILE_PASSWORD}x`);
      await dialogButton('Export…').click();
      await page.getByText('are not the same').waitFor();
      await inputs.nth(1).fill(FILE_PASSWORD);
      await shot('30-export-passwords');
      await dialogButton('Export…').click();
      await page.getByText('Exported 1 server and 1 saved password.').waitFor();
      const text = fs.readFileSync(exported, 'utf8');
      assert.ok(text.includes('"secrets"') && !text.includes('server-pass-XYZ') && !text.includes(FILE_PASSWORD));

      const clean = profileDir('p-secret-clean');
      await relaunch(clean);
      await fakeStorage();
      await openImportFile();
      await page.locator('dialog .secret input').fill('not the password');
      await dialogButton('Import').click();
      await page.getByText('Wrong file password, or the file has been changed.').waitFor();
      assert.ok(!fs.existsSync(path.join(clean, 'servers.json')) && !fs.existsSync(path.join(clean, 'secrets.json')));
      await shot('31-import-wrong-password');
      await page.locator('dialog .secret input').fill(FILE_PASSWORD);
      await dialogButton('Import').click();
      await page.getByText('Imported 1 server, 1 with a saved password.').waitFor();
      const [given] = await page.evaluate(async () => (await window.dermaga.listServers()).servers);
      assert.strictEqual(given.hasPassword, true);
      assert.ok(!JSON.stringify(given).includes('server-pass-XYZ'));
      assert.ok(!fs.readFileSync(path.join(clean, 'secrets.json'), 'utf8').includes('server-pass-XYZ'));

      /* The duplicate is not ticked, and the other button imports without passwords. */
      await openImportFile();
      assert.match(await page.locator('dialog').innerText(), /0 of 1 selected[\s\S]*Already saved/);
      await page.locator('dialog .import-row input').check();
      await dialogButton('Import without passwords').click();
      await until(async () => (await page.locator('#tree .row.server').count()) === 2, 'second copy');
      const servers = await page.evaluate(async () => (await window.dermaga.listServers()).servers);
      assert.deepStrictEqual(servers.map((s) => s.hasPassword), [true, false]);
    });

    await require('./features.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, openDialog, dialogButton, type, see, connected, profileDir, relaunch, launch,
      get app() { return app; },
      get page() { return page; },
      errors,
    });

    await require('./select.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
    });

    await require('./wsl.ui')({
      step, shot, both, size, until, sleep, sha, assert, fs, path, work, openDialog, dialogButton, type, see, connected, profileDir, relaunch,
      get app() { return app; },
      get page() { return page; },
    });

    await require('./v4.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, launch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });

    await require('./terminal.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, type, terminalText, profileDir, relaunch, launch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });

    await require('./v051.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, work, openDialog, dialogButton, connected, profileDir, relaunch, launch,
      get page() { return page; },
      get app() { return app; },
    });

    await require('./groups.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });

    await require('./panels.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./tabs.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./split.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./reopen.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./systems.ui')({
      step, shot, until, assert, fs, path, server, profileDir, relaunch, dialogButton,
      get page() { return page; },
    });
    await require('./notices.ui')({
      step, shot, size, until, sleep, assert, fs, path, server, profileDir, relaunch, dialogButton,
      get page() { return page; },
    });
    await require('./activity.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./settings.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./export.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });
    await require('./extreme.ui')({
      step, shot, size, until, sleep, sha, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton,
      get page() { return page; },
      get app() { return app; },
    });

    await step('navigation away from the app is blocked', async () => {
      const current = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getURL());
      const url = await current();
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('setTimeout(() => { location.href = "https://example.com/"; }, 0)');
      });
      await sleep(800);
      assert.strictEqual(await current(), url);
    });

    await step('no errors or CSP violations in the console', async () => assert.deepStrictEqual(errors, []));
  } finally {
    /* A live session would otherwise wait on the "Quit?" box for ever. */
    await app?.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); }).catch(() => {});
    await app?.close().catch(() => {});
    await server.destroy();
    fs.rmSync(work, { recursive: true, force: true });
    const failed = results.filter((r) => r[0] === 'fail').length;
    console.log(`\n${results.length - failed}/${results.length} UI steps passed`);
    process.exitCode = failed ? 1 : 0;
  }
})();
