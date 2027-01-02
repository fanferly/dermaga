// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for what is said when work ends: the message, the lit rows and the note in the strip. */

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const profile = profileDir('p-notices');
  const here = path.join(profile, 'outbox');
  const back = path.join(profile, 'inbox');
  const there = path.join(server.home, 'notices');
  for (const dir of [here, back, there]) fs.mkdirSync(dir, { recursive: true });
  const many = ['a.txt', 'b.txt', 'c.txt'];
  for (const name of ['app.conf', ...many]) fs.writeFileSync(path.join(here, name), `invented ${name}\n`);
  /* A folder where the file would go: that upload cannot succeed. */
  fs.mkdirSync(path.join(there, 'locked'), { recursive: true });
  fs.writeFileSync(path.join(here, 'locked.txt'), 'x');
  server.own(there);
  fs.chmodSync(path.join(there, 'locked'), 0o500);
  fs.writeFileSync(path.join(profile, 'servers.json'), JSON.stringify({
    version: 1,
    folders: [],
    servers: [{ id: 's1', name: 'web-01', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key }],
  }));
  const toasts = () => page().locator('#toasts .toast:visible');
  const dismiss = () => page().evaluate(() => document.querySelectorAll('#toasts .dismiss').forEach((b) => b.click()));
  const upload = (names, dir = there) => page().evaluate(([from, n, to]) => Files.uploadFrom(from, n, to), [here, names, dir]);

  await step('notices: one message for a file, one for many, with the rows lit and a note in the strip', async () => {
    await relaunch(profile);
    await page().evaluate(() => Tabs.open('s1'));
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2000 }).then(() => dialogButton('Trust').click(), () => {});
    await page().waitForSelector('.tab.active.connected', { timeout: 20000 });
    await page().evaluate((d) => Files.open(d), there);
    await until(async () => (await page().inputValue('#path')) === there, 'the folder');
    await upload(['app.conf']);
    const one = toasts().filter({ hasText: 'app.conf uploaded to web-01' });
    await one.waitFor();
    assert.match(await one.innerText(), /^✓ app\.conf uploaded to web-01, \d\d:\d\d/);
    assert.strictEqual(await one.getAttribute('role'), 'status');
    assert.match(await page().locator('#strip-last').innerText(), /^app\.conf uploaded \d\d:\d\d$/);
    await page().locator('#panel .file.arrived', { hasText: 'app.conf' }).waitFor();
    assert.strictEqual(await page().locator('#panel .file.selected').count(), 0);
    await shot('n1-toast-uploaded');
    await until(async () => (await page().locator('#panel .file.arrived').count()) === 0, 'the light goes out');
    /* It goes by itself. */
    await until(async () => (await one.count()) === 0, 'gone', 8000);

    await upload(many);
    await toasts().filter({ hasText: '3 files uploaded to web-01' }).waitFor();
    await sleep(1000);
    assert.strictEqual(await toasts().count(), 1, 'one message for all');
    assert.strictEqual(await page().locator('#panel .file.arrived').count() <= 3, true);
    await dismiss();

    await page().evaluate(([dir, to]) => api.downloadLocal(Tabs.current().id, dir, ['a.txt', 'b.txt'], to), [there, back]);
    await toasts().filter({ hasText: `2 files downloaded to ${back}` }).waitFor();
    await dismiss();
  });

  await step('notices: a failure stays and leads to the transfers', async () => {
    await upload(['a.txt', 'locked.txt'], path.join(there, 'locked'));
    const failed = toasts().filter({ hasText: 'web-01' });
    await failed.waitFor();
    assert.match(await failed.innerText(), /2 files were not uploaded to web-01/);
    await sleep(6000);
    assert.strictEqual(await failed.count(), 1, 'stays until closed');
    assert.strictEqual(await failed.getAttribute('role'), 'alert');
    await shot('n2-toast-failed');
    await failed.getByRole('button', { name: 'Show' }).click();
    assert.strictEqual(await page().locator('#transfer-pane').isVisible(), true);
    await upload(['a.txt', 'b.txt'], path.join(there, 'locked'));
    await dismiss();
    await size(900, 640);
    await page().locator('#panel .file', { hasText: 'app.conf' }).click();
    /* Where the button no longer fits it waits in the menu. */
    if (!(await page().locator('#panel [data-act=delete]').isVisible())) {
      await page().locator('#panel [data-act=more]').click();
      await page().locator('#menu [role=menuitem]', { hasText: 'Delete' }).waitFor();
      await sleep(300);
    }
    await shot('n3-delete-narrow');
    await page().keyboard.press('Escape');
    await size(1280, 800);
    await shot('n4-delete-normal');
  });

  await step('notices: failed saves of one server are one message; Delete on This PC stands at the right', async () => {
    await dismiss();
    await page().evaluate(() => {
      const edit = (id, name, state) => ({ id, name, server: 'web-01', serverId: 's1', tabId: null, remotePath: `/x/${name}`, state, note: 'Permission denied', uploadedAt: null });
      const all = [edit('1', 'app.conf', 'not-uploaded'), edit('2', 'db.ini', 'uploading'), edit('3', 'site.css', 'uploading')];
      window.fail = (n) => {
        all[n].state = 'not-uploaded';
        Notices.edit(all[n], { ...all[n], state: 'uploading' }, all.filter((e) => e.state === 'not-uploaded'));
      };
      window.fail(0);
    });
    await toasts().filter({ hasText: 'app.conf was not uploaded to web-01: Permission denied' }).waitFor();
    await page().evaluate(() => { window.fail(1); window.fail(2); });
    assert.deepStrictEqual((await toasts().allInnerTexts()).map((t) => t.split('\n')[0]), ['⚠ 3 edited files were not uploaded to web-01']);
    await shot('n5-failed-saves');
    await dismiss();
    await page().evaluate(() => Tabs.openLocal());
    await page().waitForSelector('.tab.active.connected');
    const at = (act) => page().locator(`#localpanel [data-local=${act}]`).boundingBox();
    const bar = await page().locator('#localpanel .panel-tools').boundingBox();
    const [more, remove] = [await at('more'), await at('delete')];
    assert.ok(remove.x - (more.x + more.width) > 20 && bar.x + bar.width - (remove.x + remove.width) < 20, JSON.stringify({ bar, more, remove }));
    await shot('n6-this-pc-delete');
  });
};
