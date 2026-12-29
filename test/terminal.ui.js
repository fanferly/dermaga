// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for section 19 of the design: terminals on this computer. */
const { execFileSync } = require('child_process');
const { makeWsl } = require('./wsl');

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, type, terminalText, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-local');
  const folder = path.join(work, 'local terminals');
  const odd = path.join(folder, "it's $HOME `x` & co");
  fs.mkdirSync(odd, { recursive: true });
  const running = (pattern) => { try { return execFileSync('pgrep', ['-f', pattern]).toString().trim().split('\n'); } catch { return []; } };
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const tabs = () => page().locator('.tab');
  const panelPath = () => page().inputValue('#local-path');
  const localRow = (name) => page().locator(`#locallist .file[title="${name.replace(/(["\\])/g, '\\$1')}"]`);
  const shown = (selector) => page().locator(selector).isVisible();
  const goTo = async (dir) => {
    await page().click('#local-path ~ .edit-path');
    await page().fill('#local-path', dir);
    await page().press('#local-path', 'Enter');
    await until(async () => (await panelPath()) === dir, dir);
  };
  const newMenu = async () => {
    await page().click('#btn-new');
    await page().waitForSelector('#menu');
    return page().getByRole('menuitem').allInnerTexts();
  };
  const closeTab = async (answer) => {
    const before = await tabs().count();
    await page().locator('.tab.active button').click();
    if (answer) await dialogButton(answer).click();
    if (answer !== 'Cancel') await until(async () => (await tabs().count()) === before - 1, 'the tab to close');
  };
  const started = () => page().waitForSelector('.tab.active.connected');

  await step('local terminals: offered with no server saved, in the "+" menu with its shortcut', async () => {
    await relaunch(profile);
    await page().getByRole('button', { name: 'Open a local terminal' }).waitFor();
    assert.strictEqual(await page().getByRole('button', { name: 'Import from MTPuTTY' }).count(), 1);
    await shot('t01-empty-1280');
    const items = await newMenu();
    assert.deepStrictEqual(items.map((t) => t.replace(/\s+/g, ' ').trim()), ['bash Ctrl+Shift+T', 'Add server…', 'Pin This PC to the sidebar']);
    await shot('t02-menu');
    await page().keyboard.press('Escape');
    assert.strictEqual(await page().locator('#menu').count(), 0);
  });

  await step('local terminals: Ctrl+Shift+T opens one with This PC in the server panel\'s place', async () => {
    await page().keyboard.press('Control+Shift+T');
    await started();
    await type('echo "term=$TERM/$COLORTERM sum=$((6*7))"');
    await see('term=xterm-256color/truecolor sum=42');
    /* Nothing of the program itself is handed to the shell. */
    await type('echo "left=$(env | grep -c -E "^(ELECTRON_|DERMAGA_|CHROME_DESKTOP=|APPDIR=)")"');
    await see('left=0');
    assert.ok(await shown('#localpanel'));
    assert.ok(!(await shown('#panel')), 'the server panel is shown for a local tab');
    assert.ok(await shown('[data-local=follow]'), 'follow');
    await page().click('[data-local=more]');
    for (const name of ['Open in terminal', 'Collapse files']) assert.ok(await page().getByRole('menuitem', { name }).count(), name);
    await page().keyboard.press('Escape');
    assert.ok(!(await shown('[data-local=upload]')), 'there is nothing to upload to');
    assert.match(await page().locator('.tab.active').getAttribute('title'), /bash \(Running\)/);
    assert.strictEqual(settings().lastShell, 'login');
    await shot('t03-local-1280');
    await size(900, 560);
    await shot('t04-local-min');
    const oneRow = async () => {
      const tops = await page().locator('#localpanel .panel-tools > *:visible').evaluateAll((list) => list.map((n) => Math.round(n.getBoundingClientRect().top + n.getBoundingClientRect().height / 2)));
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `the toolbar of This PC wraps: ${tops}`);
    };
    await oneRow();
    /* As on Windows, with the list of drives, in the narrowest panel. */
    await page().evaluate(() => {
      const drive = document.querySelector('#local-drive');
      drive.append(new Option('C:\\', 'C:\\'));
      drive.hidden = false;
      document.documentElement.style.setProperty('--panel', '280px');
    });
    await oneRow();
    await shot('t04-local-280-drives');
    await page().evaluate(() => {
      const drive = document.querySelector('#local-drive');
      drive.replaceChildren();
      drive.hidden = true;
      App.relayout();
    });
    const terminal = await page().locator('#terminals').boundingBox();
    const panel = await page().locator('#localpanel').boundingBox();
    assert.ok(terminal.width >= 200 && panel.x >= terminal.x + terminal.width - 1 && panel.x + panel.width <= 901, JSON.stringify([terminal, panel]));
    await page().click('#btn-new');
    await page().waitForSelector('#menu');
    await shot('t05-menu-min');
    await page().keyboard.press('Escape');
    await size(1280, 800);
  });

  await step('local terminals: This PC follows the folder of the terminal', async () => {
    await type(`cd '${folder}'`);
    await until(async () => (await panelPath()) === folder, `the panel to follow (${await panelPath()})`);
    await localRow(path.basename(odd)).waitFor();
  });

  await step('local terminals: "Open in terminal" quotes the folder', async () => {
    await page().click('[data-local=follow]');
    await type('cd /');
    await localRow(path.basename(odd)).click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Open in terminal' }).click();
    await sleep(300);
    await type('pwd');
    await see(`${odd}`);
    await page().click('[data-local=follow]');
    await type('cd /usr/share');
    await until(async () => (await panelPath()) === '/usr/share', 'the panel to follow again');
  });

  await step('local terminals: a paste of several lines asks first', async () => {
    /* A shell that marks pastes as such runs nothing by itself, so it is told not to. */
    await type('bind "set enable-bracketed-paste off"; clear');
    await sleep(300);
    await app().evaluate(({ clipboard }) => clipboard.writeText('echo one-$((1))\necho two-$((2))\n'));
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.press('Control+Shift+V');
    await page().waitForSelector('dialog >> text=Paste 2 lines?');
    assert.ok(!(await terminalText()).includes('one-1'));
    await dialogButton('Cancel').click();
  });

  await step('local terminals: an ended shell can be restarted', async () => {
    await type('exit 3');
    await page().waitForSelector('.term-pane.active .term-status >> text=Process ended (exit 3)');
    assert.match(await page().locator('.tab.active').getAttribute('title'), /\(Ended\)/);
    await shot('t06-ended');
    await page().locator('.term-pane.active').getByRole('button', { name: 'Restart' }).click();
    await started();
    await type('echo again-$((2+3))');
    await see('again-5');
  });

  await step('local terminals: closing asks only while a program runs, and ends it', async () => {
    await type('sleep 4321 & echo started-$((1+1))');
    await see('started-2');
    await closeTab('Cancel');
    assert.strictEqual(await tabs().count(), 1);
    assert.strictEqual(running('^sleep 4321$').length, 1);
    await page().locator('.tab.active button').click();
    assert.match(await page().locator('dialog[open]').innerText(), /A program is still running in this terminal/);
    await shot('t07-close');
    await dialogButton('Close tab').click();
    await until(async () => (await tabs().count()) === 0, 'the tab to close');
    await until(() => running('^sleep 4321$').length === 0, 'the program to end');
    await page().keyboard.press('Control+Shift+T');
    await started();
    await type('echo idle-$((4+4))');
    await see('idle-8');
    await closeTab();
    assert.strictEqual(await page().locator('dialog[open]').count(), 0);
  });

  await step('local terminals: This PC can be pinned to the sidebar', async () => {
    await newMenu();
    await page().getByRole('menuitem', { name: 'Pin This PC to the sidebar' }).click();
    const row = page().locator('#tree .row.pinned');
    await row.waitFor();
    await shot('t08-pinned');
    await row.dblclick();
    await started();
    await closeTab();
    await row.click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Unpin from the sidebar' }).click();
    await until(async () => (await row.count()) === 0, 'the row to go');
    assert.strictEqual(settings().pinLocal, false);
    await newMenu();
    await page().getByRole('menuitem', { name: 'Add server…' }).click();
    await page().locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  });

  await step('local terminals: beside a server tab, each with its own panels; Collapse works', async () => {
    await page().evaluate((s) => window.dermaga.saveServer(s), { name: 'Example server', host: '127.0.0.1', port: server.port, username: server.user });
    await relaunch(profile);
    await page().dblclick('#tree .row.server >> nth=0');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2500 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await page().keyboard.press('Control+Shift+T');
    await until(async () => (await tabs().count()) === 2, 'two tabs');
    await started();
    assert.ok(await shown('#localpanel') && !(await shown('#panel')));
    await page().click('[data-local=more]');
    await page().getByRole('menuitem', { name: 'Collapse files' }).click();
    await until(async () => !(await shown('#localpanel')), 'the panel to collapse');
    await page().keyboard.press('Control+Shift+E');
    await until(() => shown('#localpanel'), 'the panel to return');
    await tabs().nth(0).click();
    await until(() => shown('#panel'), 'the server panel');
    assert.ok(!(await shown('#localpanel')));
    await tabs().nth(1).click();
    await until(async () => (await shown('#localpanel')) && !(await shown('#panel')), 'This PC again');
    await shot('t09-two-tabs');
  });

  await step('Linux: passwords are kept only with a real keyring; no PuTTY or WSL menus', async () => {
    const offered = (backend) => app().evaluate(({ safeStorage }, name) => {
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.getSelectedStorageBackend = () => name;
    }, backend).then(() => page().evaluate(() => window.dermaga.secretsAvailable()));
    assert.deepStrictEqual([await offered('basic_text'), await offered('unknown'), await offered('gnome_libsecret'), await offered('kwallet6')], [false, false, true, true]);
    await page().click('#btn-import');
    const items = (await page().getByRole('menuitem').allInnerTexts()).join('\n');
    assert.match(items, /MTPuTTY/);
    assert.ok(!/From PuTTY|WSL/.test(items), items);
    await page().keyboard.press('Escape');
  });

  await step('local terminals: a crash of the window leaves no program behind', async () => {
    await type('sleep 4322 & echo started-$((1+1))');
    await see('started-2');
    await app().evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    await until(() => running('^sleep 4322$').length === 0, 'the program to end');
  });

  await step('local terminals: quitting asks while a program runs, then leaves none', async () => {
    await app().evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await app().close().catch(() => {});
    await ctx.launch(profile);
    await size(1280, 800);
    await page().keyboard.press('Control+Shift+T');
    await started();
    await type('nohup sleep 4323 >/dev/null 2>&1 & echo started-$((1+1))');
    await see('started-2');
    await app().evaluate(({ dialog, BrowserWindow }) => {
      global.asked = [];
      dialog.showMessageBox = async (w, o) => { global.asked.push(o.detail); return { response: 1 }; };
      BrowserWindow.getAllWindows()[0].close();
    });
    await until(async () => (await app().evaluate(() => global.asked.length)) === 1, 'the question');
    assert.match(await app().evaluate(() => global.asked[0]), /Programs are still running in local terminals/);
    assert.strictEqual(running('^sleep 4323$').length, 1);
    await app().evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await app().close();
    await until(() => running('^sleep 4323$').length === 0, 'the program to end');
  });

  const fake = makeWsl();
  try {
    await step('local terminals: each WSL distribution is offered and started by its name (stand-in)', async () => {
      process.env.DERMAGA_WSL = fake.exe;
      fake.set([{ name: 'Ubuntu' }, { name: 'docker-desktop' }]);
      await ctx.launch(profile);
      await size(1280, 800);
      const items = await newMenu();
      assert.ok(items.some((t) => t.trim() === 'WSL: Ubuntu'), items.join());
      assert.ok(!items.join().includes('docker'), items.join());
      await page().getByRole('menuitem', { name: 'WSL: Ubuntu' }).click();
      await started();
      await type('echo "in $WSL_DISTRO_NAME"');
      await see('in Ubuntu');
      assert.match(fake.log(), /-d Ubuntu --cd '?\\?~'?/);
      assert.strictEqual(settings().lastShell, 'wsl:Ubuntu');
      await page().locator('.tab.active button').click();
      assert.match(await page().locator('dialog[open]').innerText(), /Programs inside the distribution cannot be checked/);
      await dialogButton('Close tab').click();
      await until(async () => (await tabs().count()) === 0, 'the tab to close');
      await until(() => !fake.processes().length, `the shell to end: ${fake.processes()}`);
    });
  } finally {
    delete process.env.DERMAGA_WSL;
    fake.destroy();
  }
  await relaunch(profileDir('p-local-end'));
};
