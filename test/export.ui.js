// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for choosing what an export holds. */

module.exports = async (ctx) => {
  const { step, shot, until, assert, fs, path, work, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-export');
  const target = path.join(work, 'chosen.json');
  const written = () => JSON.parse(fs.readFileSync(target, 'utf8'));
  const list = () => page().locator('.export-list');
  const box = (name) => list().getByRole('checkbox', { name, exact: true });
  const radio = (name) => page().getByRole('radio', { name, exact: true });
  const about = () => page().locator('dialog .modal-body > p').first().innerText();
  const open = async () => {
    await page().click('#btn-import');
    await page().getByRole('menuitem', { name: 'Export connections…' }).click();
  };

  await step('export: all servers, or the ones ticked, by server and by group', async () => {
    fs.writeFileSync(path.join(profile, 'settings.json'), '{"updateCheck":false}');
    await relaunch(profile);
    await page().evaluate(async () => {
      const save = (name, folderId) => window.dermaga.saveServer({ name, host: `${name}.example`, username: 'demo', auth: 'password', folderId });
      const work = await window.dermaga.saveFolder({ name: 'Work' });
      const inner = await window.dermaga.saveFolder({ name: 'Databases', parentId: work.id });
      await window.dermaga.saveFolder({ name: 'Empty' });
      await save('web-01', work.id);
      await save('db-01', inner.id);
      await save('nas', null);
      await Sidebar.reload();
    });
    await app().evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, target);
    await open();
    assert.ok(await radio('All servers').isChecked());
    assert.strictEqual(await list().locator('input').count(), 0);
    await radio('Selected servers').check();
    assert.deepStrictEqual(await list().locator('label').allInnerTexts(), ['Work', 'web-01', 'Databases', 'db-01', 'nas']);
    await dialogButton('Export…').click();
    await page().getByText('Tick at least one server.').waitFor();
    await box('Work').check();
    assert.ok(await box('web-01').isChecked() && await box('db-01').isChecked() && await box('Databases').isChecked() && !(await box('nas').isChecked()));
    await box('web-01').uncheck();
    assert.strictEqual(await box('Work').evaluate((n) => n.indeterminate), true);
    await box('nas').check();
    assert.match(await about(), /the 2 selected servers and their groups/);
    await shot('e01-export-selected');
    await dialogButton('Export…').click();
    await until(() => fs.existsSync(target), 'written');
    assert.deepStrictEqual([written().servers.map((s) => s.name).sort(), written().folders.map((f) => f.name).sort()], [['db-01', 'nas'], ['Databases', 'Work']]);
    fs.rmSync(target);
    await open();
    await dialogButton('Export…').click();
    await until(() => fs.existsSync(target), 'everything');
    assert.deepStrictEqual([written().servers.length, written().folders.length], [3, 3]);
  });
};
