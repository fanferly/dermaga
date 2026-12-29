// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for section 12 of the design: WSL connections through the stand-in. */
const { makeWsl } = require('./wsl');

module.exports = async (ctx) => {
  const { step, shot, both, size, until, sleep, sha, assert, fs, path, work, openDialog, dialogButton, type, see, connected, profileDir, relaunch } = ctx;
  const fake = makeWsl();
  const profile = profileDir('p-wsl');
  const page = () => ctx.page;
  const app = () => ctx.app;
  const file = (name) => page().locator('#filelist .file', { has: page().locator('.label', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
  const row = (name) => page().locator('#tree .row.server', { has: page().locator('.label', { hasText: new RegExp(`^${name}$`) }) });
  const importMenu = async () => {
    await page().click('#btn-import');
    await page().getByRole('menuitem', { name: 'Export connections…' }).waitFor();
    return page().getByRole('menuitem', { name: 'WSL distributions' });
  };
  const barText = () => page().locator('.term-pane.active .term-status').innerText();
  const closeTabs = async () => {
    while (await page().locator('.tab').count()) {
      const n = await page().locator('.tab').count();
      await page().locator('.tab.active button').click();
      await page().waitForSelector('dialog[open]', { timeout: 800 }).then(() => dialogButton('Close tab').click(), () => {});
      await until(async () => (await page().locator('.tab').count()) < n, 'tab closed');
    }
    await until(() => !fake.folders().length && !fake.processes().length, `cleanup: ${fake.folders()} ${fake.processes()}`, 15000);
  };

  try {
    await step('WSL: without WSL (not Windows) the menu has no WSL entry', async () => {
      await relaunch(profile);
      assert.strictEqual(await (await importMenu()).count(), 0);
      await page().keyboard.press('Escape');
    });

    await step('WSL: distributions are listed without Docker and added as connections', async () => {
      process.env.DERMAGA_WSL = fake.exe;
      await relaunch(profile);
      fake.set([{ name: 'Ubuntu' }, { name: 'docker-desktop' }, { name: 'Debian', sshd: false }]);
      const item = await importMenu();
      await shot('w1-menu');
      await item.click();
      await page().waitForSelector('.import-list');
      const text = await page().locator('dialog[open]').innerText();
      assert.match(text, new RegExp(`Ubuntu\\s+${fake.user}@Ubuntu \\(WSL\\)`));
      assert.match(text, /2 of 2 selected\. Skipped: 1\. WSL connections need no password\./);
      assert.ok(!text.includes('docker'));
      await shot('w2-import');
      await dialogButton('Import').click();
      await page().getByText('Imported 2 servers.').waitFor();
      assert.strictEqual(await row('Ubuntu').locator('.kind').innerText(), 'WSL');
      const saved = JSON.parse(fs.readFileSync(path.join(profile, 'servers.json'), 'utf8')).servers;
      assert.deepStrictEqual(saved.map((s) => [s.kind, s.distro, s.username, s.host]).sort(), [['wsl', 'Debian', fake.user, undefined], ['wsl', 'Ubuntu', fake.user, undefined]]);
      await (await importMenu()).click();
      await page().waitForSelector('.import-list');
      assert.match(await page().locator('dialog[open]').innerText(), /0 of 2 selected[\s\S]*Already saved/);
      await dialogButton('Cancel').click();
    });

    await step('WSL: double click opens terminal and files with no questions; Follow', async () => {
      fs.writeFileSync(path.join(fake.home, 'hello.txt'), 'from wsl\n');
      fs.mkdirSync(path.join(fake.home, 'project'));
      fake.own(fake.home);
      await row('Ubuntu').dblclick();
      await connected();
      await see('$');
      assert.strictEqual(await page().locator('dialog[open]').count(), 0);
      await file('hello.txt').waitFor();
      assert.strictEqual(await page().inputValue('#path'), fake.home);
      /* The first reading of the folder is taken shortly after connecting and is only remembered. */
      await sleep(1000);
      await type('clear; echo "D=$WSL_DISTRO_NAME=" "U=$(id -un)="');
      await see(`D=Ubuntu= U=${fake.user}=`);
      await type('cd project');
      await until(async () => (await page().inputValue('#path')) === `${fake.home}/project`, 'follow');
      await type('cd; clear; ls');
      await until(async () => (await page().inputValue('#path')) === fake.home, 'follow home');
      await both('w3-connected');
    });

    await step('WSL: upload, download, edit a file, duplicate and move', async () => {
      const up = path.join(work, 'wsl-up.txt');
      fs.writeFileSync(up, 'from windows\n');
      await openDialog([up]);
      await page().click('[data-act=upload]');
      await page().getByRole('menuitem', { name: 'Upload files…' }).click();
      await file('wsl-up.txt').waitFor();
      const down = profileDir('wsl-down');
      await openDialog([down]);
      await file('hello.txt').click();
      await page().click('[data-act=download]');
      await until(() => fs.existsSync(path.join(down, 'hello.txt')) && sha(path.join(down, 'hello.txt')) === sha(path.join(fake.home, 'hello.txt')), 'download');

      const log = path.join(work, 'wsl-editor.log');
      const editor = path.join(work, 'wsl-editor.sh');
      fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\n`, { mode: 0o755 });
      await openDialog([editor]);
      await file('hello.txt').click({ button: 'right' });
      await page().getByRole('menuitem', { name: /^Edit with/ }).click();
      await page().getByRole('menuitem', { name: 'Choose program…' }).click();
      await until(() => fs.existsSync(log), 'editor started');
      const copy = fs.readFileSync(log, 'utf8').trim();
      fs.writeFileSync(copy, 'changed on windows\n');
      await until(() => fs.readFileSync(path.join(fake.home, 'hello.txt'), 'utf8') === 'changed on windows\n', 'edit uploaded');
      await page().evaluate(() => Activity.show('editing'));
      await page().locator('.edit-row .state', { hasText: 'Uploaded' }).waitFor();
      await shot('w4-editing');
      const meta = fs.readdirSync(path.join(profile, 'edit')).map((d) => JSON.parse(fs.readFileSync(path.join(profile, 'edit', d, 'meta.json'), 'utf8')));
      assert.deepStrictEqual([meta[0].target.kind, meta[0].target.distro, meta[0].target.username, meta[0].target.host], ['wsl', 'Ubuntu', fake.user, undefined]);
      await page().getByRole('button', { name: 'Stop editing' }).click();
      await page().locator('#editing').waitFor({ state: 'hidden' });
      await page().evaluate(() => Activity.close());

      await file('wsl-up.txt').click();
      await page().keyboard.press('Shift+F5');
      await page().locator('dialog[open] input').fill(`${fake.home}/copy.txt`);
      await page().keyboard.press('Enter');
      await file('copy.txt').waitFor();
      await file('copy.txt').click();
      await page().keyboard.press('Shift+F6');
      await page().locator('dialog[open] input').fill(`${fake.home}/project`);
      await page().keyboard.press('Enter');
      await until(() => fs.existsSync(path.join(fake.home, 'project', 'copy.txt')), 'moved');
    });

    await step('WSL: reconnect after exit; closing the tab leaves nothing behind', async () => {
      await type('exit');
      await page().waitForSelector('.tab.active.closed');
      await until(() => !fake.folders().length && !fake.processes().length, 'cleanup after exit', 15000);
      await page().locator('.term-pane.active').getByRole('button', { name: 'Reconnect' }).click();
      await connected();
      await type('clear; echo again=$((6*7))');
      await see('again=42');
      assert.strictEqual(fake.folders().length, 1);
      await closeTabs();
    });

    await step('WSL: edit a connection', async () => {
      await row('Ubuntu').click({ button: 'right' });
      await page().getByRole('menuitem', { name: 'Edit…' }).click();
      const dialog = page().locator('dialog[open]');
      assert.strictEqual(await dialog.getByLabel('Distribution').inputValue(), 'Ubuntu');
      assert.strictEqual(await dialog.getByLabel('Host').count(), 0);
      await dialog.getByLabel('Distribution').fill('--exec');
      await dialogButton('Save').click();
      await page().getByText('Distribution name is not valid').waitFor();
      await dialog.getByLabel('Distribution').fill('Ubuntu');
      await dialog.getByLabel('Start folder').fill(`${fake.home}/project`);
      await shot('w5-edit');
      await dialogButton('Save').click();
      await row('Ubuntu').dblclick();
      await connected();
      await until(async () => (await page().inputValue('#path')) === `${fake.home}/project`, 'start folder');
      await closeTabs();
    });

    await step('WSL: missing openssh-server, Cancel changes nothing', async () => {
      await row('Debian').dblclick();
      await page().waitForSelector('dialog >> text=Install openssh-server?');
      const text = await page().locator('dialog[open]').innerText();
      for (const part of ['openssh-server', 'internet connection', 'switched off again afterwards, only if it was not there before']) assert.ok(text.includes(part), part);
      await both('w6-install-ask');
      await page().keyboard.press('Enter');
      await page().waitForSelector('.tab.active.closed');
      assert.match(await barText(), /openssh-server is not installed in "Debian"\. Nothing was changed\./);
      assert.strictEqual(fake.calls(), '');
      await closeTabs();
    });

    await step('WSL: failed installation is shown with its output', async () => {
      fake.apt('fail');
      await row('Debian').dblclick();
      await dialogButton('Install').click();
      await page().waitForSelector('.tab.active.error');
      assert.match(await barText(), /Installing openssh-server failed \(code 100\)\. E: Unable to locate package/);
      await see('E: Unable to locate package openssh-server');
      await shot('w7-install-failed');
      await closeTabs();
    });

    await step('WSL: Install shows progress, warns when the tab is closed meanwhile, then connects', async () => {
      fake.apt('slow');
      await row('Debian').dblclick();
      await dialogButton('Install').click();
      await see('Reading package lists');
      assert.match(await barText(), /Installing openssh-server in Debian…/);
      assert.ok(!(await page().locator('.term-pane.active .term-status button').isVisible()));
      await shot('w8-installing');
      await page().locator('.tab.active button').click();
      assert.match(await page().locator('dialog[open]').innerText(), /still being installed/);
      await dialogButton('Cancel').click();
      await connected();
      await see('openssh-server is installed.');
      await see('$');
      assert.ok(!(await page().locator('.term-pane.active .term-status').isVisible()));
      await shot('w9-installed');
      await closeTabs();
    });

    await step('WSL: clear errors for a missing distribution, no WSL and a changed host key', async () => {
      const errorFor = async (name, pattern, shotName) => {
        await row(name).dblclick();
        await page().waitForSelector('.tab.active.error', { timeout: 20000 });
        assert.match(await barText(), pattern);
        if (shotName) await shot(shotName);
        await closeTabs();
      };
      fake.set([{ name: 'Debian' }]);
      await errorFor('Ubuntu', /The WSL distribution "Ubuntu" no longer exists\./, 'w10-missing');
      fake.flag('not-installed');
      await errorFor('Debian', /not installed/);
      await (await importMenu()).click();
      await page().locator('.toast', { hasText: 'Windows Subsystem for Linux is not installed' }).waitFor();
      await shot('w11-not-installed');
      await page().evaluate(() => document.querySelector('#toasts').replaceChildren());
      fake.flag('not-installed', false);
      fake.flag('tamper');
      await errorFor('Debian', /host key does not match/);
      fake.flag('tamper', false);
      assert.ok(!fs.existsSync(path.join(profile, 'known_hosts.json')));
    });

    await step('WSL: export carries kind and distribution and can be imported again', async () => {
      const out = path.join(work, 'wsl-connections.json');
      await app().evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, out);
      await page().click('#btn-import');
      await page().getByRole('menuitem', { name: 'Export connections…' }).click();
      await dialogButton('Export…').click();
      await page().getByText('Exported 2 servers.').waitFor();
      const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepStrictEqual(saved.servers.map((s) => [s.kind, s.distro]).sort(), [['wsl', 'Debian'], ['wsl', 'Ubuntu']]);
      saved.servers.push({ kind: 'wsl', distro: '--exec', name: 'bad' });
      fs.writeFileSync(out, JSON.stringify(saved));
      await openDialog([out]);
      await page().click('#btn-import');
      await page().getByRole('menuitem', { name: 'Dermaga file…' }).click();
      await page().waitForSelector('.import-list');
      assert.match(await page().locator('dialog[open]').innerText(), /0 of 2 selected\. Skipped: 1\./);
      await dialogButton('Cancel').click();
    });

    await step('WSL: quitting the app with a session open leaves nothing behind', async () => {
      await row('Debian').dblclick();
      await connected();
      await see('$');
      assert.strictEqual(fake.folders().length, 1);
      await relaunch(profile);
      await until(() => !fake.folders().length && !fake.processes().length, `cleanup: ${fake.folders()} ${fake.processes()}`, 15000);
    });
  } finally {
    delete process.env.DERMAGA_WSL;
    fake.destroy();
  }
};
