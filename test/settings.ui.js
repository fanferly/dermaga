// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the Settings window. */

module.exports = async (ctx) => {
  const { step, shot, size, until, assert, fs, path, server, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-settings');
  const json = (name) => JSON.parse(fs.readFileSync(path.join(profile, name), 'utf8'));
  const settings = () => json('settings.json');
  const dialog = () => page().locator('dialog.settings');
  const section = (name) => dialog().locator('nav').getByRole('button', { name, exact: true }).click();
  const box = (name) => dialog().getByRole('checkbox', { name, exact: true });
  const list = (name) => dialog().getByRole('combobox', { name, exact: true });
  const done = () => dialogButton('Done').click();
  const connected = () => page().waitForSelector('.tab.active.connected', { timeout: 20000 });

  await step('settings: Ctrl+comma opens it, the sections switch, Escape closes it', async () => {
    fs.writeFileSync(path.join(profile, 'settings.json'), '{"updateCheck":false,"networkKeys":["\\\\\\\\nas\\\\keys\\\\one.pem","\\\\\\\\nas\\\\keys\\\\two.pem"]}');
    await relaunch(profile);
    await page().keyboard.press('Control+Comma');
    await dialog().waitFor();
    assert.deepStrictEqual(await dialog().locator('nav button').allInnerTexts(), ['Terminal', 'Files and editor', 'Transfers', 'Security', 'Updates', 'About']);
    assert.strictEqual(await dialog().locator('nav button[aria-pressed=true]').innerText(), 'Terminal');
    const r = await dialog().evaluate((n) => [n.offsetWidth, n.offsetHeight, n.querySelector('nav').offsetWidth]);
    assert.deepStrictEqual(r.slice(0, 2), [960, 584]);
    await shot('s01-terminal-1280');
    await page().keyboard.press('Control+Comma');
    assert.strictEqual(await page().locator('dialog').count(), 1);
    await page().keyboard.press('Escape');
    await dialog().waitFor({ state: 'detached' });
  });

  await step('settings: every change is saved at once and takes effect', async () => {
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'web', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    await page().dblclick('#tree .row.server');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 4000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await page().click('#btn-settings');
    await list('Text size').selectOption('18');
    await until(() => settings().fontSize === 18, 'text size');
    assert.strictEqual(await page().evaluate(() => Tabs.current().term.options.fontSize), 18);
    const shells = await list('Default local terminal').locator('option').evaluateAll((o) => o.map((x) => [x.value, x.textContent]));
    assert.deepStrictEqual(shells[0], ['', 'Last used']);
    const chosen = shells.at(-1)[0];
    await list('Default local terminal').selectOption(chosen);
    await until(() => settings().defaultShell === chosen, 'shell');
    assert.strictEqual(await page().evaluate(async () => (await window.dermaga.localShells()).default), chosen);
    await box('Show group colors on tabs').uncheck();
    await until(() => settings().tabColors === false, 'tab colours');

    await section('Files and editor');
    await shot('s02-files-1280');
    await box('Follow the terminal').uncheck();
    await until(() => settings().followTerminal === false, 'follow');
    assert.strictEqual(await page().locator('[data-act=follow]').getAttribute('aria-pressed'), 'false');
    await box('Show hidden files').check();
    await until(() => settings().showHidden && settings().localShowHidden, 'hidden files');
    await page().locator('#filelist .file', { hasText: '.bashrc' }).waitFor({ state: 'attached' });
    await box('Keep file dates when copying').uncheck();
    await until(() => settings().keepDates === false, 'file dates');
    assert.match(await list('Editor').locator('option').first().innerText(), /Automatic/);

    await section('Transfers');
    await shot('s03-transfers-1280');
    assert.strictEqual(await list('Files at the same time').inputValue(), '2');
    await list('Files at the same time').selectOption('4');
    await box('Tell me when a long transfer ends').uncheck();
    await until(() => settings().concurrency === 4 && settings().notifyTransfers === false, 'transfers');
    await done();
    await page().click('#btn-settings');
    assert.strictEqual(await dialog().locator('nav button[aria-pressed=true]').innerText(), 'Transfers');
    await done();
  });

  await step('settings: a trusted key and an allowed key file are removed only after asking, one at a time', async () => {
    const other = 'other.example:2222';
    const before = json('known_hosts.json');
    const mine = Object.keys(before)[0];
    /* A second entry, written as the app would, then read again by a new start. */
    fs.writeFileSync(path.join(profile, 'known_hosts.json'), JSON.stringify({ ...before, [other]: { type: 'ssh-rsa', fingerprint: 'SHA256:inventedFingerprint' } }));
    await app().evaluate(({ dialog: d }) => { d.showMessageBox = async () => ({ response: 0 }); });
    await relaunch(profile);
    await page().click('#btn-settings');
    await section('Security');
    const rows = () => dialog().locator('.trusted tbody tr');
    await until(async () => (await rows().count()) === 2, 'two keys');
    assert.strictEqual(await dialog().locator('.netkeys li').count(), 2);
    await shot('s04-security-1280');
    const remove = dialog().getByRole('button', { name: `Remove the key of ${other}…`, exact: true });
    await remove.click();
    await dialogButton('Cancel').click();
    assert.ok(Object.hasOwn(json('known_hosts.json'), other));
    /* A fingerprint that is not the stored one removes nothing. */
    assert.strictEqual(await page().evaluate((s) => window.dermaga.removeHostKey(s, 'SHA256:something-else'), mine), false);
    assert.strictEqual(await page().evaluate(() => window.dermaga.removeHostKey('__proto__', 'SHA256:x')), false);
    await remove.click();
    await dialogButton('Remove').click();
    await until(() => !Object.hasOwn(json('known_hosts.json'), other), 'removed');
    assert.deepStrictEqual(Object.keys(json('known_hosts.json')), [mine]);
    await until(async () => (await rows().count()) === 1, 'one row');
    await page().evaluate(() => window.dermaga.removeNetworkKey('\\\\nas\\keys'));
    assert.strictEqual(settings().networkKeys.length, 2);
    await dialog().locator('.netkeys li').first().getByRole('button').click();
    await dialogButton('Remove').click();
    await until(() => settings().networkKeys.length === 1, 'key file removed');
    assert.ok(settings().networkKeys[0].endsWith('two.pem'));
    /* The window cannot add one. */
    await page().evaluate(() => window.dermaga.setSettings({ networkKeys: ['\\\\evil\\share\\key'] }));
    assert.strictEqual(settings().networkKeys.length, 1);
    await done();
  });

  await step('settings: Updates and About', async () => {
    await page().click('#btn-settings');
    await section('Updates');
    assert.match(await dialog().innerText(), /You have version 0\.6\.0\s+Not checked yet/);
    assert.strictEqual(await box('Check for updates automatically').isChecked(), false);
    await shot('s05-updates-1280');
    await section('About');
    assert.match(await dialog().innerText(), /Dermaga 0\.6\.0\s+by Lumiera\s+Copyright \(C\) 2026 Lumiera \(fanferly\)\s+Free software under GPL-3\.0-or-later, with no warranty/);
    await app().evaluate(({ shell }) => { global.opened = []; shell.openExternal = async (url) => { global.opened.push(url); }; });
    await dialog().getByRole('button', { name: "What's new" }).click();
    await until(async () => (await app().evaluate(() => global.opened.length)) === 1, 'opened');
    assert.match((await app().evaluate(() => global.opened))[0], /\/releases\/tag\/dermaga-v0\.6\.0$/);
    await dialog().getByRole('button', { name: 'Copy startup times' }).waitFor();
    await shot('s06-about-1280');
    await size(900, 560);
    const fits = await dialog().evaluate((n) => { const r = n.getBoundingClientRect(); const d = n.querySelector('.modal-buttons').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && d.bottom <= r.bottom + 1; });
    assert.ok(fits);
    await shot('s07-about-min');
    await section('Security');
    await shot('s08-security-min');
    await done();
    await size(1280, 800);
  });
};
