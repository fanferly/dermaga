// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for what the welcome page remembers: the servers used often and the tabs of last time. */

module.exports = async (ctx) => {
  const { step, shot, until, sleep, assert, fs, path, server, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const profile = profileDir('p-reopen');
  const sub = path.join(server.home, 'reopen', 'releases');
  const gone = path.join(server.home, 'reopen', 'old');
  for (const dir of [sub, gone]) fs.mkdirSync(dir, { recursive: true });
  server.own(path.join(server.home, 'reopen'));
  const entry = (id, name, favorite) => ({ id, name, host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key, favorite });
  fs.writeFileSync(path.join(profile, 'servers.json'), JSON.stringify({
    version: 1,
    folders: [],
    servers: [entry('s1', 'web-01', true), entry('s2', 'web-02', true), entry('s3', 'db-01'), entry('s4', 'app-01'), entry('s5', 'unused-01'), entry('s6', 'new-01')],
  }));

  const listed = () => page().locator('#empty .welcome-server strong').allTextContents();
  const button = () => page().locator('#empty .welcome-reopen');
  const labels = () => page().locator('.tab').evaluateAll((list) => list.map((t) => `${t.querySelector('.label').textContent} ${t.querySelector('.state').getAttribute('aria-label')}`));
  const connected = () => page().waitForSelector('.tab.active.connected', { timeout: 20000 });
  const open = async (id) => {
    await page().evaluate((s) => Tabs.open(s), id);
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
  };
  const show = async (dir) => {
    await page().evaluate((d) => Files.open(d), dir);
    await until(async () => (await page().inputValue('#path')) === dir, dir);
  };

  await step('welcome: favorites and servers used often come first; the list of 0.2.0 is taken over', async () => {
    await relaunch(profile);
    await page().evaluate(() => { localStorage.setItem('lastUsed', JSON.stringify(['s4', 's3'])); Tabs.renderEmpty(); });
    assert.deepStrictEqual(await listed(), ['★ web-01, favorite', '★ web-02, favorite', 'app-01', 'db-01']);
    await page().evaluate(() => {
      const day = 86400000;
      const at = Date.now();
      localStorage.setItem('serverUse', JSON.stringify({ s2: { n: 5, at }, s3: { n: 3, at }, s4: { n: 9, at: at - 60 * day }, s5: { n: 2, at: at - day }, s6: { n: 1, at }, gone: { n: 9, at } }));
      Tabs.renderEmpty();
    });
    /* Twice a day ago is often, and comes before once just now; app-01 was used much, but months ago. */
    assert.deepStrictEqual(await listed(), ['★ web-02, favorite', '★ web-01, favorite', 'db-01', 'unused-01', 'new-01', 'app-01']);
    assert.strictEqual(await button().count(), 0, 'no tabs of last time yet');
    await open('s4');
    const use = await page().evaluate(() => JSON.parse(localStorage.getItem('serverUse')));
    assert.ok(use.s4.n > 1.4 && use.s4.n < 1.6 && !use.gone && !(await page().evaluate(() => localStorage.getItem('lastUsed'))), JSON.stringify(use));
  });

  await step('reopen: the tabs of last time come back; only what is shown connects', async () => {
    await show(sub);
    await open('s1');
    await show(gone);
    await page().evaluate(() => Tabs.openLocal());
    await page().waitForSelector('.tab.active.connected');
    await open('s3');
    await page().evaluate(() => Tabs.activate(Tabs.all()[0].id));
    await page().locator('.tab', { hasText: 'web-01' }).click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Open beside' }).click();
    await sleep(800);
    const before = await labels();
    const saved = await page().evaluate(() => localStorage.getItem('lastTabs'));
    assert.ok(!saved.includes('$') && !saved.includes('web-0'), saved);
    fs.rmSync(gone, { recursive: true });

    await relaunch(profile);
    /* Starting and quitting without a tab forgets nothing. */
    await relaunch(profile);
    await button().waitFor();
    assert.strictEqual(await button().innerText(), 'Reopen 4 tabs from last time');
    const names = (await button().getAttribute('title')).split('\n');
    assert.deepStrictEqual([names[0], names[1], names[3]], ['app-01', 'web-01', 'db-01']);
    await shot('r1-welcome-reopen');
    await button().click();
    await until(async () => (await page().locator('.tab.connected').count()) === 2, 'the two shown tabs');
    await sleep(500);
    const after = await labels();
    assert.strictEqual(after.length, 4);
    assert.deepStrictEqual(after.map((l, i) => l === before[i].replace(/Connected|Running/, 'Not connected yet')), [false, false, true, true], after.join('; '));
    assert.strictEqual(await page().locator('.term-pane.shown').count(), 2);
    assert.match(await page().locator('.tab.active').innerText(), /web-01/);
    await shot('r2-reopened');
    /* The folder that is gone is said, and the server starts where it does. */
    await page().locator('.toast', { hasText: `${gone} could not be opened` }).waitFor();
    await until(async () => (await page().inputValue('#path')) === server.home, 'the first folder');
    await page().locator('.tab', { hasText: 'app-01' }).click();
    await connected();
    await until(async () => (await page().inputValue('#path')) === sub, 'the folder of last time');
    /* A waiting one connects when it is opened. */
    await page().locator('.tab', { hasText: 'db-01' }).click();
    await connected();
    /* One that never connected closes without a question. */
    await page().evaluate(() => Tabs.close(Tabs.all()[2].id));
    await until(async () => (await page().locator('.tab').count()) === 3, 'closed');
    assert.strictEqual(await page().locator('dialog').count(), 0);
    assert.strictEqual(await page().locator('.tab.connected').count(), 3);
  });

  await step('reopen: closed tabs are not offered, a removed server is left out, also with the welcome page off', async () => {
    await relaunch(profile);
    await button().waitFor();
    await page().evaluate(async () => { await App.save({ welcome: false }); await window.dermaga.removeServers(['s3']); await Sidebar.reload(); });
    await until(async () => (await button().innerText()) === 'Reopen 2 tabs from last time', 'one fewer');
    await page().evaluate(() => Tabs.openLocal());
    await page().waitForSelector('.tab.active.connected');
    assert.strictEqual(await page().evaluate(() => Reopen.offer().length), 0, 'opening a tab ends the offer');
    await page().evaluate(() => Tabs.close(Tabs.current().id));
    await until(async () => (await page().locator('.tab').count()) === 0, 'closed');
    assert.strictEqual(await button().count(), 0);
    await sleep(500);
    await relaunch(profile);
    await sleep(500);
    assert.strictEqual(await button().count(), 0, 'all were closed by hand');
    await page().evaluate(() => App.save({ welcome: true }));
  });
};
