// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the pictures of systems on tabs, rows, heads, menus and the welcome page. */

module.exports = async (ctx) => {
  const { step, shot, until, assert, fs, path, server, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const profile = profileDir('p-systems');
  const entry = (id, name, more = {}) => ({ id, name, host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key, ...more });
  fs.writeFileSync(path.join(profile, 'servers.json'), JSON.stringify({
    version: 1,
    folders: [],
    servers: [entry('s1', 'web-01', { favorite: true }), entry('s2', 'build-mac'), entry('s3', 'files-win'), entry('s4', 'new-01'),
      { id: 's5', name: 'dev-wsl', kind: 'wsl', distro: 'Debian', favorite: true }],
  }));
  const picture = (locator) => locator.locator('.sys-svg').first().getAttribute('data-system');
  const row = (name) => page().locator('#tree .row', { hasText: name }).first();
  const tab = (name) => page().locator('.tab', { hasText: name });
  const open = async (id) => {
    await page().evaluate((s) => Tabs.open(s), id);
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2000 }).then(() => dialogButton('Trust').click(), () => {});
    await page().waitForSelector('.tab.active.connected', { timeout: 20000 });
  };

  await step('systems: a server is neutral until its system is known, then every place shows it', async () => {
    await relaunch(profile);
    await page().evaluate(() => App.pinLocal(true));
    assert.strictEqual(await picture(row('web-01')), 'server');
    assert.strictEqual(await picture(row('dev-wsl')), 'wsl');
    assert.strictEqual(await picture(row('This PC')), 'linux');
    await open('s1');
    assert.strictEqual(await picture(tab('web-01')), 'server');
    assert.match(await tab('web-01').getAttribute('title'), /^web-01 \(Connected\)\nSystem not known yet/);
    assert.strictEqual(await tab('web-01').locator('.state').getAttribute('aria-label'), 'Connected');
    await page().evaluate(() => {
      for (const [id, kind, name] of [['s1', 'linux', 'Ubuntu 24.04'], ['s2', 'macos', 'macOS 15'], ['s3', 'windows', 'Windows']]) Systems.found(id, kind, name);
      Sidebar.render();
      Tabs.render();
      Files.renderHead();
    });
    assert.deepStrictEqual([await picture(row('web-01')), await picture(row('build-mac')), await picture(row('files-win')), await picture(row('new-01'))], ['linux', 'macos', 'windows', 'server']);
    assert.strictEqual(await picture(tab('web-01')), 'linux');
    assert.match(await tab('web-01').getAttribute('title'), /\nUbuntu 24\.04 · SSH/);
    assert.strictEqual(await picture(page().locator('#panel .panel-head')), 'linux');
    assert.match(await page().locator('#panel .head-sub').innerText(), / · Ubuntu 24\.04$/);
    assert.strictEqual(await page().locator('#panel .panel-head .sys').getAttribute('title'), 'Ubuntu 24.04 · SSH');
    await open('s2');
    await open('s4');
    await page().evaluate(() => Tabs.openLocal());
    await page().waitForSelector('.tab.active.connected');
    assert.strictEqual(await picture(page().locator('.tab.active')), 'linux');
    assert.match(await page().locator('.tab.active').getAttribute('title'), /bash · This PC/);
    await shot('i1-tabs');
    await page().click('#btn-new');
    assert.strictEqual(await picture(page().locator('#menu [role=menuitem]').first()), 'linux');
    await new Promise((r) => setTimeout(r, 300));
    await shot('i2-new-menu');
    await page().keyboard.press('Escape');
    await page().click('#btn-tabs');
    assert.deepStrictEqual(await page().locator('#menu .sys-svg').evaluateAll((list) => list.map((s) => s.dataset.system)), ['linux', 'macos', 'server', 'linux']);
    await page().keyboard.press('Escape');
  });

  await step('systems: kept for the next start, and forgotten when the address changes', async () => {
    await relaunch(profile);
    assert.strictEqual(await picture(row('build-mac')), 'macos');
    await page().locator('#empty .welcome-server').first().waitFor();
    assert.strictEqual(await picture(page().locator('#empty .welcome-server', { hasText: 'web-01' })), 'linux');
    await shot('i3-welcome');
    await page().evaluate(async () => {
      const saved = await window.dermaga.listServers();
      const server = saved.servers.find((s) => s.id === 's2');
      await window.dermaga.saveServer({ ...server, host: 'elsewhere.example.test' }, {});
      await Sidebar.reload();
    });
    assert.strictEqual(await picture(row('build-mac')), 'server');
  });
};
