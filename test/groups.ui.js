// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The server list with groups, and the server form. Invented names only. */
const net = require('net');

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('groups');
  const lab = path.join(server.home, "start here it's $HOME");

  const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const row = (name) => page().locator('#tree .row:not(.fav)', { has: page().locator('.label', { hasText: exactly(name) }) });
  const labels = () => page().locator('#tree .row .label').allInnerTexts();
  const selected = () => page().locator('#tree .row.selected .label').allInnerTexts();
  const list = () => page().evaluate(() => window.dermaga.listServers());
  const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'servers.json'), 'utf8'));
  const groupOf = async (name) => {
    const data = await list();
    const id = data.servers.find((s) => s.name === name).folderId;
    return data.folders.find((f) => f.id === id)?.name || null;
  };
  const item = (name) => page().locator('.menu [role=menuitem]', { has: page().locator('.menu-label', { hasText: exactly(name) }) });
  const toast = (text) => page().locator('.toast', { hasText: text });
  const clearToasts = () => page().evaluate(() => { for (const b of document.querySelectorAll('.toast .dismiss')) b.click(); });
  const centre = async (locator) => { const b = await locator.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  const both = async (name, before) => {
    for (const [w, h] of [[1280, 800], [1440, 900]]) {
      await size(w, h);
      const after = before ? await before() : null;
      await sleep(250);
      await shot(`g-${name}-${w}`);
      if (after) await after();
    }
    await size(1280, 800);
  };

  await step('groups: a list with colours, counts, guide lines and "Without a group"', async () => {
    fs.mkdirSync(path.join(lab, 'inner'), { recursive: true });
    server.own(lab);
    await relaunch(profile);
    await page().evaluate(async ({ port, user, key }) => {
      const api = window.dermaga;
      const group = async (name, color, parentId = null) => (await api.saveFolder({ name, color, parentId })).id;
      const production = await group('Production', 'orange');
      const staging = await group('Staging', 'blue');
      const laboratory = await group('Lab', 'purple');
      const inner = await group('Bench', '', laboratory);
      const add = (name, folderId, extra = {}) => api.saveServer({ name, folderId, host: `${name}.example`, username: 'deploy', ...extra });
      const real = { host: '127.0.0.1', port, username: user, auth: 'key', keyPath: key };
      await add('web-01', production, real);
      await add('web-02', production);
      await add('db-01', production, real);
      await add('web-staging', staging, real);
      await add('db-staging', staging);
      for (const n of ['lab-1', 'lab-2']) await add(n, laboratory);
      for (const n of ['bench-1', 'bench-2']) await add(n, inner);
      await api.saveServer({ kind: 'wsl', name: 'Ubuntu (WSL)', distro: 'Ubuntu' });
      await add('nas-home', null);
    }, { port: server.port, user: server.user, key: server.key });
    await relaunch(profile);
    await row('Lab').click();
    assert.deepStrictEqual(await labels(), ['Lab', 'Production', 'db-01', 'web-01', 'web-02', 'Staging', 'db-staging', 'web-staging', 'nas-home', 'Ubuntu (WSL)']);
    assert.strictEqual(await row('Lab').getAttribute('aria-expanded'), 'false');
    assert.strictEqual(await row('Lab').locator('.count').innerText(), '4', 'servers of the group inside count too');
    assert.strictEqual(await page().locator('#tree .tree-heading.loose').innerText(), 'Without a group');
    assert.strictEqual(await row('Production').getAttribute('data-color'), 'orange');
    assert.strictEqual(await row('web-01').locator('.guide').count(), 1);
    assert.deepStrictEqual(await row('web-01').locator('.guide').evaluate((n) => [getComputedStyle(n).backgroundColor, getComputedStyle(n).width]), ['rgb(242, 166, 90)', '2px']);
    assert.strictEqual((await row('Production').boundingBox()).height, 30);
    assert.strictEqual((await row('web-01').boundingBox()).height, 28);
    for (const name of ['web-01', 'db-01', 'web-staging']) {
      await row(name).dblclick();
      if (name === 'web-01') { await page().waitForSelector('dialog >> text=Trust this server?'); await dialogButton('Trust').click(); }
      await connected();
    }
    await until(async () => (await page().locator('#tree .row .connected-dot:visible').count()) === 3, 'three dots');
    assert.strictEqual(await row('web-02').locator('.connected-dot').isVisible(), false);
    assert.strictEqual(await row('web-01').locator('.connected-dot').getAttribute('aria-label'), 'connected');
    await page().evaluate(() => document.activeElement.blur());
    await both('tree');
  });

  await step('groups: the tree works from the keyboard', async () => {
    const focused = () => page().evaluate(() => document.activeElement.querySelector?.('.label')?.textContent);
    await row('Production').click();
    await row('Production').click();
    for (const [key, name] of [['ArrowDown', 'db-01'], ['ArrowDown', 'web-01'], ['ArrowUp', 'db-01'], ['ArrowLeft', 'Production'], ['ArrowLeft', 'Production'], ['ArrowDown', 'Staging'], ['ArrowUp', 'Production'],
      ['ArrowRight', 'Production'], ['ArrowRight', 'db-01'], ['Home', 'Lab'], ['End', 'Ubuntu (WSL)']]) {
      await page().keyboard.press(key);
      assert.strictEqual(await focused(), name, key);
    }
    assert.strictEqual(await page().locator('#tree .row[tabindex="0"]').count(), 1, 'one stop for Tab');
    await page().keyboard.press('Home');
    await page().keyboard.press('F2');
    await page().waitForSelector('dialog >> text=Rename group');
    await page().keyboard.press('Escape');
    await page().keyboard.press('Delete');
    await page().waitForSelector('dialog >> text=Delete group?');
    await page().keyboard.press('Escape');
    await page().keyboard.press('End');
    await page().keyboard.press('F2');
    await page().waitForSelector('dialog >> text=Edit WSL connection');
    await page().keyboard.press('Escape');
    await page().keyboard.press('Delete');
    await page().waitForSelector('dialog >> text=Delete server?');
    await page().keyboard.press('Escape');
    await page().keyboard.press('Shift+F10');
    assert.strictEqual(await page().evaluate(() => document.activeElement.textContent), 'Connect');
    await page().keyboard.press('ArrowDown');
    await page().keyboard.press('ArrowDown');
    await page().keyboard.press('ArrowDown');
    await page().keyboard.press('ArrowDown');
    await page().keyboard.press('ArrowRight');
    assert.strictEqual(await page().evaluate(() => document.activeElement.textContent), 'Lab', 'the submenu');
    await page().keyboard.press('ArrowLeft');
    assert.match(await page().evaluate(() => document.activeElement.textContent), /^Move to group/);
    await page().keyboard.press('Escape');
    assert.strictEqual(await page().locator('#menu').count(), 0);
    assert.strictEqual(await focused(), 'Ubuntu (WSL)', 'back where the menu was opened');
  });

  await step('groups: several servers are chosen with Ctrl and Shift; the menu acts on all', async () => {
    await clearToasts();
    await row('web-02').click();
    assert.deepStrictEqual(await selected(), ['web-02']);
    await row('nas-home').click({ modifiers: ['Control'] });
    assert.deepStrictEqual(await selected(), ['web-02', 'nas-home']);
    await row('nas-home').click({ modifiers: ['Control'] });
    await row('db-01').click();
    await row('web-02').click({ modifiers: ['Shift'] });
    assert.deepStrictEqual(await selected(), ['db-01', 'web-01', 'web-02']);
    await page().keyboard.press('Shift+ArrowDown');
    await row('db-staging').click();
    await page().keyboard.press('Shift+ArrowDown');
    assert.deepStrictEqual(await selected(), ['db-staging', 'web-staging']);
    await row('web-staging').click({ button: 'right' });
    assert.strictEqual(await page().locator('#menu .menu-heading').innerText(), '2 servers selected');
    assert.deepStrictEqual((await page().locator('#menu .menu-label').allInnerTexts()), ['Connect all', 'Move to group', 'Export selected…', 'Delete…']);
    await item('Move to group').hover();
    assert.deepStrictEqual(await page().locator('.submenu .menu-label').allInnerTexts(), ['Lab', 'Bench', 'Production', 'Staging', 'New group…', 'No group']);
    const closeMenus = async () => { while (await page().locator('#menu:visible, .submenu:visible').count()) await page().keyboard.press('Escape'); };
    await both('multi-menu', async () => {
      await closeMenus();
      await row('db-staging').click();
      for (const name of ['web-staging', 'nas-home']) await row(name).click({ modifiers: ['Control'] });
      await row('nas-home').click({ button: 'right' });
      assert.strictEqual(await page().locator('#menu .menu-heading').innerText(), '3 servers selected');
      await item('Move to group').hover();
      return closeMenus;
    });

    /* Export selected: those servers and their groups only. */
    const target = path.join(work, 'selected.json');
    await app().evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, target);
    await row('db-staging').click();
    await row('bench-1').count();
    await row('nas-home').click({ modifiers: ['Control'] });
    await row('nas-home').click({ button: 'right' });
    await item('Export selected…').click();
    assert.match(await page().locator('dialog').innerText(), /the 2 selected servers and their groups/);
    await dialogButton('Export…').click();
    await toast('Exported 2 servers.').waitFor();
    const file = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.deepStrictEqual([file.servers.map((s) => s.name), file.folders.map((f) => [f.name, f.color])], [['db-staging', 'nas-home'], [['Staging', 'blue']]]);

    /* Connect all asks first when there are more than five. */
    await row('db-01').click();
    await row('nas-home').click({ modifiers: ['Shift'] });
    assert.strictEqual((await selected()).length, 6);
    const tabs = await page().locator('.tab').count();
    await row('db-01').click({ button: 'right' });
    await item('Connect all').click();
    await page().waitForSelector('dialog >> text=Connect to 6 servers?');
    await dialogButton('Cancel').click();
    assert.strictEqual(await page().locator('.tab').count(), tabs);

    /* A new group for the chosen ones, then delete them all. */
    await page().evaluate(async () => {
      for (const name of ['old-1', 'old-2', 'old-3']) await window.dermaga.saveServer({ name, host: `${name}.example` });
      await Sidebar.reload();
    });
    await row('old-1').click();
    await row('old-3').click({ modifiers: ['Shift'] });
    await row('old-2').click({ button: 'right' });
    await item('Move to group').click();
    await item('New group…').click();
    await page().locator('dialog input').fill('Old machines');
    await page().keyboard.press('Enter');
    await toast('Moved 3 servers to Old machines.').waitFor();
    assert.strictEqual(await groupOf('old-2'), 'Old machines');
    await row('old-1').click();
    await row('old-3').click({ modifiers: ['Shift'] });
    await page().keyboard.press('Delete');
    await page().waitForSelector('dialog >> text=Delete 3 servers?');
    await dialogButton('Delete').click();
    await until(async () => !(await list()).servers.some((s) => s.name.startsWith('old-')), 'deleted');
    await row('Old machines').click({ button: 'right' });
    await item('Delete group').click();
    await dialogButton('Delete group').click();
    await until(async () => (await row('Old machines').count()) === 0, 'group gone');
    await clearToasts();
  });

  const dragTo = async (from, to) => {
    await page().mouse.move(...(await centre(from)));
    await page().mouse.down();
    const [x, y] = Array.isArray(to) ? to : await centre(to);
    await page().mouse.move(x, y, { steps: 8 });
    return [x, y];
  };
  const dragLabel = () => page().locator('#drag-label').innerText();

  await step('groups: dragging into a group, with Undo; Esc cancels; a closed group opens', async () => {
    await clearToasts();
    const before = JSON.stringify(await list());
    await row('nas-home').click();
    await row('Ubuntu (WSL)').click({ modifiers: ['Control'] });
    await dragTo(row('nas-home'), row('Production'));
    assert.strictEqual(await dragLabel(), '2 servers to Production');
    assert.deepStrictEqual(await page().locator('#tree .row.drop .label').allInnerTexts(), ['Production']);
    assert.strictEqual(await page().locator('#tree .row.dragging').count(), 2);
    await page().keyboard.press('Escape');
    assert.strictEqual(await page().locator('#drag-label').count(), 0);
    await page().mouse.up();
    assert.strictEqual(JSON.stringify(await list()), before, 'Esc moved nothing');
    assert.deepStrictEqual(await selected(), ['nas-home', 'Ubuntu (WSL)'], 'and the selection stays');

    await dragTo(row('nas-home'), row('Production'));
    await page().mouse.up();
    await toast('Moved 2 servers to Production.').waitFor();
    assert.strictEqual(await groupOf('nas-home'), 'Production');
    await page().getByRole('button', { name: 'Undo' }).click();
    await until(async () => JSON.stringify(await list()) === before, 'undone exactly');

    /* Held over a closed group, it opens. */
    assert.strictEqual(await row('Lab').getAttribute('aria-expanded'), 'false');
    await row('nas-home').click();
    await dragTo(row('nas-home'), row('Lab'));
    await sleep(350);
    assert.strictEqual(await row('Lab').getAttribute('aria-expanded'), 'false', 'not at once');
    await until(async () => (await row('Lab').getAttribute('aria-expanded')) === 'true', 'it opens', 3000);
    await page().mouse.move(...(await centre(row('Bench'))), { steps: 4 });
    await page().mouse.up();
    await until(async () => (await groupOf('nas-home')) === 'Bench', 'moved into the inner group');

    /* Out again, onto the area without a group. */
    await dragTo(row('nas-home'), page().locator('#tree .tree-heading.loose'));
    assert.strictEqual(await dragLabel(), '1 server out of the groups');
    await page().mouse.up();
    await until(async () => (await groupOf('nas-home')) === null, 'out of the groups');

    /* A group cannot go into itself or into a group inside it. */
    const groups = JSON.stringify((await list()).folders);
    await dragTo(row('Lab'), row('Bench'));
    assert.strictEqual(await dragLabel(), 'A group cannot go into itself');
    assert.strictEqual(await page().locator('#tree .row.drop').count(), 0);
    await page().mouse.up();
    assert.strictEqual(JSON.stringify((await list()).folders), groups);
    await assert.rejects(page().evaluate(async () => {
      const { folders } = await window.dermaga.listServers();
      const id = (name) => folders.find((f) => f.name === name).id;
      await window.dermaga.moveItems({ servers: [], folders: [id('Lab')] }, id('Bench'));
    }), /into itself/);
    await dragTo(row('Bench'), row('Staging'));
    assert.strictEqual(await dragLabel(), '1 group to Staging');
    await page().mouse.up();
    await toast('Moved 1 group to Staging.').waitFor();
    await page().locator('.toast', { hasText: 'Moved 1 group' }).getByRole('button', { name: 'Undo' }).click();
    await until(async () => JSON.stringify((await list()).folders) === groups, 'group back');

    /* Undo after something that moved has been deleted. */
    await row('nas-home').click();
    await row('Ubuntu (WSL)').click({ modifiers: ['Control'] });
    await clearToasts();
    await dragTo(row('nas-home'), row('Staging'));
    await page().mouse.up();
    await toast('Moved 2 servers to Staging.').waitFor();
    await page().evaluate(async () => {
      const { servers } = await window.dermaga.listServers();
      await window.dermaga.removeServer(servers.find((s) => s.name === 'nas-home').id);
    });
    await page().getByRole('button', { name: 'Undo' }).click();
    await until(async () => (await groupOf('Ubuntu (WSL)')) === null && (await row('nas-home').count()) === 0, 'the other one is back');
    await page().evaluate(async () => { await window.dermaga.saveServer({ name: 'nas-home', host: 'nas-home.example', username: 'deploy' }); await Sidebar.reload(); });
    await clearToasts();

    await row('nas-home').click();
    await row('Ubuntu (WSL)').click({ modifiers: ['Control'] });
    await row('db-staging').click({ modifiers: ['Control'] });
    await both('dragging', async () => {
      await dragTo(row('nas-home'), row('Production'));
      return async () => { await page().keyboard.press('Escape'); await page().mouse.up(); };
    });
  });

  await step('groups: the colour menu', async () => {
    await row('Staging').hover();
    await row('Staging').locator('.group-menu').click();
    assert.deepStrictEqual(await page().locator('#menu .swatch').evaluateAll((n) => n.map((s) => s.getAttribute('aria-label'))),
      ['Orange', 'Yellow', 'Green', 'Teal', 'Blue', 'Purple', 'Pink', 'No color']);
    assert.strictEqual(await page().getByRole('menuitemradio', { name: 'Blue' }).getAttribute('aria-checked'), 'true');
    assert.ok(await page().locator('#menu.pop').count(), 'a menu from a button fades in');
    await both('color-menu', async () => {
      await page().keyboard.press('Escape');
      await row('Staging').locator('.group-menu').click();
      return () => page().keyboard.press('Escape');
    });
    await row('Staging').locator('.group-menu').click();
    await page().getByRole('menuitemradio', { name: 'Teal' }).click();
    await until(async () => (await row('Staging').getAttribute('data-color')) === 'teal', 'teal');
    assert.strictEqual(saved().folders.find((f) => f.name === 'Staging').color, 'teal');
    await row('Staging').click({ button: 'right' });
    assert.strictEqual(await page().locator('#menu.pop').count(), 0, 'a right click menu does not move');
    await page().getByRole('menuitemradio', { name: 'No color' }).click();
    await until(async () => (await row('Staging').getAttribute('data-color')) === '', 'no colour');
    await assert.rejects(page().evaluate(() => window.dermaga.saveFolder({ id: 'x', color: {} })), /Invalid argument/);
    await row('Staging').click({ button: 'right' });
    await page().getByRole('menuitemradio', { name: 'Blue' }).click();
  });

  await step('groups: favorites stand on top and stay in their group', async () => {
    await row('db-staging').click({ button: 'right' });
    await item('Add to favorites').click();
    await page().locator('#tree .row.fav').waitFor();
    assert.deepStrictEqual((await labels()).slice(0, 2), ['db-staging', 'Lab']);
    assert.strictEqual(await page().locator('#tree .tree-heading').first().innerText(), 'Favorites');
    assert.strictEqual(await row('db-staging').count(), 1);
    await page().locator('#tree .row.fav').click({ button: 'right' });
    await item('Remove from favorites').click();
    await until(async () => (await page().locator('#tree .row.fav').count()) === 0, 'no favorites');
  });

  await step('search: Ctrl+K, the count, group names; Esc and the button clear', async () => {
    const value = () => page().inputValue('#search');
    await row('nas-home').click();
    await page().keyboard.press('Control+k');
    assert.strictEqual(await page().evaluate(() => document.activeElement.id), 'search');
    await page().keyboard.type('production');
    assert.strictEqual(await page().locator('#search-count').innerText(), '3 of 11');
    assert.deepStrictEqual(await labels(), ['Production', 'db-01', 'web-01', 'web-02']);
    await page().keyboard.press('Escape');
    assert.strictEqual(await value(), '');
    await page().keyboard.type('bench');
    assert.deepStrictEqual(await labels(), ['Lab', 'Bench', 'bench-1', 'bench-2']);
    await page().getByRole('button', { name: 'Clear search' }).click();
    assert.strictEqual(await value(), '');
    for (const [text, count] of [['deploy', '7 of 11'], ['web-02.example', '1 of 11'], ['nothing like it', '0 of 11']]) {
      await page().fill('#search', text);
      assert.strictEqual(await page().locator('#search-count').innerText(), count, text);
    }
    await page().fill('#search', 'staging');
    await page().press('#search', 'ArrowDown');
    assert.strictEqual(await page().evaluate(() => document.activeElement.querySelector('.label').textContent), 'db-staging');
    await page().fill('#search', '');
    /* In the terminal Ctrl+K is the shell's. */
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.press('Control+k');
    assert.notStrictEqual(await page().evaluate(() => document.activeElement.id), 'search');
  });

  await step('rail: two letters that tell the tabs apart, the group colour and a full tooltip', async () => {
    const marks = page().locator('#rail-servers .rail-mark');
    await page().evaluate(async ({ port, user, key }) => {
      const { folders } = await window.dermaga.listServers();
      const real = { host: '127.0.0.1', port, username: user, auth: 'key', keyPath: key };
      const production = folders.find((f) => f.name === 'Production').id;
      for (const name of ['app41', 'app61', 'app-rhel']) await window.dermaga.saveServer({ name, folderId: name === 'app-rhel' ? null : production, ...real });
      await Sidebar.reload();
    }, { port: server.port, user: server.user, key: server.key });
    for (const t of await page().locator('.tab .label').allInnerTexts()) {
      await page().locator('.tab', { hasText: t }).first().getByRole('button', { name: 'Close tab' }).click();
      await dialogButton('Close tab').click();
    }
    for (const name of ['app41', 'app61', 'app-rhel', 'app41']) {
      await row(name).dblclick();
      await connected();
    }
    await page().click('#btn-collapse');
    await until(async () => (await marks.count()) === 4, 'four marks');
    assert.deepStrictEqual(await marks.allInnerTexts().then((all) => all.map((t) => t.replace(/\s/g, ''))), ['411', '61', 'RH', '412']);
    assert.strictEqual(await marks.first().getAttribute('title'), `app41 (Production), connected\n${server.user}@127.0.0.1:${server.port}`);
    assert.strictEqual(await marks.first().evaluate((n) => getComputedStyle(n).borderBottomColor), 'rgb(242, 166, 90)');
    assert.strictEqual((await page().locator('#sidebar').boundingBox()).width, 52);
    await both('rail');
    await page().click('#btn-expand');
  });

  const form = () => page().locator('dialog.server-form');
  const status = () => form().locator('.test-status');
  const state = () => status().getAttribute('data-state');
  const tested = async (want) => {
    await until(async () => (await state()) === want, `test ${want}: ${await status().innerText()}`);
    return (await status().locator('.text').innerText()).trim();
  };

  await step('form: Test connection succeeds, fails and is stopped, and saves nothing', async () => {
    const before = fs.readFileSync(path.join(profile, 'servers.json'), 'utf8');
    await page().click('#btn-add');
    assert.strictEqual(await status().innerText(), 'Not tested yet');
    await form().getByLabel('Name').first().fill('Fresh one');
    await form().getByLabel('Host').fill('127.0.0.1');
    await form().getByLabel('Port').fill(String(server.port));
    await form().getByLabel('User name').fill(server.user);
    await form().getByLabel('Sign in with').selectOption('key');
    await form().getByLabel('Key file').fill(server.key);
    await form().getByRole('button', { name: 'Test connection' }).click();
    assert.match(await tested('ok'), /^Connected in \d+\.\d s\. Sign-in works\.$/);
    await form().getByLabel('Start folder').fill('~/no such folder');
    assert.strictEqual(await state(), 'idle', 'a changed form is not tested');
    await form().getByRole('button', { name: 'Test connection' }).click();
    assert.match(await tested('bad'), /start folder cannot be opened/);
    await form().getByLabel('Start folder').fill('');

    /* A server that never answers: the test is stopped by hand. */
    const sockets = [];
    const silent = net.createServer((s) => sockets.push(s));
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    await form().getByLabel('Port').fill(String(silent.address().port));
    await form().getByRole('button', { name: 'Test connection' }).click();
    assert.match(await tested('busy'), /^Connecting to 127\.0\.0\.1…$/);
    assert.ok(await form().getByRole('button', { name: 'Testing…' }).isDisabled());
    await assert.rejects(page().evaluate(() => window.dermaga.testServer('other', { host: '127.0.0.1' }, {})), /already running/);
    await form().getByRole('button', { name: 'Stop test' }).click();
    assert.strictEqual(await tested('idle'), 'Test stopped.');
    /* Closing the form stops one too. */
    await form().getByRole('button', { name: 'Test connection' }).click();
    await tested('busy');
    await dialogButton('Cancel').click();
    for (const s of sockets) s.destroy();
    silent.close();

    /* An unknown host key: the same question as for a tab; refused, nothing is kept. */
    await page().click('#btn-add');
    await form().getByLabel('Host').fill('localhost');
    await form().getByLabel('Port').fill(String(server.port));
    await form().getByLabel('User name').fill(server.user);
    await form().getByLabel('Sign in with').selectOption('key');
    await form().getByLabel('Key file').fill(server.key);
    const known = () => fs.readFileSync(path.join(profile, 'known_hosts.json'), 'utf8');
    const keys = known();
    await form().getByRole('button', { name: 'Test connection' }).click();
    await page().waitForSelector('dialog >> text=Trust this server?');
    await dialogButton('Cancel').click();
    assert.strictEqual(await tested('idle'), 'Host key was not trusted.');
    assert.strictEqual(known(), keys);
    await form().getByRole('button', { name: 'Test connection' }).click();
    await page().waitForSelector('dialog >> text=Trust this server?');
    await dialogButton('Trust').click();
    await tested('ok');
    assert.notStrictEqual(known(), keys, 'only the trusted key is new');
    await dialogButton('Cancel').click();
    assert.strictEqual(fs.readFileSync(path.join(profile, 'servers.json'), 'utf8'), before);
    assert.ok(!fs.existsSync(path.join(profile, 'secrets.json')));
  });

  await step('form: a wrong password is said, and neither it nor the server is saved', async () => {
    await app().evaluate(({ safeStorage }) => {
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
      safeStorage.encryptString = (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a));
      safeStorage.decryptString = (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString();
    });
    await page().evaluate(() => { App.info.secretsAvailable = true; });
    await page().click('#btn-add');
    await form().getByLabel('Host').fill('127.0.0.1');
    await form().getByLabel('Port').fill(String(server.port));
    await form().getByLabel('User name').fill(server.user);
    await form().getByLabel('Password', { exact: true }).fill('not the password');
    await form().getByRole('button', { name: 'Test connection' }).click();
    assert.strictEqual(await tested('bad'), 'The server rejected the password.');
    await form().getByLabel('Password', { exact: true }).fill(server.password);
    await form().getByRole('button', { name: 'Test connection' }).click();
    await tested('ok');
    await dialogButton('Cancel').click();
    assert.ok(!fs.existsSync(path.join(profile, 'secrets.json')));
    assert.ok(!(await list()).servers.some((s) => s.host === '127.0.0.1' && s.auth === 'password'));
  });

  await step('form: Browse server chooses the start folder; the terminal opens in it', async () => {
    /* web-01 is not connected: a connection is made for the list, and closed again. */
    await row('web-01').click({ button: 'right' });
    await item('Edit…').click();
    await form().waitFor();
    await both('form');
    await form().getByRole('button', { name: 'Browse server…' }).click();
    const folders = page().locator('dialog.browse-dialog .browse-list button');
    await folders.first().waitFor();
    assert.strictEqual(await page().locator('.browse-path').innerText(), server.home);
    await folders.filter({ hasText: 'start here' }).click();
    await until(async () => (await folders.allInnerTexts()).join() === 'inner', 'inside');
    await page().keyboard.press('Backspace');
    await until(async () => (await page().locator('.browse-path').innerText()) === server.home, 'up again');
    await folders.filter({ hasText: 'start here' }).click();
    await until(async () => (await folders.allInnerTexts()).join() === 'inner', 'inside');
    await shot('g-browse-1280');
    await dialogButton('Use this folder').click();
    assert.strictEqual(await form().getByLabel('Start folder').inputValue(), `~/${path.basename(lab)}`);
    await form().getByLabel('Open the terminal in this folder too').check();
    await form().getByRole('button', { name: 'Test connection' }).click();
    assert.match(await tested('ok'), /the start folder exists/);
    await dialogButton('Save').click();
    await until(async () => (await list()).servers.find((s) => s.name === 'web-01').startInTerminal === true, 'saved');
    await row('web-01').dblclick();
    await connected();
    await see('cd ~/');
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.type('echo "AT=$(basename "$PWD")="');
    await page().keyboard.press('Enter');
    await see(`AT=${path.basename(lab)}=`);
    await until(async () => (await page().inputValue('#path')) === lab, 'the panel');

    /* Now a tab is connected, and the list uses it without signing in again. */
    await row('web-01').click({ button: 'right' });
    await item('Edit…').click();
    await form().getByRole('button', { name: 'Browse server…' }).click();
    await folders.filter({ hasText: 'inner' }).waitFor();
    await dialogButton('Cancel').click();
    await dialogButton('Cancel').click();
    await assert.rejects(page().evaluate(() => window.dermaga.browseList('nothing', '/')), /closed/);
  });

  await step('dialogs: the main button is busy while it submits, and an error moves nothing', async () => {
    await page().click('#btn-import');
    await item('Export connections…').click();
    await page().locator('dialog').getByLabel('Include saved passwords').check();
    const at = async () => (await dialogButton('Export…').boundingBox()).y;
    const before = await at();
    await page().locator('dialog input[type=password]').first().fill('short');
    await dialogButton('Export…').click();
    await page().getByText('at least 10 characters').last().waitFor();
    assert.strictEqual(await at(), before);
    await app().evaluate(({ dialog }) => { dialog.showSaveDialog = () => new Promise((r) => { global.finishSave = r; }); });
    for (const box of await page().locator('dialog input[type=password]').all()) await box.fill('a long password');
    await dialogButton('Export…').click();
    await until(async () => (await dialogButton('Export…').getAttribute('aria-busy')) !== null, 'busy');
    assert.ok(await dialogButton('Export…').isDisabled());
    await until(() => app().evaluate(() => !!global.finishSave), 'the save dialog');
    await app().evaluate(() => global.finishSave({ canceled: true }));
    await until(async () => (await page().locator('dialog').count()) === 0, 'closed at once');
  });

  await step('a list of 120 and more servers in groups stays quick', async () => {
    await relaunch(profileDir('many'));
    await page().evaluate(async () => {
      const api = window.dermaga;
      const groups = [];
      for (let i = 0; i < 6; i++) groups.push((await api.saveFolder({ name: `Rack ${i + 1}`, color: ['orange', 'blue', 'teal'][i % 3], parentId: i > 3 ? groups[0] : null })).id);
      for (let i = 0; i < 130; i++) await api.saveServer({ name: `node-${i + 1}`, host: `node-${i + 1}.example`, folderId: i < 120 ? groups[i % 6] : null });
      await Sidebar.reload();
    });
    assert.strictEqual(await page().locator('#tree .row.server').count(), 130);
    const times = await page().evaluate(() => {
      const from = performance.now();
      for (let i = 0; i < 5; i++) Sidebar.render();
      return (performance.now() - from) / 5;
    });
    assert.ok(times < 200, `a render took ${times} ms`);
    await row('Rack 1').click();
    await row('Rack 1').click();
    await page().keyboard.press('End');
    assert.ok(await page().locator('#tree .row:focus').isVisible());
    await page().keyboard.press('Shift+ArrowUp');
    assert.strictEqual(await page().locator('#tree .row.selected').count(), 2);
    await page().fill('#search', 'node-12');
    assert.strictEqual(await page().locator('#search-count').innerText(), '11 of 130');
    await page().fill('#search', '');
    /* Dragging near the edge scrolls the list. */
    await page().evaluate(() => { document.querySelector('#tree').scrollTop = 0; });
    const box = await page().locator('#tree').boundingBox();
    await dragTo(row('Rack 1'), [box.x + 60, box.y + box.height - 6]);
    await until(() => page().evaluate(() => document.querySelector('#tree').scrollTop > 100), 'scrolled');
    await page().keyboard.press('Escape');
    await page().mouse.up();
    await shot('g-many-1280');
  });
};
