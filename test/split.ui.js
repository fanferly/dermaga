// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the split terminal: two panes, each its own session and size. */

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-split');
  const tabs = () => page().locator('.tab');
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const connected = () => page().waitForSelector('.tab.active.connected', { timeout: 20000 });
  const panes = () => page().evaluate(() => [...document.querySelectorAll('.term-pane.shown')].map((p) => {
    const r = p.getBoundingClientRect();
    const t = Tabs.get(p.dataset.tab);
    return { id: t.id, title: t.title, slot: p.dataset.slot || '', active: p.classList.contains('active'), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), cols: t.term.cols, rows: t.term.rows };
  }).sort((a, b) => a.slot.localeCompare(b.slot)));
  const sizes = async () => (await panes()).map((p) => `${p.cols}x${p.rows}`);
  const screen = (id) => page().evaluate((i) => document.querySelector(`.term-pane[data-tab="${i}"] .xterm-rows`).textContent.replace(/\u00a0/g, ' '), id);
  const see = (id, text) => until(async () => (await screen(id)).includes(text), `"${text}" in pane`);
  const run = async (command) => { await page().keyboard.type(command); await page().keyboard.press('Enter'); };
  const item = (name, role = 'menuitem') => page().getByRole(role, { name, exact: true });
  const splitMenu = async () => { await page().click('#btn-split'); await page().waitForSelector('#menu'); };
  const sent = () => app().evaluate(() => global.resizes);
  const count = () => app().evaluate(({ ipcMain }) => {
    global.resizes = [];
    if (!global.counting) ipcMain.on('session:resize', (_e, id, cols, rows) => global.resizes.push([id, cols, rows]));
    global.counting = true;
  });
  const stty = async (tag) => {
    await run(`clear; echo ${tag} $(stty size) END`);
    const id = await page().evaluate(() => Tabs.current().id);
    await until(async () => new RegExp(`${tag} \\d+ \\d+ END`).test(await screen(id)), 'stty');
    const [, rows, cols] = (await screen(id)).match(new RegExp(`${tag} (\\d+) (\\d+) END`));
    return `${cols}x${rows}`;
  };
  let a;
  let b;

  await step('split: "Same server again" opens a second session beside the first', async () => {
    await relaunch(profile);
    assert.ok(await page().locator('#btn-split').isDisabled());
    await page().evaluate(async (s) => { await window.dermaga.saveServer(s); await Sidebar.reload(); },
      { name: 'web', host: '127.0.0.1', port: server.port, username: server.user, auth: 'key', keyPath: server.key });
    await page().dblclick('#tree .row.server');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 4000 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await run('echo first-$((1+1))');
    await splitMenu();
    assert.strictEqual(await page().locator('#menu .menu-heading').innerText(), 'Split with');
    assert.strictEqual(await item('Side by side', 'menuitemcheckbox').getAttribute('aria-checked'), 'true');
    await item('Same server again').click();
    await connected();
    await until(async () => (await panes()).length === 2, 'two panes');
    const [left, right] = await panes();
    [a, b] = [left.id, right.id];
    assert.ok(a !== b && right.active && !left.active && left.y === right.y && left.x + left.w < right.x + 1, JSON.stringify([left, right]));
    assert.ok(Math.abs(left.w - right.w) <= 2);
    await see(a, 'first-2');
    assert.strictEqual(await tabs().count(), 2);
    assert.strictEqual(await page().locator('.term-pane[data-slot=a] .pane-head .label').innerText(), 'web');
    assert.strictEqual(await page().locator('#btn-split').getAttribute('aria-pressed'), 'true');
  });

  await step('split: typing goes to the focused pane only, and each has its own size', async () => {
    await run('echo only-in-the-right-$((2+2))');
    await see(b, 'only-in-the-right-4');
    assert.ok(!(await screen(a)).includes('only-in-the-right'));
    await page().keyboard.press('Control+Shift+O');
    assert.strictEqual((await panes())[0].active, true);
    assert.strictEqual(await page().evaluate(() => document.activeElement.closest('.term-pane').dataset.tab), a);
    await run('echo only-in-the-left-$((3+3))');
    await see(a, 'only-in-the-left-6');
    assert.ok(!(await screen(b)).includes('only-in-the-left'));
    await page().locator('.term-pane[data-slot=b] .xterm-screen').click();
    assert.strictEqual((await panes())[1].active, true);
    const before = await sizes();
    assert.strictEqual(await stty('R'), before[1]);
    await page().keyboard.press('Control+Shift+O');
    assert.strictEqual(await stty('L'), before[0]);
    await shot('split-side-by-side-1280');
  });

  await step('split: the bar is dragged, keyed and double clicked; sizes are not sent over and over', async () => {
    await count();
    const bar = await page().locator('#split-bar').boundingBox();
    const [left] = await panes();
    await page().mouse.move(bar.x + bar.width / 2, bar.y + 100);
    await page().mouse.down();
    const start = Date.now();
    await page().mouse.move(bar.x - 100, bar.y + 100, { steps: 30 });
    await page().mouse.up();
    const took = Date.now() - start;
    await sleep(400);
    const dragged = await panes();
    assert.ok(Math.abs(dragged[0].w - (left.w - 100)) < 12, `${left.w} ${dragged[0].w}`);
    /* At once, then at most every 120 ms while dragging. */
    const list = await sent();
    for (const id of [a, b]) assert.ok(list.filter((r) => r[0] === id).length <= Math.ceil(took / 120) + 2, `${list.length} sizes in ${took} ms`);
    assert.strictEqual(await stty('D'), (await sizes())[0]);
    /* Far to the side each pane keeps about 20 columns. */
    const now = await page().locator('#split-bar').boundingBox();
    await page().mouse.move(now.x + 2, now.y + 100);
    await page().mouse.down();
    await page().mouse.move(10, now.y + 100, { steps: 5 });
    await page().mouse.up();
    await sleep(300);
    let [l] = await panes();
    assert.ok(l.cols >= 19 && l.cols <= 22, `${l.cols} columns`);
    await page().dblclick('#split-bar', { position: { x: 2, y: 60 } });
    await sleep(300);
    const half = await panes();
    assert.ok(Math.abs(half[0].w - half[1].w) <= 2);
    await page().locator('#split-bar').focus();
    await page().keyboard.press('ArrowLeft');
    await page().keyboard.press('Shift+ArrowLeft');
    assert.ok((await panes())[0].w < half[0].w - 20);
    await page().keyboard.press('ArrowRight');
    await page().keyboard.press('Shift+ArrowRight');
    assert.ok(Math.abs((await panes())[0].w - half[0].w) <= 2);
  });

  await step('split: stacked is remembered; a narrow window stacks for the time being; Swap', async () => {
    await splitMenu();
    await item('Stacked', 'menuitemcheckbox').click();
    await sleep(300);
    let [top, bottom] = await panes();
    assert.ok(top.x === bottom.x && top.y < bottom.y && Math.abs(top.h - bottom.h) <= 2, JSON.stringify([top, bottom]));
    await until(() => settings().splitDirection === 'col', 'saved');
    await page().locator('.term-pane[data-slot=a] .xterm-screen').click();
    assert.strictEqual(await stty('S'), `${top.cols}x${(await panes())[0].rows}`);
    await shot('split-stacked-1280');
    await splitMenu();
    await item('Side by side', 'menuitemcheckbox').click();
    await size(900, 560);
    await page().evaluate(() => App.togglePanel());
    await sleep(300);
    const narrow = await panes();
    const room = await page().locator('#terminals').evaluate((n) => n.clientWidth);
    await page().evaluate(() => App.togglePanel());
    await sleep(400);
    const tight = await panes();
    assert.ok(tight[0].x === tight[1].x && tight[0].y < tight[1].y, `not stacked: ${JSON.stringify(tight)}`);
    assert.ok(narrow[0].y === narrow[1].y, `${room}: ${JSON.stringify(narrow)}`);
    await shot('split-narrow-min');
    assert.strictEqual(settings().splitDirection, 'row');
    await size(1280, 800);
    [top, bottom] = await panes();
    assert.strictEqual(top.y, bottom.y);
    await splitMenu();
    await item('Swap').click();
    assert.deepStrictEqual((await panes()).map((p) => p.id), [b, a]);
    await see(a, 'S ');
  });

  await step('split: a pane keeps scrollback and selection when another tab takes its place', async () => {
    await page().locator('.term-pane.active .xterm-screen').click();
    await run('clear; seq 1 300');
    await see(await page().evaluate(() => Tabs.current().id), '300');
    const id = await page().evaluate(() => Tabs.current().id);
    await page().evaluate(() => Tabs.current().term.select(0, 5, 3));
    const kept = await page().evaluate(() => [Tabs.current().term.buffer.active.length, Tabs.current().term.getSelection()]);
    await page().keyboard.press('Control+Shift+T');
    await connected();
    const third = await page().evaluate(() => Tabs.current().id);
    let now = await panes();
    assert.strictEqual(now.length, 2);
    assert.ok(now.some((p) => p.id === third && p.active) && !now.some((p) => p.id === id), JSON.stringify(now));
    await page().locator(`.tab[data-id="${id}"]`).click();
    assert.deepStrictEqual(await page().evaluate(() => [Tabs.current().term.buffer.active.length, Tabs.current().term.getSelection()]), kept);
    /* A tab already shown beside only takes the focus. */
    now = await panes();
    const beside = now.find((p) => !p.active).id;
    await page().locator(`.tab[data-id="${beside}"]`).click();
    assert.deepStrictEqual((await panes()).map((p) => p.id), now.map((p) => p.id));
    assert.strictEqual(await page().evaluate(() => Tabs.current().id), beside);
  });

  await step('split: server and local side by side; the panels follow the focus and nothing is resized', async () => {
    await page().click('[data-act=local]', { timeout: 3000 }).catch(async () => {
      await page().locator(`.tab[data-id="${a}"]`).click();
      await page().click('[data-act=local]');
    });
    const local = await page().evaluate(() => Tabs.all().find((t) => t.shell).id);
    await page().locator(`.tab[data-id="${a}"]`).click();
    await page().locator(`.tab[data-id="${local}"]`).click({ button: 'right' });
    await item('Open beside').click();
    await until(async () => (await panes()).some((p) => p.id === local), 'beside');
    await page().locator('#panel').waitFor({ state: 'hidden' });
    await sleep(500);
    const shape = async () => (await panes()).map((p) => `${p.w}x${p.h} ${p.cols}x${p.rows}`);
    const onLocal = await shape();
    await shot('split-ssh-local-1280');
    await count();
    await page().keyboard.press('Control+Shift+O');
    await page().locator('#panel').waitFor({ state: 'visible' });
    await sleep(400);
    assert.deepStrictEqual(await shape(), onLocal);
    assert.strictEqual(await page().locator('#panel .head-name').innerText(), 'web');
    await page().keyboard.press('Control+Shift+O');
    await page().locator('#panel').waitFor({ state: 'hidden' });
    await sleep(400);
    assert.deepStrictEqual(await shape(), onLocal);
    assert.deepStrictEqual(await sent(), []);
    await size(1440, 900);
    await shot('split-ssh-local-1440');
    await size(1280, 800);
    await page().locator(`.tab[data-id="${a}"]`).click();
    await page().click('[data-act=local]');
  });

  await step('split: find searches the focused pane and sits in its corner', async () => {
    await page().locator('.term-pane[data-slot=a] .xterm-screen').click();
    await page().keyboard.press('Control+Shift+F');
    const [left] = await panes();
    const bar = await page().locator('#findbar').boundingBox();
    assert.ok(bar.x + bar.width <= left.x + left.w, `${JSON.stringify(bar)} ${JSON.stringify(left)}`);
    await page().keyboard.press('Escape');
  });

  await step('split: Close split keeps both as tabs; closing one side gives the other the whole room', async () => {
    const before = await tabs().count();
    await splitMenu();
    await item('Close split').click();
    assert.strictEqual((await panes()).length, 1);
    assert.strictEqual(await tabs().count(), before);
    const others = await page().evaluate(() => Tabs.all().filter((t) => t.id !== Tabs.current().id).map((t) => t.id));
    await page().locator(`.tab[data-id="${others[0]}"]`).click({ button: 'right' });
    await item('Open beside').click();
    assert.strictEqual((await panes()).length, 2);
    await page().locator('.tab.active button').click();
    await page().waitForSelector('dialog[open]', { timeout: 800 }).then(() => dialogButton('Close tab').click(), () => {});
    await until(async () => (await tabs().count()) === before - 1, 'closed');
    const left = await panes();
    assert.deepStrictEqual([left.length, left[0].slot, await page().locator('#split-bar').isVisible()], [1, '', false]);
    assert.strictEqual(left[0].w, await page().locator('#terminals').evaluate((n) => n.clientWidth));
  });
};
