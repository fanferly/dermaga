// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps with far more, and far stranger, data than usual, in the smallest window. */

module.exports = async (ctx) => {
  const { step, shot, size, until, assert, fs, path, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const profile = profileDir('p-extreme');
  const LONG = 'a-very-long-server-name-that-goes-on-and-on-'.repeat(4);
  const ODD = ['📦🚀 גיבוי של השרת', 'مخدم النسخ الاحتياطي', 'evil\u202Egpj.exe', '<img src=x onerror=alert(1)>', LONG];
  /* Nothing may push the window wider than it is, and these stay inside it. */
  const fits = async (selectors, { across = false } = {}) => {
    const bad = await page().evaluate(([list, sideways]) => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push(`page ${document.documentElement.scrollWidth} > ${innerWidth}`);
      for (const sel of list) {
        for (const n of document.querySelectorAll(sel)) {
          const r = n.getBoundingClientRect();
          if (r.width && (r.left < -1 || r.right > innerWidth + 1 || (!sideways && (r.top < -1 || r.bottom > innerHeight + 1)))) out.push(`${sel} ${JSON.stringify(r.toJSON())}`);
        }
      }
      return out.slice(0, 5);
    }, [selectors, across]);
    assert.deepStrictEqual(bad, []);
  };
  const overlapping = (sel) => page().evaluate((s) => {
    const boxes = [...document.querySelectorAll(s)].map((n) => n.getBoundingClientRect()).filter((r) => r.width);
    return boxes.some((a, i) => boxes.some((b, j) => j > i && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1));
  }, sel);

  await step('extreme: 130 servers, long and odd names, in the smallest window', async () => {
    fs.writeFileSync(path.join(profile, 'settings.json'), '{"updateCheck":false}');
    await relaunch(profile);
    await page().evaluate(async (names) => {
      const group = await window.dermaga.saveFolder({ name: names[0].repeat(3), color: 'pink' });
      for (let i = 0; i < 130; i++) {
        await window.dermaga.saveServer({ name: i < names.length ? names[i] : `node-${i}`, host: `node-${i}.example`, username: 'demo', auth: 'password', folderId: i < 40 ? group.id : null });
      }
      await Sidebar.reload();
    }, ODD);
    assert.strictEqual(await page().locator('#tree img').count(), 0);
    await size(900, 560);
    await fits(['#sidebar', '#tabbar button', '#strip button']);
    await fits(['#tree .row'], { across: true });
    await page().click('#btn-import');
    await page().getByRole('menuitem', { name: 'Export connections…' }).click();
    await page().getByRole('radio', { name: 'Selected servers' }).check();
    assert.strictEqual(await page().locator('.export-list .export-server').count(), 130);
    await fits(['dialog', 'dialog button', '.export-list']);
    await shot('x01-export-130-min');
    await dialogButton('Cancel').click();
  });

  await step('extreme: 32 tabs with odd names scroll, list and search', async () => {
    await page().evaluate(async (names) => {
      for (let i = 0; i < 32; i++) await Tabs.openLocal();
      Tabs.all().forEach((t, i) => { if (i < names.length) { t.title = names[i]; } });
      Tabs.render();
    }, ODD);
    await until(async () => (await page().locator('.tab').count()) === 32, '32 tabs');
    await page().waitForSelector('.tab.active.connected', { timeout: 20000 });
    await fits(['#tabbar button:not(#tabs button)', '.tab.active', '.tab.active button']);
    assert.ok(await page().locator('#tabs').evaluate((n) => n.scrollWidth > n.clientWidth && n.scrollLeft > 0));
    assert.strictEqual(await page().locator('#btn-tabs').innerText(), '32');
    await shot('x02-32-tabs-min');
    await page().click('#btn-tabs');
    await fits(['#menu']);
    await shot('x03-tab-list-min');
    await page().keyboard.type('גיבוי');
    await until(async () => (await page().locator('#menu button:visible', { hasText: 'גיבוי' }).count()) === 1, 'search');
    await page().keyboard.press('Escape');
    await page().click('#btn-split');
    await fits(['#menu']);
    await page().keyboard.press('Escape');
    await page().evaluate(() => Tabs.splitMenu());
    await page().getByRole('menuitem', { name: 'Same server again', exact: true }).click();
    await until(async () => (await page().locator('.term-pane.shown').count()) === 2, 'split');
    await fits(['.term-pane.shown', '.pane-head', '#tabbar button:not(#tabs button)']);
    await shot('x04-split-min');
    await page().keyboard.press('Control+Shift+F');
    await page().fill('#find-input', 'root');
    const over = await page().evaluate(() => {
      const bar = document.querySelector('#findbar').getBoundingClientRect();
      const pane = Tabs.current().pane.getBoundingClientRect();
      return bar.left >= pane.left - 1 && bar.right <= pane.right + 1 ? '' : JSON.stringify([bar.toJSON(), pane.toJSON()]);
    });
    assert.strictEqual(over, '', 'find stays over its pane');
    await shot('x04-find-min');
    await page().keyboard.press('Escape');
  });

  await step('extreme: 260 transfers and 100 messages, and less motion', async () => {
    await page().emulateMedia({ reducedMotion: 'reduce' });
    await page().evaluate((names) => {
      const id = Tabs.current().id;
      Transfers.update(id, Array.from({ length: 260 }, (_, i) => ({ id: i + 1, name: i < names.length ? names[i] : `file-${i}.bin`, dir: i % 2 ? 'up' : 'down', size: 2 ** 40, done: 2 ** 39,
        state: ['done', 'active', 'queued', 'paused', 'failed'][i % 5], error: i % 5 === 4 ? 'Permission denied '.repeat(20) : '', speed: 1, src: '/a', dst: '/b/c' })));
    }, ODD);
    await page().click('#strip-transfers');
    assert.strictEqual(await page().locator('.transfer').count(), 200);
    await fits(['#activity', '#activity header button', '#strip button']);
    await fits(['.transfer button'], { across: true });
    assert.ok(!(await overlapping('#activity header button')), 'buttons of the panel');
    assert.ok(!(await overlapping('#strip > *')), 'items of the strip');
    await shot('x05-260-transfers-min');
    await page().click('#activity-messages');
    await fits(['#activity']);
    await fits(['.message'], { across: true });
    await shot('x06-messages-min');
    await page().click('#activity-close');
    await page().click('#btn-settings');
    assert.strictEqual(await page().evaluate(() => document.getAnimations().length), 0, 'no motion');
    await fits(['dialog', 'dialog button']);
    await dialogButton('Done').click();
    assert.strictEqual(await page().locator('dialog, .ghost').count(), 0);
    await page().emulateMedia({ reducedMotion: null });
    await size(1280, 800);
    await shot('x07-extreme-1280');
  });
};
