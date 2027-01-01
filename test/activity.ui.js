// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the strip at the bottom, the activity panel and what transfers offer there. */

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-activity');
  const log = path.join(work, 'notifications.log');
  const connected = () => page().waitForSelector('.tab.active.connected', { timeout: 20000 });
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const termSize = () => page().evaluate(() => { const t = Tabs.current().term; return `${t.cols}x${t.rows}`; });
  const height = (sel) => page().locator(sel).evaluate((n) => Math.round(n.getBoundingClientRect().height));
  const strip = (name) => page().locator(`#strip-${name}`);
  const panel = () => page().locator('#activity');
  const row = (name) => page().locator('.transfer', { hasText: name });
  const names = () => page().locator('.transfer .label').allInnerTexts();
  const jobs = (list) => page().evaluate((rows) => Transfers.update(Tabs.current().id, rows.map((r) => ({ dir: 'up', size: 1000, done: 0, state: 'done', error: '', speed: 0, src: '/a', dst: '/nowhere/x', ...r }))), list);
  const upload = async (files) => {
    await page().evaluate(() => document.body.append(Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: 'test-files', hidden: true })));
    await page().setInputFiles('#test-files', files);
    await page().evaluate(async (dir) => {
      const input = document.getElementById('test-files');
      await window.dermaga.uploadDropped(Tabs.current().id, dir, [...input.files]);
      input.remove();
    }, server.home);
  };
  const big = (name) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 1500 * 1024 * 1024);
    return file;
  };
  const sizeOf = (name) => { try { return fs.statSync(path.join(server.home, name)).size; } catch { return -1; } };
  const resizes = () => app().evaluate(() => global.resizes);

  await step('activity: the strip is always there, and the panel only opens when asked', async () => {
    Object.assign(process.env, { DERMAGA_NOTIFY_LOG: log, DERMAGA_NOTIFY_AFTER: '1' });
    try { await relaunch(profile); } finally { delete process.env.DERMAGA_NOTIFY_LOG; delete process.env.DERMAGA_NOTIFY_AFTER; }
    assert.strictEqual(await height('#strip'), 28);
    assert.strictEqual(await strip('transfers').innerText(), 'No transfers');
    assert.ok(!(await panel().isVisible()) && !(await strip('editing').isVisible()) && !(await strip('messages').isVisible()));
    /* The smallest window with the panel open and as tall as it gets: the brand is never behind it. */
    const seen = (selector) => page().evaluate((sel) => {
      const node = document.querySelector(sel);
      const r = node.getBoundingClientRect();
      const box = document.querySelector('#empty').getBoundingClientRect();
      const at = (x, y) => node.contains(document.elementFromPoint(x, y));
      return r.height > 0 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5
        && at(r.left + r.width / 2, r.top + 2) && at(r.left + r.width / 2, r.bottom - 2);
    }, selector);
    await size(900, 560);
    await strip('transfers').click();
    for (const localOpen of [false, true]) {
      await page().evaluate(async (on) => { await App.save({ activityHeight: 600, localOpen: on, panelOpen: true }); App.relayout(); }, localOpen);
      await sleep(300);
      assert.ok(await seen('#empty .welcome-foot img'), `the Lumiera logo, This PC ${localOpen}`);
    }
    await page().evaluate(async () => { await App.save({ localOpen: false }); App.relayout(); });
    await sleep(300);
    assert.ok(await seen('#empty .welcome-foot label'), 'the check box too');
    const gap = await page().evaluate(() => { const [box, text] = document.querySelector('#empty label.check').children; return text.getBoundingClientRect().left - box.getBoundingClientRect().right; });
    assert.ok(Math.abs(gap - 8) < 1, `gap ${gap}`);
    await shot('a00-welcome-panel-smallest');
    await page().keyboard.press('Escape');
    await page().locator('#activity-close').click().catch(() => {});
    assert.strictEqual(await page().evaluate(() => document.querySelector('#empty').style.bottom), '');
    await page().evaluate(async () => { await App.save({ activityHeight: 176, localOpen: false }); App.relayout(); });
    await size(1280, 800);
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'web', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    await page().dblclick('#tree .row.server');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 4000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await until(async () => (await page().locator('#strip-connection').innerText()) === 'web connected', 'connection in the strip');
    await app().evaluate(({ ipcMain }) => { global.resizes = []; ipcMain.on('session:resize', (_e, _id, c, r) => global.resizes.push(`${c}x${r}`)); });
    await jobs([{ id: 500, name: 'quiet', state: 'failed', error: 'Permission denied' }]);
    assert.ok(!(await panel().isVisible()), 'a failure does not open the panel');
    assert.strictEqual(await strip('messages').innerText(), '1 failed');
    await shot('a01-strip-failed');
  });

  await step('activity: one panel to the right: the panel lies over the window; Escape closes it', async () => {
    const before = await termSize();
    const tall = await height('#app');
    await strip('transfers').click();
    assert.ok(await panel().isVisible());
    assert.ok(await panel().evaluate((n) => n.classList.contains('float')));
    assert.strictEqual(await height('#app'), tall);
    assert.strictEqual(await strip('transfers').getAttribute('aria-expanded'), 'true');
    const [bottom, top] = await page().evaluate(() => [document.querySelector('#activity').getBoundingClientRect().bottom, document.querySelector('#strip').getBoundingClientRect().top]);
    assert.ok(Math.abs(bottom - top) < 1.5, `${bottom} ${top}`);
    await sleep(300);
    assert.deepStrictEqual([await termSize(), await resizes()], [before, []]);
    await shot('a02-panel-float-1280');
    await page().locator('#activity-transfers').focus();
    await page().keyboard.press('ArrowRight');
    assert.ok(await page().locator('#editing-empty').isVisible());
    await page().keyboard.press('ArrowRight');
    assert.match(await page().locator('#message-list').innerText(), /quiet: Permission denied/);
    assert.strictEqual(await strip('messages').innerText(), 'Messages');
    await shot('a03-panel-messages');
    await page().keyboard.press('Escape');
    assert.ok(!(await panel().isVisible()));
    assert.strictEqual(await page().evaluate(() => document.activeElement.id), 'strip-messages');
  });

  await step('activity: with This PC open the panel takes room from the file panels, not the terminal', async () => {
    await page().click('[data-act=local]');
    await page().locator('#localpanel').waitFor();
    await sleep(500);
    const before = [await termSize(), await height('#terminals'), await height('#panel')];
    await app().evaluate(() => { global.resizes = []; });
    await strip('transfers').click();
    await sleep(300);
    assert.ok(!(await panel().evaluate((n) => n.classList.contains('float'))));
    assert.deepStrictEqual([await termSize(), await height('#terminals')], before.slice(0, 2));
    assert.ok(await height('#panel') <= before[2] - 170, `${await height('#panel')} ${before[2]}`);
    await shot('a04-panel-docked-1280');
    const tall = await height('#activity');
    await page().locator('#activity-split').focus();
    await page().keyboard.press('ArrowUp');
    await until(async () => (await height('#activity')) === tall + 10, 'taller');
    await until(() => settings().activityHeight === tall + 10, 'height saved');
    const handle = await page().locator('#activity-split').boundingBox();
    await page().mouse.move(handle.x + 100, handle.y + handle.height / 2);
    await page().mouse.down();
    await page().mouse.move(handle.x + 100, 10, { steps: 4 });
    await page().mouse.up();
    assert.ok(await height('#activity') <= Math.round(800 * 0.35), `${await height('#activity')}`);
    await page().locator('#activity-split').dblclick();
    await until(async () => (await height('#activity')) === 176, 'default height');
    assert.deepStrictEqual([await termSize(), await resizes()], [before[0], []]);
    await size(900, 560);
    await shot('a05-panel-min');
    await size(1280, 800);
    await page().click('#activity-close');
    await page().click('[data-act=local]');
  });

  await step('activity: a transfer pauses, stays put, resumes; Pause all and Cancel all; the strip counts', async () => {
    await page().click('#transfer-clear', { force: true }).catch(() => {});
    await page().evaluate(() => Transfers.drop(Tabs.current().id));
    await strip('transfers').click();
    await upload([big('paused-one.bin'), big('waiting-two.bin'), big('waiting-three.bin')]);
    await row('paused-one').locator('.pause').waitFor();
    await until(async () => /3 transfers/.test(await strip('transfers').innerText()), 'strip count');
    await until(async () => /(s|min) left/.test(await row('paused-one').locator('.state').innerText()), 'time left');
    assert.match(await strip('transfers').innerText(), /3 transfers, \d+ (s|min) left/);
    await shot('a06-transfers-running');
    await page().click('#transfer-pause');
    await until(async () => (await page().locator('.transfer.paused').count()) === 3, 'all paused');
    assert.strictEqual(await strip('transfers').innerText(), '3 transfers paused');
    assert.strictEqual(await page().locator('#transfer-pause').innerText(), 'Resume all');
    await sleep(500);
    const listed = () => fs.readdirSync(server.home).filter((f) => f.startsWith('paused-one') || f.startsWith('.paused-one'));
    const bytes = () => listed().reduce((sum, f) => sum + sizeOf(f), 0);
    const held = bytes();
    await sleep(800);
    assert.strictEqual(bytes(), held, `${listed()}`);
    await shot('a07-transfers-paused');
    await sleep(350);
    await row('paused-one').locator('.pause').click();
    await until(() => bytes() > held, 'moving again');
    await until(async () => (await page().locator('.transfer.paused').count()) === 2, 'one resumed');
    await page().click('#transfer-cancel');
    await until(async () => (await page().locator('.transfer.cancelled').count()) === 3, 'all cancelled');
    await until(() => !fs.readdirSync(server.home).some((f) => /paused-one|waiting-/.test(f)), 'parts removed');
    assert.strictEqual(await strip('transfers').innerText(), '3 transfers finished');
    await page().click('#transfer-clear');
    assert.strictEqual(await strip('transfers').innerText(), 'No transfers');
    assert.ok(await page().locator('#transfer-empty').isVisible());
  });

  await step('activity: filter, Retry failed, the row menu, and a message for each failure', async () => {
    await app().evaluate(({ ipcMain }) => { global.retried = []; ipcMain.on('transfer:retry', (_e, _tab, id) => global.retried.push(id)); });
    await jobs([{ id: 601, name: 'done-one' }, { id: 602, name: 'active-one', state: 'active', done: 250, speed: 10 },
      { id: 603, name: 'failed-one', state: 'failed', error: 'Disk full' }, { id: 604, name: 'half-one', state: 'incomplete', error: 'Incomplete: partly written' },
      { id: 605, name: 'paused-row', state: 'paused' }]);
    assert.strictEqual(await row('active-one').locator('.state').innerText(), '1 min left');
    const press = (name) => page().locator(`#transfer-filter [data-filter=${name}]`).click();
    await press('active');
    assert.deepStrictEqual(await names(), ['active-one', 'paused-row']);
    await press('failed');
    assert.deepStrictEqual(await names(), ['failed-one', 'half-one']);
    assert.strictEqual(await page().locator('#transfer-filter [data-filter=failed]').getAttribute('aria-pressed'), 'true');
    await press('all');
    assert.strictEqual((await names()).length, 5);
    await page().click('#transfer-retry');
    await until(async () => (await app().evaluate(() => global.retried.length)) === 2, 'two retried');
    assert.deepStrictEqual(await app().evaluate(() => global.retried), [603, 604]);
    await row('failed-one').locator('.more').click();
    await page().getByRole('menuitem', { name: 'Copy error' }).click();
    await until(async () => (await app().evaluate(({ clipboard }) => clipboard.readText())) === 'failed-one: Disk full', 'copied');
    await row('done-one').click({ button: 'right' });
    assert.ok(await page().getByRole('menuitem', { name: 'Copy error' }).isDisabled());
    await page().keyboard.press('Escape');
    await page().click('#activity-messages');
    assert.match(await page().locator('#message-list').innerText(), /failed-one: Disk full[\s\S]*web/);
    await page().click('#message-clear');
    assert.strictEqual(await page().locator('#message-list').innerText(), 'No messages.');
    assert.ok(!(await strip('messages').isVisible()));
    await page().evaluate(() => { toast('Kept for later'); for (let i = 0; i < 210; i++) Activity.message(`note ${i}`); document.querySelector('#toasts').replaceChildren(); });
    assert.strictEqual(await page().locator('#message-list .message').count(), 200);
    await page().click('#message-clear');
    await page().click('#activity-transfers');
    await page().evaluate(() => Transfers.drop(Tabs.current().id));
    await page().click('#activity-close');
  });

  await step('activity: a long transfer is told about only while the window is away, and only if wanted', async () => {
    const small = (name) => { const f = path.join(work, name); fs.writeFileSync(f, 'x'.repeat(5 * 1024 * 1024)); return f; };
    const told = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    const run = async (name, focused) => {
      await app().evaluate(({ BrowserWindow }, f) => { BrowserWindow.getAllWindows()[0].isFocused = () => f; }, focused);
      await upload([small(name)]);
      await until(() => sizeOf(name) === 5 * 1024 * 1024, 'uploaded');
      await sleep(600);
    };
    await run('seen.bin', true);
    assert.deepStrictEqual(told(), []);
    await run('away.bin', false);
    await until(() => told().length === 1, 'told');
    assert.deepStrictEqual(told()[0], { title: 'Transfer finished', body: told()[0].body });
    assert.match(told()[0].body, /away\.bin/);
    assert.ok(!told()[0].body.includes(server.home));
    await page().evaluate(() => window.dermaga.setSettings({ notifyTransfers: false }));
    await run('unwanted.bin', false);
    assert.strictEqual(told().length, 1);
    await page().evaluate(() => window.dermaga.setSettings({ notifyTransfers: true }));
    await app().evaluate(({ BrowserWindow }) => { delete BrowserWindow.getAllWindows()[0].isFocused; });
  });
};
