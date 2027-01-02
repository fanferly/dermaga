// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the tab bar: colours, names, order, menus, the list and activity. */

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, profileDir, relaunch, dialogButton, see, type } = ctx;
  const page = () => ctx.page;
  const profile = profileDir('p-tabs');
  const tabs = () => page().locator('.tab');
  const labels = () => page().locator('.tab .label').allInnerTexts();
  const subs = () => page().locator('.tab .sub').allInnerTexts();
  const current = () => page().evaluate(() => Tabs.current()?.id);
  const tab = (i) => tabs().nth(i);
  const connected = () => page().waitForSelector('.tab.active.connected', { timeout: 20000 });
  const open = async (name) => {
    const before = await tabs().count();
    await page().dblclick(`#tree .row.server:has(.label:text-is("${name}"))`);
    if (before === 0) await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 4000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
  };
  const item = (name) => page().getByRole('menuitem', { name, exact: true });
  const closeAll = async () => {
    while (await tabs().count()) {
      const n = await tabs().count();
      await page().locator('.tab.active button').click();
      await page().waitForSelector('dialog[open]', { timeout: 500 }).then(() => dialogButton('Close tab').click(), () => {});
      await until(async () => (await tabs().count()) < n, 'tab closed');
    }
  };

  await step('tabs: group colour on top, one element per tab, names told apart', async () => {
    await relaunch(profile);
    await page().evaluate(async (s) => {
      const group = await window.dermaga.saveFolder({ name: 'Production', color: 'orange' });
      await window.dermaga.saveServer({ ...s, name: 'web', folderId: group.id });
      await window.dermaga.saveServer({ ...s, name: 'plain' });
      await window.dermaga.saveServer({ ...s, name: 'web' });
      await Sidebar.reload();
    }, { host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    await open('web');
    await open('plain');
    assert.strictEqual(await tab(0).getAttribute('data-color'), 'orange');
    assert.strictEqual(await tab(1).getAttribute('data-color'), null);
    assert.strictEqual(await tab(0).evaluate((n) => getComputedStyle(n, '::before').backgroundColor), 'rgb(242, 166, 90)');
    assert.deepStrictEqual([await tab(0).evaluate((n) => getComputedStyle(n, '::before').opacity), await tab(1).evaluate((n) => getComputedStyle(n, '::before').opacity)], ['0.55', '1']);
    assert.match(await tab(0).getAttribute('title'), /^web \(Connected\)\nSystem not known yet\nGroup: Production$/);
    assert.deepStrictEqual(await subs(), ['', '']);
    await page().evaluate(() => { window.__tabs = [...document.querySelectorAll('.tab')]; });
    await page().keyboard.press('Control+Tab');
    assert.ok(await page().evaluate(() => [...document.querySelectorAll('.tab')].every((n, i) => n === window.__tabs[i])), 'the tabs were built again');
    /* Two of one name in different folders. */
    await page().locator('.tab', { hasText: 'web' }).click();
    await type('cd /tmp');
    await page().keyboard.press('Control+Shift+T');
    await connected();
    await page().evaluate((id) => Tabs.open(id), await page().evaluate(() => Tabs.all()[0].serverId));
    await connected();
    await until(async () => { const s = await subs(); return s[0] === '/tmp' && s[3] === server.home; }, `folders in the names: ${await subs()}`);
    await type('cd /tmp');
    /* The same folder: numbers. */
    await until(async () => (await subs())[0] === '1' && (await subs())[3] === '2', `numbers: ${await subs()}`);
  });

  await step('tabs: reorder by dragging and Ctrl+Shift+PageUp and PageDown; Esc puts a dragged tab back', async () => {
    const start = await labels();
    assert.deepStrictEqual(start, ['web', 'plain', 'bash', 'web']);
    await tab(1).click();
    await page().keyboard.press('Control+Shift+PageDown');
    assert.deepStrictEqual(await labels(), ['web', 'bash', 'plain', 'web']);
    await page().keyboard.press('Control+Shift+PageUp');
    await page().keyboard.press('Control+Shift+PageUp');
    await page().keyboard.press('Control+Shift+PageUp');
    assert.deepStrictEqual(await labels(), ['plain', 'web', 'bash', 'web']);
    const from = await tab(0).boundingBox();
    const to = await tab(2).boundingBox();
    await page().mouse.move(from.x + 40, from.y + 20);
    await page().mouse.down();
    await page().mouse.move(to.x + to.width - 20, to.y + 20, { steps: 8 });
    assert.deepStrictEqual(await labels(), ['web', 'bash', 'plain', 'web']);
    await page().keyboard.press('Escape');
    await page().mouse.up();
    assert.deepStrictEqual(await labels(), ['plain', 'web', 'bash', 'web']);
    await page().mouse.move(from.x + 40, from.y + 20);
    await page().mouse.down();
    await page().mouse.move(to.x + to.width - 20, to.y + 20, { steps: 8 });
    await page().mouse.up();
    assert.deepStrictEqual(await labels(), ['web', 'bash', 'plain', 'web']);
  });

  await step('tabs: activity and bell on a tab that is not on screen, gone once it is opened', async () => {
    const bash = tab(1);
    await bash.click();
    await type('clear; sleep 1; echo quiet-news');
    await tab(2).click();
    await bash.locator('.activity[data-kind=output]').waitFor();
    assert.strictEqual(await bash.locator('.activity').getAttribute('aria-label'), 'New output');
    assert.ok(await tab(2).locator('.activity').isHidden());
    await bash.click();
    assert.ok(await bash.locator('.activity').isHidden());
    await type("clear; sleep 1; printf '\\a'; echo rang");
    await tab(2).click();
    await bash.locator('.activity[data-kind=bell] svg').waitFor();
    await shot('tabs-activity');
    await bash.click();
    assert.ok(await bash.locator('.activity').isHidden());
  });

  await step('tabs: the menu duplicates, reconnects and closes the others', async () => {
    await tab(2).click({ button: 'right' });
    assert.ok(await item('Reconnect').isDisabled());
    await item('Duplicate tab').click();
    await connected();
    assert.deepStrictEqual(await labels(), ['web', 'bash', 'plain', 'plain', 'web']);
    await type('exit');
    await page().waitForSelector('.tab.active.closed');
    await tab(3).click({ button: 'right' });
    await item('Reconnect').click();
    await connected();
    /* From the keyboard. */
    await tab(1).focus();
    await page().keyboard.press('Shift+F10');
    await item('Close others').waitFor();
    await page().keyboard.press('Escape');
    await tab(1).click({ button: 'right' });
    await item('Close others').click();
    for (let i = 0; i < 4; i++) {
      await page().waitForSelector('dialog[open]');
      await dialogButton('Close tab').click();
      await until(async () => (await page().locator('dialog[open]').count()) === 0 || true, 'next');
      await sleep(150);
    }
    await until(async () => (await tabs().count()) === 1, 'others closed');
    assert.deepStrictEqual(await labels(), ['bash']);
  });

  await step('tabs: more than fit are scrolled with an edge shade; the list counts and searches them', async () => {
    await closeAll();
    assert.ok(await page().locator('#btn-tabs').isHidden());
    for (let i = 0; i < 9; i++) await page().keyboard.press('Control+Shift+T');
    await until(async () => (await tabs().count()) === 9, 'nine tabs');
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'needle server', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    await open('needle server');
    await size(900, 560);
    const wrap = () => page().locator('#tabwrap').getAttribute('class');
    await until(async () => /more-left/.test(await wrap()) && !/more-right/.test(await wrap()), 'shade on the left');
    await shot('tabs-overflow-min');
    /* However narrow, the number that tells tabs of one name apart is all there. */
    assert.deepStrictEqual(await page().evaluate(() => [...document.querySelectorAll('.tab .sub.number')].map((n) => {
      const [own, room] = [n.getBoundingClientRect(), n.parentNode.getBoundingClientRect()];
      return own.width > 3 && own.right <= room.right + 1 && n.scrollWidth <= Math.ceil(own.width);
    })), Array(9).fill(true));
    await page().locator('#tabs').evaluate((n) => { n.scrollLeft = 0; });
    await until(async () => /more-right/.test(await wrap()) && !/more-left/.test(await wrap()), 'shade on the right');
    assert.strictEqual(await page().locator('#btn-tabs').innerText(), '10');
    await page().click('#btn-tabs');
    /* In this narrow window the two text buttons are in the list as well. */
    assert.strictEqual(await page().locator('#menu [role^=menuitem]').count(), 12);
    assert.ok(await page().locator('#btn-larger').isHidden());
    await page().keyboard.type('needle');
    assert.strictEqual(await page().locator('#menu [role^=menuitem]:visible').count(), 1);
    await shot('tabs-list');
    await tab(0).evaluate(() => {});
    await page().keyboard.press('Enter');
    assert.strictEqual(await page().locator('#menu').count(), 0);
    assert.strictEqual(await page().locator('.tab.active .label').innerText(), 'needle server');
    await page().click('#btn-tabs');
    await page().keyboard.press('ArrowDown');
    await page().keyboard.press('Enter');
    assert.strictEqual(await page().locator('.tab.active .label').innerText(), 'bash');
    await size(1280, 800);
  });

  await step('find: how many matches and which one, and when there are none', async () => {
    await type('clear; echo order-1; echo order-2; echo order-3');
    await see('order-3');
    await sleep(200);
    await page().keyboard.press('Control+Shift+F');
    const count = () => page().locator('#find-count').innerText();
    assert.strictEqual(await page().locator('#find-count').getAttribute('role'), 'status');
    await page().keyboard.type('order-');
    await until(async () => /^\d+ of 3$/.test(await count()), `matches: ${await count()}`);
    const first = await count();
    await page().keyboard.press('Enter');
    await until(async () => (await count()) !== first, 'the next one');
    await shot('tabs-find');
    await page().fill('#find-input', 'nothing like it');
    await until(async () => (await count()) === 'No results', 'none');
    assert.strictEqual(await page().locator('#find-input.missing').count(), 1);
    await page().press('#find-input', 'Escape');
    assert.strictEqual(await page().locator('#findbar').isVisible(), false);
    assert.strictEqual(await page().evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea')), true);
    await closeAll();
  });

  await step('the notice of an ended session lies over the terminal without resizing it', async () => {
    await page().keyboard.press('Control+Shift+T');
    await connected();
    const rows = () => page().evaluate(() => Tabs.current().term.rows);
    const before = await rows();
    await type('exit');
    await page().waitForSelector('.term-pane.active .term-status:visible');
    assert.strictEqual(await rows(), before);
    await closeAll();
  });
};
