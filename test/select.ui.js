// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Selecting with the left button, in both lists: plain clicks and the rubber band. */
module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, connected, see, type, profileDir, relaunch, dialogButton } = ctx;
  const profile = profileDir('p-select');
  const pc = profileDir('pc-select');
  const remote = path.join(server.home, 'select');
  const page = () => ctx.page;

  /* The same names on both sides: a folder, three files, and a folder with many. */
  for (const root of [pc, remote]) {
    fs.mkdirSync(path.join(root, 'aaa'), { recursive: true });
    fs.writeFileSync(path.join(root, 'aaa', 'inner.txt'), 'x');
    for (const name of ['one.txt', 'two.txt', 'three.txt']) fs.writeFileSync(path.join(root, name), name);
    fs.mkdirSync(path.join(root, 'many'));
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(root, 'many', `f${String(i).padStart(3, '0')}`), '');
  }
  server.own(remote);

  const sides = [
    { name: 'local', list: '#locallist', box: '#local-path', count: '#localcount', root: pc },
    { name: 'remote', list: '#filelist', box: '#path', count: '#filecount', root: remote },
  ];
  const row = (side, name) => page().locator(`${side.list} .file[title="${name}"]`);
  const selected = async (side) => (await page().locator(`${side.list} .file.selected`).evaluateAll((n) => n.map((x) => x.title))).sort();
  const countText = (side) => page().locator(side.count).innerText();
  const goto = async (side, dir, first) => {
    await page().click(`${side.box} ~ .edit-path`);
    await page().fill(side.box, dir);
    await page().press(side.box, 'Enter');
    await until(async () => (await page().inputValue(side.box)) === dir && (await row(side, first).count()) === 1, `${side.name} ${dir}`);
  };
  /* Points of a row: on the icon, the name, the space after it and each column. */
  const points = async (side, name) => {
    const box = await row(side, name).boundingBox();
    const part = async (selector) => row(side, name).locator(selector).boundingBox();
    const [icon, label, cell, sizes, date] = await Promise.all(['.ficon', '.label', '.name', '.size', '.date'].map(part));
    const y = box.y + box.height / 2;
    const mid = (b) => ({ x: b.x + b.width / 2, y });
    return { icon: mid(icon), name: mid(label), blank: { x: (label.x + label.width + cell.x + cell.width) / 2, y }, size: { x: sizes.x + sizes.width - 2, y }, date: mid(date), box };
  };
  const click = async (p, modifiers = []) => {
    for (const m of modifiers) await page().keyboard.down(m);
    await page().mouse.move(p.x, p.y);
    await page().mouse.down();
    await page().mouse.up();
    for (const m of modifiers) await page().keyboard.up(m);
  };
  /* Keeps the presses of separate checks from counting as a double click. */
  const pause = () => sleep(550);
  const drag = async (from, to, { hold = false, ctrl = false } = {}) => {
    await pause();
    if (ctrl) await page().keyboard.down('Control');
    await page().mouse.move(from.x, from.y);
    await page().mouse.down();
    await page().mouse.move(to.x, to.y, { steps: 6 });
    if (!hold) await page().mouse.up();
    if (ctrl) await page().keyboard.up('Control');
  };
  const below = async (side) => {
    const list = await page().locator(side.list).boundingBox();
    return { x: list.x + list.width - 40, y: list.y + list.height - 12 };
  };

  await step('selection: connect with both panels', async () => {
    await relaunch(profile);
    await page().evaluate((s) => window.dermaga.saveServer(s), { name: 'Select server', host: '127.0.0.1', port: server.port, username: server.user, startDir: remote });
    await relaunch(profile);
    await page().click('[data-act=local]');
    await page().dblclick('#tree .row.server');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2500 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await see('$');
    await goto(sides[0], pc, 'one.txt');
    await goto(sides[1], remote, 'one.txt');
  });

  await step('a plain left click selects a row anywhere on it, in both panels', async () => {
    for (const side of sides) {
      for (const part of ['icon', 'name', 'blank', 'size', 'date']) {
        await click(await below(side));
        assert.deepStrictEqual(await selected(side), [], `${side.name} empty click`);
        await pause();
        await click((await points(side, 'two.txt'))[part]);
        assert.deepStrictEqual(await selected(side), ['two.txt'], `${side.name} ${part}`);
        assert.match(await countText(side), /1 selected/);
      }
      /* While the terminal has the keyboard. */
      await click(await below(side));
      await type('');
      await page().locator('.term-pane.active .xterm-screen').click();
      await click((await points(side, 'one.txt')).name);
      assert.deepStrictEqual(await selected(side), ['one.txt'], `${side.name} after the terminal`);
      assert.strictEqual(await page().evaluate((s) => document.activeElement === document.querySelector(s), side.list), true);
      /* The first click right after opening a folder, at the same place as the double click. */
      await pause();
      await row(side, 'aaa').dblclick();
      await row(side, 'inner.txt').waitFor();
      await click((await points(side, 'inner.txt')).name);
      assert.deepStrictEqual(await selected(side), ['inner.txt'], `${side.name} after opening`);
      await goto(side, side.root, 'one.txt');
      await click((await points(side, 'three.txt')).size);
      assert.deepStrictEqual(await selected(side), ['three.txt'], `${side.name} after going back`);
    }
  });

  await step('rubber band from empty space and from beside a name; Ctrl adds; Esc cancels', async () => {
    for (const side of sides) {
      await click(await below(side));
      const one = await points(side, 'one.txt');
      const two = await points(side, 'two.txt');
      const three = await points(side, 'three.txt');
      const order = [...[['one.txt', one], ['two.txt', two], ['three.txt', three]]].sort((a, b) => a[1].box.y - b[1].box.y);
      const [top, middle, bottom] = order;
      /* From below the rows up into the last two. */
      await drag(await below(side), middle[1].blank, { hold: true });
      assert.strictEqual(await page().locator(`${side.list} .band`).count(), 1);
      const band = await page().locator(`${side.list} .band`).boundingBox();
      assert.ok(band.width > 20 && band.height > 30, JSON.stringify(band));
      assert.deepStrictEqual(await selected(side), [middle[0], bottom[0]].sort(), side.name);
      await shot(`s1-band-${side.name}`);
      await page().mouse.up();
      assert.strictEqual(await page().locator(`${side.list} .band`).count(), 0);
      assert.deepStrictEqual(await selected(side), [middle[0], bottom[0]].sort(), `${side.name} stays`);
      /* Ctrl keeps what was selected; started on the date of an unselected row. */
      await drag(top[1].date, { x: top[1].date.x + 30, y: top[1].date.y + 3 }, { ctrl: true });
      assert.deepStrictEqual(await selected(side), ['one.txt', 'three.txt', 'two.txt'], `${side.name} ctrl`);
      /* Without Ctrl the earlier selection goes. */
      await click(await below(side));
      await click(bottom[1].name);
      await drag(top[1].size, { x: top[1].blank.x, y: middle[1].box.y + 6 });
      assert.deepStrictEqual(await selected(side), [top[0], middle[0]].sort(), `${side.name} replaces`);
      /* Esc puts back what was there before the press. */
      await click(await below(side));
      await pause();
      await click(top[1].name);
      await drag(await below(side), middle[1].blank, { hold: true });
      await page().keyboard.press('Escape');
      assert.strictEqual(await page().locator(`${side.list} .band`).count(), 0);
      await page().mouse.up();
      assert.deepStrictEqual(await selected(side), [top[0]], `${side.name} after Esc`);
      /* A plain click on empty space clears. */
      await pause();
      await click(await below(side));
      assert.deepStrictEqual(await selected(side), []);
    }
  });

  await step('dragging the icon, the name or a selected row still moves files', async () => {
    const [localSide, remoteSide] = sides;
    fs.rmSync(path.join(remote, 'one.txt'));
    await page().click('[data-act=refresh]');
    await until(async () => (await row(remoteSide, 'one.txt').count()) === 0, 'removed');
    await click(await below(localSide));
    const from = await points(localSide, 'one.txt');
    const to = await below(remoteSide);
    await drag(from.name, to);
    assert.strictEqual(await page().locator('.band').count(), 0);
    await until(() => fs.existsSync(path.join(remote, 'one.txt')), 'dragged by the name');
    /* A selected row moves from any column, the whole selection with it. */
    for (const name of ['two.txt', 'three.txt']) fs.rmSync(path.join(remote, name));
    await page().click('[data-act=refresh]');
    await until(async () => (await row(remoteSide, 'two.txt').count()) === 0, 'removed');
    await pause();
    /* The message about the upload above lies where the files are dropped. */
    await page().evaluate(() => document.querySelectorAll('#toasts .dismiss').forEach((b) => b.click()));
    await click((await points(localSide, 'two.txt')).name);
    await click((await points(localSide, 'three.txt')).name, ['Control']);
    await drag((await points(localSide, 'three.txt')).date, await below(remoteSide));
    await until(() => ['two.txt', 'three.txt'].every((n) => fs.existsSync(path.join(remote, n))), 'selection dragged by a column');
  });

  await step('the band scrolls at the edges and covers rows that are not in the page', async () => {
    for (const side of sides) {
      await goto(side, path.join(side.root, 'many'), 'f000');
      const list = await page().locator(side.list).boundingBox();
      const first = await points(side, 'f001');
      await drag(first.date, { x: first.date.x + 20, y: list.y + list.height - 4 }, { hold: true });
      await until(() => page().locator(side.list).evaluate((n) => n.scrollTop + n.clientHeight >= n.scrollHeight - 1), 'scrolled down', 30000);
      await until(async () => /199 selected/.test(await countText(side)), `${side.name} ${await countText(side)}`);
      assert.ok(await page().locator(`${side.list} .file`).count() < 80, 'rows are virtual');
      await shot(`s2-band-scrolled-${side.name}`);
      /* And back up, which takes rows out of the selection again. */
      await page().mouse.move(first.date.x + 20, list.y + 2, { steps: 4 });
      await until(() => page().locator(side.list).evaluate((n) => n.scrollTop === 0), 'scrolled up', 30000);
      await page().mouse.up();
      assert.match(await countText(side), /, [12] selected/);
      await goto(side, side.root, 'one.txt');
    }
    await size(1280, 800);
    await page().click('[data-act=local]');
  });
};
