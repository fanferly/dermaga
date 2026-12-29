// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the two file panels: head, toolbar, path, columns, files and their dialogs. */
module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, see, connected, profileDir, relaunch, dialogButton } = ctx;
  const profile = profileDir('p-panels');
  const pc = profileDir('pc-panels');
  const remote = path.join(server.home, 'panels');
  const page = () => ctx.page;
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const put = (root, name, content = 'x') => {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };
  const deep = 'deep/a-rather-long-folder-name/another-long-folder-name/yet-another-long-folder-name/releases/current';
  fs.mkdirSync(remote);
  put(remote, 'server.js', 'const a = 1;\n'.repeat(100));
  put(remote, 'deploy.sh', '#!/bin/sh\n');
  put(remote, 'assets/logo.svg');
  put(remote, 'config/app.conf');
  put(remote, `${deep}/here.txt`);
  put(remote, '.hidden');
  server.own(remote);
  put(pc, 'server.js', 'a');
  put(pc, 'report_orders_of_the_whole_year_2026_final.csv', 'a,b\n');
  put(pc, 'assets/x');
  fs.writeFileSync(path.join(profile, 'servers.json'), JSON.stringify({
    version: 1,
    folders: [{ id: 'g1', name: 'Production', parentId: null, color: 'orange' }],
    servers: [{ id: 's1', name: 'web-01', host: '127.0.0.1', port: server.port, username: server.user, auth: 'password', folderId: 'g1' }],
  }));

  const exact = (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( ↪)?$`);
  const remoteRow = (name) => page().locator('#filelist .file', { has: page().locator('.label', { hasText: exact(name) }) });
  const localRow = (name) => page().locator('#locallist .file', { has: page().locator('.label', { hasText: exact(name) }) });
  const goto = async (box, dir) => {
    await page().click(`${box} ~ .edit-path`);
    await page().fill(box, dir);
    await page().press(box, 'Enter');
    await until(async () => (await page().inputValue(box)) === dir, dir);
  };
  const names = (selector) => page().locator(selector).evaluateAll((list) => list.map((b) => b.getAttribute('aria-label')));
  const oneRow = async () => {
    const rows = await page().evaluate(() => [...document.querySelectorAll('.panel-tools')].filter((t) => t.getClientRects().length).map((t) => {
      const shown = [...t.children].filter((n) => n.getClientRects().length).map((n) => n.getBoundingClientRect());
      return { lines: new Set(shown.map((r) => Math.round(r.top + r.height / 2))).size, out: shown.filter((r) => r.right > t.getBoundingClientRect().right + 0.5).length };
    }));
    for (const r of rows) assert.deepStrictEqual(r, { lines: 1, out: 0 });
  };
  const signIn = async () => {
    await page().dblclick('#tree .row.server >> nth=0');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2500 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await see('$');
  };

  await step('panels: heads say whose files they are, with the group in its colour', async () => {
    await relaunch(profile);
    await size(1440, 900);
    await signIn();
    await goto('#path', remote);
    await remoteRow('server.js').waitFor();
    await page().click('#panel [data-act=local]');
    await goto('#local-path', pc);
    await localRow('server.js').waitFor();
    const head = (panel) => page().locator(`${panel} .panel-head`).innerText();
    assert.match(await head('#panel'), new RegExp(`web-01\\s+${server.user}@127\\.0\\.0\\.1:${server.port}\\s+Production`));
    assert.strictEqual(await page().locator('#panel .status-dot').getAttribute('aria-label'), 'Connected');
    assert.strictEqual(await page().locator('#panel .head-group').getAttribute('data-color'), 'orange');
    assert.strictEqual(await page().locator('#panel .head-group').evaluate((n) => getComputedStyle(n).borderColor), 'rgb(242, 166, 90)');
    assert.match(await head('#localpanel'), /^This PC\s+Linux$/);
    await shot('p2-both-1440');
  });

  await step('toolbar: one row; Upload and Download say where they send', async () => {
    assert.deepStrictEqual(await names('#panel .panel-tools button:visible'), ['Download', 'Up', 'Home', 'Refresh', 'New folder', 'Follow', 'Local', 'More']);
    await localRow('server.js').click();
    await remoteRow('server.js').click();
    assert.strictEqual(await page().getAttribute('[data-local=upload]', 'title'), `Upload to ${remote}`);
    assert.strictEqual(await page().getAttribute('[data-act=download]', 'title'), `Download to ${pc}`);
    await oneRow();
    await size(1280, 800);
    await oneRow();
    await shot('p2-both-1280');
    await size(900, 560);
    await oneRow();
    await shot('p2-min-local');
    await page().click('#tab-remote');
    await oneRow();
    await shot('p2-min-server');
    await size(1280, 800);
  });

  await step('toolbar: in a narrow panel the words go first, then buttons move into "…"', async () => {
    const narrow = (px) => page().evaluate((width) => { for (const p of ['#panel', '#localpanel']) document.querySelector(p).style.width = width; }, px);
    await narrow('250px');
    await sleep(200);
    await oneRow();
    assert.strictEqual(await page().locator('#panel [data-act=download] .tool-label').isVisible(), false);
    const gone = await names('#panel .panel-tools .over');
    await narrow('170px');
    await sleep(200);
    await oneRow();
    const more = await names('#panel .panel-tools .over');
    assert.ok(more.length > gone.length && more.includes('Local') && !more.includes('Download'), more.join());
    assert.strictEqual(await page().locator('#panel [data-act=more]').isVisible(), true);
    await page().click('#panel [data-act=more]');
    const items = await page().locator('#menu .menu-label').allInnerTexts();
    for (const name of more) assert.ok(items.includes(name), `${name} in ${items}`);
    await shot('p2-overflow-menu');
    /* A button from the menu still works. */
    await page().getByRole('menuitem', { name: 'New folder', exact: true }).click();
    await page().waitForSelector('dialog >> text=New folder');
    await page().keyboard.press('Escape');
    await narrow('');
    await sleep(200);
    assert.deepStrictEqual(await names('#panel .panel-tools .over'), []);
    assert.strictEqual(await page().locator('#panel [data-act=download] .tool-label').isVisible(), true);
  });

  await step('the "…" menu: hidden files, select all; the upload dialogs are in it', async () => {
    await page().click('#panel [data-act=more]');
    assert.deepStrictEqual(await page().locator('#menu .menu-label').allInnerTexts(), ['Hidden files', 'Open in terminal', 'Select all', 'Upload files…', 'Upload folders…', 'Collapse files']);
    await page().getByRole('menuitemcheckbox', { name: 'Hidden files' }).click();
    await remoteRow('.hidden').waitFor();
    await page().click('#panel [data-act=more]');
    assert.strictEqual(await page().getByRole('menuitemcheckbox', { name: 'Hidden files' }).getAttribute('aria-checked'), 'true');
    await page().getByRole('menuitemcheckbox', { name: 'Hidden files' }).click();
    await until(async () => (await remoteRow('.hidden').count()) === 0, 'hidden again');
    await page().click('#panel [data-act=more]');
    await page().getByRole('menuitem', { name: 'Select all' }).click();
    assert.match(await page().locator('#filecount').innerText(), /^5 items \(1 hidden\), 5 selected$/);
    await page().click('#localpanel [data-local=more]');
    assert.deepStrictEqual(await page().locator('#menu .menu-label').allInnerTexts(), ['Hidden files', 'Select all']);
    await page().keyboard.press('Escape');
  });

  await step('path: one row; blank space, pencil and Ctrl+L give a box, Escape goes back', async () => {
    const box = page().locator('#path');
    assert.strictEqual(await box.isVisible(), false);
    const crumbs = await page().locator('#crumbs').boundingBox();
    await page().mouse.click(crumbs.x + crumbs.width - 4, crumbs.y + crumbs.height / 2);
    await box.waitFor();
    assert.strictEqual(await box.inputValue(), remote);
    await shot('p2-path-editing');
    await page().keyboard.type('/nowhere');
    await page().keyboard.press('Escape');
    assert.strictEqual(await box.isVisible(), false);
    assert.strictEqual(await box.inputValue(), remote);
    await page().locator('#filelist').focus();
    await page().keyboard.press('Control+L');
    await box.waitFor();
    assert.strictEqual(await page().evaluate(() => document.activeElement.id), 'path');
    await page().keyboard.type(`${remote}/config`);
    await page().keyboard.press('Enter');
    await remoteRow('app.conf').waitFor();
    assert.strictEqual(await box.isVisible(), false);
    /* Leaving the box closes it too. */
    await page().click('#path ~ .edit-path');
    await page().locator('#filelist').click({ position: { x: 20, y: 200 } });
    assert.strictEqual(await box.isVisible(), false);
    await page().locator('#locallist').focus();
    await page().keyboard.press('Control+L');
    await page().locator('#local-path').waitFor();
    await page().keyboard.press('Escape');
    /* In the terminal Ctrl+L stays the shell's own key. */
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.press('Control+L');
    await sleep(150);
    assert.strictEqual(await box.isVisible(), false);
    assert.strictEqual(await page().locator('#local-path').isVisible(), false);
  });

  await step('path: a long one keeps the root and the last two folders', async () => {
    await goto('#path', `${remote}/${deep}`);
    await remoteRow('here.txt').waitFor();
    const shown = () => page().locator('#crumbs button').allInnerTexts();
    assert.deepStrictEqual(await shown(), ['/', '…', 'releases', 'current']);
    await shot('p2-long-path');
    await page().click('#crumbs .crumb-more');
    const hidden = await page().locator('#menu .menu-label').allInnerTexts();
    assert.ok(hidden.includes('panels') && hidden.includes('deep') && !hidden.includes('releases'), hidden.join());
    await page().locator('#menu [role=menuitem]', { hasText: exact('panels') }).click();
    await remoteRow('server.js').waitFor();
  });
};
