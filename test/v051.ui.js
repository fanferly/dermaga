// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for import consent, key files and links, the channel, server questions, transfers, menus and messages. */
const http = require('http');
const { Server, utils } = require('ssh2');

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, openDialog, dialogButton, connected, profileDir, relaunch, launch } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-v051');
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const platform = (name) => app().evaluate((_e, value) => { Object.defineProperty(process, 'platform', { value }); }, name);
  const servers = () => page().evaluate(async () => (await window.dermaga.listServers()).servers);
  const clearToasts = () => page().evaluate(() => document.querySelector('#toasts').replaceChildren());
  const dialogs = () => page().locator('dialog[open]');
  const focused = () => page().evaluate(() => document.activeElement.textContent);
  const fakeStorage = async () => {
    await app().evaluate(({ safeStorage }) => {
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
      safeStorage.encryptString = (s) => Buffer.from(s);
      safeStorage.decryptString = (b) => b.toString();
    });
    await page().evaluate(() => { App.info.secretsAvailable = true; });
  };

  const LONG = `Very long name ${'abcdefghij'.repeat(18)}`;
  const connections = path.join(work, 'v051-connections.json');
  fs.writeFileSync(connections, JSON.stringify({ format: 'dermaga-connections', version: 1, folders: [], servers: [
    { name: 'With key', host: 'a.example', username: 'demo', auth: 'key', keyPath: 'C:\\Users\\demo\\keys\\id_demo', legacyAlgorithms: true, startDir: '/srv/www' },
    { name: 'Network key', host: 'b.example', username: 'demo', auth: 'key', keyPath: '\\\\files.example\\share\\id_demo' },
    { name: LONG, host: `${'long-host-'.repeat(12)}.example`, username: 'demo', auth: 'password', startDir: `/srv/${'deep/'.repeat(60)}` },
    { name: '🚀🔥 שרת ראשי \u202Egnp.exe', host: 'd.example', auth: 'ask' },
  ] }));
  const openImport = async () => {
    await openDialog([connections]);
    await page().click('#btn-import');
    await page().getByRole('menuitem', { name: 'Dermaga file…' }).click();
    await page().waitForSelector('.import-list');
  };
  const box = () => page().getByLabel('Also import key files and legacy settings');
  const imported = async () => (await servers()).map((s) => [s.name.slice(0, 11), s.auth, s.keyPath, s.legacyAlgorithms]);

  await step('import preview: each row says what it brings; key files are off until ticked', async () => {
    await relaunch(profile);
    await platform('win32');
    try {
      await openImport();
      const rows = page().locator('.import-row');
      assert.match(await rows.nth(0).innerText(), /Sign-in: Key file\s+Key file: id_demo\s+Legacy algorithms\s+Start folder: \/srv\/www/);
      assert.strictEqual(await rows.nth(0).getByText('Key file: id_demo').getAttribute('title'), 'C:\\Users\\demo\\keys\\id_demo');
      assert.match(await rows.nth(1).innerText(), /Network key file: not imported/);
      assert.ok(!(await rows.nth(3).innerText()).includes('Key file:'));
      assert.strictEqual(await box().isChecked(), false);
      const widths = await page().locator('.import-list').evaluate((n) => [n.scrollWidth, n.clientWidth]);
      assert.ok(widths[0] <= widths[1], `the list scrolls sideways: ${widths}`);
      await shot('v051-import-preview');
      await dialogButton('Import').click();
      await until(async () => (await servers()).length === 4, 'import');
      assert.deepStrictEqual((await imported()).slice(0, 2), [['With key', 'ask', '', false], ['Network key', 'ask', '', false]]);

      await openImport();
      await box().check();
      await page().getByRole('button', { name: 'Select all' }).click();
      await dialogButton('Import').click();
      await until(async () => (await servers()).length === 8, 'second import');
      assert.deepStrictEqual((await imported()).slice(4, 6), [['With key', 'key', 'C:\\Users\\demo\\keys\\id_demo', true], ['Network key', 'ask', '', false]]);
    } finally {
      await platform('linux');
      await clearToasts();
    }
  });

  await step('import: the choice is applied by the main process, whatever the window leaves out', async () => {
    await openDialog([connections]);
    for (const choice of [undefined, 'true', 1]) {
      await page().evaluate(async (value) => {
        const preview = await window.dermaga.importFile();
        await window.dermaga.importApply(preview.token, [0], null, value);
      }, choice);
      assert.deepStrictEqual((await imported()).at(-1), ['With key', 'ask', '', false], String(choice));
    }
  });

  await step('import from your own PuTTY sessions: key files are ticked', async () => {
    await app().evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('import:putty');
      ipcMain.handle('import:putty', () => ({ ok: true, value: { token: 'x', source: 'PuTTY', skipped: 0,
        items: [{ name: 'Saved', host: 'p.example', port: 22, username: 'demo', auth: 'key', keyPath: 'C:\\k\\id', folderPath: [] }] } }));
    });
    await page().evaluate(() => { App.info.platform = 'win32'; });
    await page().click('#btn-import');
    await page().getByRole('menuitem', { name: 'From PuTTY' }).click();
    await page().waitForSelector('.import-list');
    assert.strictEqual(await box().isChecked(), true);
    await dialogButton('Cancel').click();
  });

  await step('key file on another computer: asked first, Cancel has the focus, allowed once per path', async () => {
    await relaunch(profile);
    const keyPath = '//files.example/share/id_demo';
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'Remote key', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath });
    const open = async () => {
      await platform('win32');
      try {
        await page().dblclick('#tree .row.server:has-text("Remote key")');
        await page().waitForSelector('dialog >> text=Open a key file on another computer?');
      } finally {
        await platform('linux');
      }
    };
    await open();
    assert.match(await dialogs().innerText(), /on the computer "files\.example"[\s\S]*Windows may send your sign-in to that computer/);
    assert.strictEqual(await focused(), 'Cancel');
    await shot('v051-network-key');
    await page().keyboard.press('Enter');
    await page().waitForSelector('.term-status:visible');
    assert.match(await page().locator('.term-status:visible').innerText(), /was not opened/);
    /* The window cannot write the list itself. */
    await page().evaluate((p) => window.dermaga.setSettings({ networkKeys: [p] }), keyPath);
    assert.deepStrictEqual(settings().networkKeys || [], []);
    await page().keyboard.press('Control+Shift+W');
    await open();
    await dialogButton('Open key file').click();
    await page().waitForSelector('.term-status:visible >> text=Cannot read key file');
    assert.deepStrictEqual(settings().networkKeys, [keyPath]);
    await page().keyboard.press('Control+Shift+W');
    await until(async () => (await page().locator('.tab').count()) === 0, 'tabs closed');
  });

  const folder = path.join(work, 'v051-linked');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'plain.txt'), 'plain');
  fs.writeFileSync(path.join(work, 'v051-target.txt'), 'outside');
  for (let i = 0; i < 7; i++) fs.symlinkSync(path.join(work, 'v051-target.txt'), path.join(folder, `link${i}`));
  const remote = path.join(server.home, 'v051');
  fs.mkdirSync(remote);
  server.own(remote);
  const skippedText = () => page().locator('.transfer.skipped .state').allInnerTexts();

  await step('links in an uploaded folder: one question; Esc cancels, Skip is the default, follow copies', async () => {
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'Link server', host: '127.0.0.1', port: server.port, username: server.user, startDir: remote });
    await page().dblclick('#tree .row.server:has-text("Link server")');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 3000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await until(async () => (await page().inputValue('#path')) === remote, 'panel');
    const upload = async () => {
      await openDialog([folder]);
      await page().click('[data-act=upload]');
      await page().getByRole('menuitem', { name: 'Upload folders…' }).click();
      await page().waitForSelector('dialog >> text=Links to files in the folder');
    };
    await upload();
    const text = await dialogs().innerText();
    assert.match(text, /hold 7 links to files[\s\S]*link\d → .*v051-target\.txt[\s\S]*and 2 more/);
    assert.strictEqual(await dialogs().locator('li').count(), 5);
    assert.strictEqual(await focused(), 'Skip links');
    assert.deepStrictEqual(fs.readdirSync(remote), []);
    await shot('v051-link-question');
    await page().keyboard.press('Escape');
    await sleep(500);
    assert.deepStrictEqual([fs.readdirSync(remote), await page().locator('.transfer').count()], [[], 0]);
    await upload();
    await page().keyboard.press('Enter');
    await until(async () => (await skippedText()).length === 7, 'skipped');
    assert.strictEqual((await skippedText())[0], '– Skipped: Link to a file was not followed');
    await until(() => fs.existsSync(path.join(remote, 'v051-linked', 'plain.txt')), 'plain file');
    assert.deepStrictEqual(fs.readdirSync(path.join(remote, 'v051-linked')), ['plain.txt']);
    fs.rmSync(path.join(remote, 'v051-linked'), { recursive: true });
    await upload();
    await dialogButton('Copy what they point to').click();
    await until(() => fs.existsSync(path.join(remote, 'v051-linked', 'link6')), 'followed');
    assert.strictEqual(fs.readFileSync(path.join(remote, 'v051-linked', 'link0'), 'utf8'), 'outside');
  });

  await step('Duplicate says that the saved password went along', async () => {
    await fakeStorage();
    await page().evaluate(async () => { await window.dermaga.saveServer({ name: 'Keeps password', host: 'k.example', username: 'demo' }, { password: 'invented-pass' }); await Sidebar.reload(); });
    await clearToasts();
    await page().click('#tree .row.server:has-text("Keeps password")', { button: 'right' });
    await page().getByRole('menuitem', { name: 'Duplicate' }).click();
    await page().getByText('The saved password of "Keeps password" was copied to the new entry too.').waitFor();
    await clearToasts();
    await page().click('#tree .row.server:has-text("Link server")', { button: 'right' });
    await page().getByRole('menuitem', { name: 'Duplicate' }).click();
    await page().locator('#tree .row.server:has-text("Link server (copy)")').waitFor();
    assert.strictEqual(await page().locator('.toast').count(), 0);
  });

  await step('server questions are marked as the server\'s message', async () => {
    const quiz = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
      client.on('error', () => {});
      client.on('authentication', (c) => {
        if (c.method !== 'keyboard-interactive') return c.reject(['keyboard-interactive']);
        return c.prompt([{ prompt: 'Verification code: ', echo: false }], 'Sign-in \u202Echeck', 'Enter the code from your device.\nIt changes often.', () => c.reject(['keyboard-interactive']));
      });
    });
    await new Promise((r) => quiz.listen(0, '127.0.0.1', r));
    try {
      await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
        { name: 'Quiz', host: '127.0.0.1', port: quiz.address().port, username: 'demo', auth: 'ask' });
      await page().dblclick('#tree .row.server:has-text("Quiz")');
      await page().locator('dialog input[type=password]').fill('invented');
      await page().keyboard.press('Enter');
      await page().waitForSelector('dialog >> text=Trust this server?');
      await dialogButton('Trust').click();
      await page().waitForSelector('.from-server');
      assert.match(await page().locator('.from-server').innerText(), /^Message from the server\s+Sign-in check\s+Enter the code from your device\.\s+It changes often\.\s+Verification code:/);
      assert.strictEqual(await dialogs().locator('h2').innerText(), 'Sign in to Quiz');
      await shot('v051-server-question');
      await dialogButton('Cancel').click();
    } finally {
      quiz.close();
    }
    await page().keyboard.press('Control+Shift+W');
  });

  const localTab = async () => {
    const before = await page().locator('.tab').count();
    await page().keyboard.press('Control+Shift+T');
    await until(async () => (await page().locator('.tab').count()) === before + 1, 'local tab');
    await page().waitForSelector('.tab.active.connected');
    return page().evaluate(() => Tabs.current().id);
  };
  /* Rows made up by the test, given to the list the way the main process does. */
  const jobs = (tab, list) => page().evaluate(([id, rows]) => Transfers.update(id, rows.map((r) => ({ dir: 'up', size: 1000, done: 0, state: 'done', error: '', speed: 0, src: '/a', dst: '/nowhere/x', ...r }))), [tab, list]);
  const names = () => page().locator('.transfer .label').allInnerTexts();
  const many = (from, to, extra) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i, name: `file ${from + i}`, ...extra }));

  await step('transfers stay in the order they came in; 250 keep every running and failed row', async () => {
    await relaunch(profile);
    const a = await localTab();
    const b = await localTab();
    await page().click('#strip-transfers');
    await jobs(a, [{ id: 1, name: 'first', state: 'queued' }]);
    await jobs(b, [{ id: 1, name: 'second', state: 'active' }]);
    await jobs(a, [{ id: 2, name: 'third', state: 'failed', error: 'Permission denied' }]);
    await jobs(a, [{ id: 1, name: 'first', state: 'done' }]);
    assert.deepStrictEqual(await names(), ['first', 'second', 'third']);
    await jobs(a, [{ id: 3, name: `${'very-long-file-name-'.repeat(15)}.tar.gz`, state: 'active', done: 500, speed: 1234567 },
      { id: 4, name: '📦 גיבוי \u202Egpj.exe', state: 'cancelled' }, { id: 5, name: 'linked', state: 'skipped', error: 'Link to a file was not followed' },
      { id: 6, name: 'partly', state: 'incomplete', error: 'Incomplete: the file on the server was partly overwritten' }, { id: 7, name: 'waiting', state: 'queued' }]);
    assert.strictEqual(await page().locator('.transfer .bytes').first().evaluate((n) => getComputedStyle(n).fontVariantNumeric), 'tabular-nums');
    await shot('v051-transfers-mixed');
    const columns = await page().evaluate(() => [...document.querySelectorAll('.transfer')].map((r) => ['cancel', 'retry'].map((c) => Math.round(r.querySelector(`.${c}`).getBoundingClientRect().left)).join()));
    assert.strictEqual(new Set(columns).size, 1, columns.join(' '));

    await jobs(b, many(100, 349));
    await jobs(b, [...many(100, 109, { state: 'failed', error: 'Disk full' }), ...many(110, 119, { state: 'active' })]);
    assert.match(await page().locator('#transfer-summary').innerText(), /showing 200 of 258/);
    const shown = await names();
    assert.strictEqual(shown.length, 200);
    for (let i = 100; i <= 119; i++) assert.ok(shown.includes(`file ${i}`), `file ${i}`);
    assert.ok(shown.includes('third') && shown.includes('second') && shown.includes('partly') && !shown.includes('file 120') && shown.includes('file 349'));
    const numbers = shown.filter((n) => n.startsWith('file ')).map((n) => Number(n.slice(5)));
    assert.deepStrictEqual(numbers, [...numbers].sort((x, y) => x - y));
  });

  await step('a list at its end follows new transfers; one scrolled up stays put', async () => {
    const at = () => page().locator('#transfer-list').evaluate((n) => [Math.round(n.scrollTop), Math.round(n.scrollHeight - n.scrollTop - n.clientHeight)]);
    await page().locator('#transfer-list').evaluate((n) => { n.scrollTop = n.scrollHeight; });
    const tab = await page().evaluate(() => Tabs.current().id);
    await jobs(tab, [{ id: 900, name: 'newest', state: 'queued' }]);
    assert.strictEqual((await names()).at(-1), 'newest');
    assert.ok((await at())[1] < 4, `${await at()}`);
    await page().locator('#transfer-list').evaluate((n) => { n.scrollTop = 0; });
    await jobs(tab, [{ id: 901, name: 'later', state: 'queued' }]);
    assert.strictEqual((await at())[0], 0);
  });

  await step('a button that has just appeared ignores mouse and keyboard for a moment', async () => {
    await app().evaluate(({ ipcMain }) => {
      global.sent = [];
      for (const channel of ['transfer:cancel', 'transfer:retry']) ipcMain.on(channel, (_e, _tab, id) => global.sent.push(`${channel} ${id}`));
    });
    const sent = () => app().evaluate(() => global.sent);
    await page().click('#transfer-clear');
    const tab = await page().evaluate(() => Tabs.current().id);
    await jobs(tab, [{ id: 950, name: 'guarded', state: 'active' }]);
    const row = page().locator('.transfer', { hasText: 'guarded' });
    await row.locator('button.cancel').click();
    await row.locator('button.cancel').press('Enter');
    await sleep(100);
    assert.deepStrictEqual(await sent(), []);
    await sleep(350);
    await row.locator('button.cancel').click();
    await until(async () => (await sent()).length === 1, 'cancel');
    await jobs(tab, [{ id: 950, name: 'guarded', state: 'cancelled' }]);
    await row.locator('button.retry').press('Enter');
    await row.locator('button.retry').click();
    await sleep(100);
    assert.deepStrictEqual(await sent(), ['transfer:cancel 950']);
    assert.strictEqual(await row.locator('button.cancel').isVisible(), false);
    await sleep(350);
    await row.locator('button.retry').press('Enter');
    await until(async () => (await sent()).length === 2, 'retry');
  });

  await step('messages: three on screen, "N more", counted repeats, errors first and kept, never over the bars', async () => {
    await clearToasts();
    const height = () => page().locator('#center').evaluate((n) => n.clientHeight);
    const before = await height();
    await page().evaluate(() => {
      toast('First error');
      toast('Second error with a very long explanation '.repeat(4));
      for (let i = 1; i <= 6; i++) toast(`Note ${i}`, 'info');
      toast('Note 6', 'info');
      toast('Note 6', 'info');
    });
    const visible = () => page().locator('.toast:visible span').allInnerTexts();
    assert.strictEqual(await page().locator('.toast').count(), 8);
    let now = await visible();
    assert.deepStrictEqual([now.length, now[0], now[2]], [3, '⚠ First error', 'ⓘ Note 6 ×3']);
    assert.strictEqual(await page().locator('.toast-more').innerText(), '5 more');
    assert.strictEqual(await page().locator('.toast:visible button').first().getAttribute('aria-label'), 'Dismiss');
    const covered = await page().evaluate(() => [document.querySelector('#toasts').getBoundingClientRect().bottom, document.querySelector('#transfers').getBoundingClientRect().top]);
    assert.ok(covered[0] <= covered[1], `messages over the transfer bar: ${covered}`);
    assert.strictEqual(await height(), before);
    await shot('v051-toasts-stacked');
    await page().click('.toast-more');
    assert.strictEqual((await visible()).length, 8);
    /* Pointed at: nothing goes away. */
    await page().locator('.toast:visible').last().hover();
    await sleep(7000);
    assert.strictEqual(await page().locator('.toast').count(), 8);
    await page().mouse.move(5, 5);
    await page().evaluate(() => document.activeElement.blur());
    await until(async () => (await page().locator('.toast').count()) === 2, 'information to go', 9000);
    now = await visible();
    assert.ok(now.every((t) => t.startsWith('⚠')), now.join());
    assert.strictEqual(await page().locator('.toast-more').count(), 0);
    /* An error is never pushed out of sight by information. */
    await page().evaluate(() => { for (let i = 0; i < 10; i++) toast(`Burst ${i}`, 'info'); });
    assert.deepStrictEqual((await visible()).map((t) => t[0]), ['⚠', '⚠', 'ⓘ']);
    /* Focus pauses as well. */
    await page().locator('.toast.info:visible button').focus();
    await sleep(7000);
    assert.strictEqual(await page().locator('.toast.info:visible').count(), 1);
    await page().keyboard.press('Enter');
    await clearToasts();
    await page().click('#transfer-clear');
  });

  await step('a menu taller than the window stays inside it and scrolls to the focused item', async () => {
    await size(900, 560);
    await page().evaluate(() => popupMenu(innerWidth - 5, innerHeight - 5, Array.from({ length: 60 }, (_, i) => ({ label: `Item ${i + 1}`, run: () => {} }))));
    const rect = (sel) => page().locator(sel).evaluate((n) => n.getBoundingClientRect().toJSON());
    const menu = await rect('#menu');
    assert.ok(menu.top >= 4 && menu.left >= 4 && menu.bottom <= 556 && menu.right <= 896, JSON.stringify(menu));
    await page().locator('#menu button').last().focus();
    const last = await rect('#menu button >> nth=59');
    assert.ok(last.top >= menu.top && last.bottom <= menu.bottom, JSON.stringify(last));
    await shot('v051-long-menu');
    await page().keyboard.press('Escape');
    await size(1280, 800);
  });

  const stub = http.createServer((req, res) => res.end(JSON.stringify([{ tag_name: 'dermaga-v9.9.9', draft: false, prerelease: true, body: 'Test', assets: [] }])));
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.DERMAGA_UPDATE_TEST = `http://127.0.0.1:${stub.address().port}`;
  try {
    await step('About: Include pre-releases; changing it drops what was found', async () => {
      const own = profileDir('p-v051-update');
      fs.writeFileSync(path.join(own, 'settings.json'), '{"updateCheck":false}');
      await app().evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
      await app().close();
      await launch(own);
      await page().click('#btn-settings');
      await page().locator('dialog nav').getByRole('button', { name: 'Updates', exact: true }).click();
      const early = page().getByLabel('Include pre-releases');
      const check = () => page().getByRole('button', { name: 'Check now', exact: true }).click();
      assert.strictEqual(await early.isChecked(), true);
      await check();
      await page().getByText('Version 9.9.9 is available').waitFor();
      await page().locator('#strip-update').waitFor();
      await early.uncheck();
      await until(async () => !(await page().locator('#strip-update').isVisible()), 'offer hidden');
      assert.match(await page().evaluate(() => window.dermaga.installUpdate().catch((e) => e.message)), /No update was found/);
      await check();
      await page().getByText('You have the newest version.').waitFor();
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8')).updatePrereleases, false);
      await shot('v051-about-channel');
      await dialogButton('Done').click();
    });
  } finally {
    delete process.env.DERMAGA_UPDATE_TEST;
    stub.closeAllConnections();
    stub.close();
  }
  await relaunch(profile);
};
