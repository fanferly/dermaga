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
    const crumbs = box === '#path' ? '#crumbs' : '#local-crumbs';
    await until(async () => (await page().inputValue(box)) === dir && (await page().locator(`${crumbs} button`).last().innerText()) === path.basename(dir), dir);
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
    assert.deepStrictEqual(await names('#panel .panel-tools button:visible'), ['Download', 'Up', 'Home', 'Refresh', 'New folder', 'Follow', 'Local', 'More', 'Delete']);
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
    assert.ok(!gone.includes('Local') && !gone.includes('Follow'), gone.join());
    await narrow('170px');
    await sleep(200);
    await oneRow();
    const more = await names('#panel .panel-tools .over');
    assert.ok(more.length > gone.length && !more.includes('Local') && !more.includes('Download'), more.join());
    assert.strictEqual(await page().locator('#panel [data-act=more]').isVisible(), true);
    await page().click('#panel [data-act=more]');
    const items = await page().locator('#menu .menu-label').allInnerTexts();
    for (const name of more) assert.ok(items.includes(name), `${name} in ${items}`);
    assert.strictEqual(await page().locator('#panel [data-act=local]').isVisible(), true);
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
    assert.deepStrictEqual(await page().locator('#menu .menu-label').allInnerTexts(), ['Hidden files', 'Bookmarks', 'Open in terminal', 'Select all', 'Properties…', 'Upload files…', 'Upload folders…', 'Collapse files']);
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
    assert.deepStrictEqual(await page().locator('#menu .menu-label').allInnerTexts(), ['Hidden files', 'Select all', 'Properties…']);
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

  const heads = (box) => page().locator(`${box} .col`).evaluateAll((list) => list.map((n) => n.dataset.col));
  const item = (name) => page().locator('#menu [role^=menuitem]', { has: page().locator('.menu-label', { hasText: exact(name) }) });

  await step('columns: shown, hidden, sorted and kept for each panel by itself', async () => {
    fs.symlinkSync('server.js', path.join(remote, 'current.js'));
    server.own(remote);
    await page().click('#panel [data-act=refresh]');
    await remoteRow('current.js').waitFor();
    assert.deepStrictEqual(await heads('#columns'), ['name', 'size', 'mtime', 'mode']);
    assert.deepStrictEqual(await heads('#local-columns'), ['name', 'size', 'mtime']);
    await page().click('#panel .cols-button');
    assert.deepStrictEqual(await page().locator('#menu .menu-label').allInnerTexts(), ['Size', 'Type', 'Modified', 'Permissions', 'Owner', 'Group', 'Link target', 'Fit widths', 'Reset columns']);
    await shot('p2-columns-menu');
    await item('Owner').click();
    await until(async () => (await heads('#columns')).includes('owner'), 'owner');
    assert.strictEqual(await remoteRow('server.js').locator('.owner').innerText(), server.user);
    for (const name of ['Permissions', 'Size', 'Modified']) {
      await page().click('#panel .cols-button');
      await item(name).click();
    }
    await page().click('#panel .cols-button');
    await item('Link target').click();
    await until(async () => (await remoteRow('current.js').locator('.link').count()) === 1 && (await remoteRow('current.js').locator('.link').innerText()) === 'server.js', 'link target');
    assert.deepStrictEqual(await heads('#columns'), ['name', 'owner', 'link']);
    assert.deepStrictEqual(await heads('#local-columns'), ['name', 'size', 'mtime']);
    await until(() => settings().columns?.remote?.shown.join() === 'owner,link', 'saved');
    await page().click('#columns .col[data-col=name] button', { button: 'right' });
    assert.deepStrictEqual((await page().locator('#menu .menu-label').allInnerTexts()).slice(0, 3), ['Sort ascending', 'Sort descending', 'Hide column']);
    assert.strictEqual(await item('Hide column').isDisabled(), true);
    await item('Sort descending').click();
    assert.strictEqual(await page().locator('#columns .col[data-col=name]').getAttribute('aria-sort'), 'descending');
    assert.strictEqual(await page().locator('#filelist .file:not(:has-text("assets")):not(:has-text("deep")):not(:has-text("config")) .label').first().innerText(), 'server.js');
    await page().click('#columns .col[data-col=name] button');
    assert.strictEqual(await page().locator('#columns .col[data-col=name]').getAttribute('aria-sort'), 'ascending');
    await page().click('#columns .col[data-col=owner] button', { button: 'right' });
    await item('Hide Owner').click();
    await until(async () => (await heads('#columns')).join() === 'name,link', 'owner hidden');
    await page().click('#panel .cols-button');
    await item('Reset columns').click();
    await until(async () => (await heads('#columns')).join() === 'name,size,mtime,mode', 'reset');
  });

  await step('columns: widths by dragging, by keys and Fit widths; right ones wait in a narrow panel', async () => {
    const width = () => page().locator('#filelist .file .mode').first().evaluate((n) => Math.round(n.getBoundingClientRect().width));
    const before = await width();
    const bar = await page().locator('#columns .col[data-col=mode] .col-resize').boundingBox();
    await page().mouse.move(bar.x + 4, bar.y + 5);
    await page().mouse.down();
    await page().mouse.move(bar.x - 36, bar.y + 5, { steps: 4 });
    await page().mouse.up();
    await until(async () => (await width()) === before + 40, 'dragged');
    await until(() => settings().columns.remote.widths.mode === before + 40, 'width saved');
    await page().locator('#columns .col[data-col=mode] .col-resize').press('ArrowRight');
    await until(async () => (await width()) === before + 30, 'by key');
    await page().locator('#filelist').focus();
    await page().keyboard.press('Control+NumpadAdd');
    await until(async () => (await width()) !== before + 30, 'fitted');
    const cut = await page().evaluate(() => [...document.querySelectorAll('#filelist .file > span:not(.name)')].filter((n) => n.scrollWidth > n.clientWidth).map((n) => n.textContent));
    assert.deepStrictEqual(cut, []);
    await page().click('#panel .cols-button');
    await item('Reset columns').click();
    await until(async () => (await width()) === 72, 'default width');
    await page().evaluate(() => { document.querySelector('#panel').style.width = '290px'; });
    await until(async () => (await heads('#columns')).join() === 'name,size', 'right columns wait');
    assert.ok((await page().locator('#filelist .file .name').first().boundingBox()).width >= 115);
    await page().evaluate(() => { document.querySelector('#panel').style.width = ''; });
    await until(async () => (await heads('#columns')).join() === 'name,size,mtime,mode', 'back');
  });

  await step('names: cut in the middle, whole in the tooltip, never able to turn the text round', async () => {
    const long = 'quarterly_report_of_the_northern_region_with_everything_in_it_final.tar.gz';
    const emoji = `${'holiday pictures '.repeat(4)}👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦.jpg`;
    const tricky = 'invoice\u202Egpj.exe';
    const dir = path.join(remote, 'names');
    fs.mkdirSync(dir);
    for (const name of [long, emoji.slice(-120), tricky, 'שלום עולם ארוך מאוד מאוד מאוד.txt', 'two  spaces and a long tail  .txt']) fs.writeFileSync(path.join(dir, name), '');
    server.own(dir);
    await goto('#path', dir);
    await page().locator('#filelist .file').first().waitFor();
    const parts = await page().evaluate(() => [...document.querySelectorAll('#filelist .file')].map((r) => ({
      title: r.title, text: r.querySelector('.label').textContent,
      head: r.querySelector('.head')?.textContent, tail: r.querySelector('.tail')?.textContent,
      cut: r.querySelector('.head') ? r.querySelector('.head').scrollWidth > r.querySelector('.head').clientWidth : null,
      whole: r.querySelector('.tail') ? r.querySelector('.tail').getBoundingClientRect().right <= r.querySelector('.name').getBoundingClientRect().right + 0.5 : null,
    })));
    const of = (start) => parts.find((p) => p.title.startsWith(start));
    assert.deepStrictEqual([of('quarterly').tail, of('quarterly').head + of('quarterly').tail, of('quarterly').cut, of('quarterly').whole], ['inal.tar.gz', long, true, true]);
    const family = '👨‍👩‍👧‍👦';
    const smile = parts.find((p) => p.title.endsWith('.jpg'));
    assert.strictEqual(smile.tail, `${family.repeat(8)}.jpg`);
    assert.ok(!smile.head.endsWith('\u200d') && smile.head.endsWith(family));
    assert.strictEqual(of('invoice').text, 'invoice\ufffdgpj.exe');
    assert.ok(parts.every((p) => !/[\u202a-\u202e\u2066-\u2069]/.test(p.title + p.text)));
    assert.strictEqual(of('שלום').head, undefined);
    assert.strictEqual(of('two  spaces').text, 'two  spaces and a long tail  .txt');
    await shot('p2-long-names');
    await goto('#path', remote);
  });

  await step('dragging files: a picture with the count, and the target says copy or move', async () => {
    await remoteRow('server.js').click();
    await remoteRow('deploy.sh').click({ modifiers: ['Control'] });
    const seen = await page().evaluate(() => {
      const out = {};
      const data = new DataTransfer();
      data.setDragImage = (node) => { out.image = node.textContent; };
      const rows = (list) => [...document.querySelectorAll(`${list} .file`)];
      const row = (list, name) => rows(list).find((r) => r.querySelector('.label').textContent === name);
      const fire = (node, type) => {
        const box = node.getBoundingClientRect();
        node.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, clientX: box.left + 30, clientY: box.top + 5 }));
      };
      const hint = () => document.querySelector('#file-drag-label')?.textContent || '';
      fire(row('#filelist', 'server.js'), 'dragstart');
      fire(row('#filelist', 'config'), 'dragover');
      out.folder = hint();
      fire(row('#filelist', 'deploy.sh'), 'dragover');
      out.onFile = hint();
      fire(row('#locallist', 'assets'), 'dragover');
      out.other = hint();
      fire(row('#filelist', 'server.js'), 'dragend');
      out.after = hint();
      fire(row('#locallist', 'server.js'), 'dragstart');
      out.one = out.image;
      fire(row('#filelist', 'config'), 'dragover');
      out.up = hint();
      fire(row('#locallist', 'server.js'), 'dragend');
      return out;
    });
    assert.deepStrictEqual(seen, { image: 'server.js', folder: 'Move to config', onFile: '', other: 'Copy to pc-panels', after: '', one: 'server.js', up: 'Copy to config' });
    await remoteRow('server.js').click();
    await remoteRow('deploy.sh').click({ modifiers: ['Control'] });
    const count = await page().evaluate(() => {
      const data = new DataTransfer();
      let text = '';
      data.setDragImage = (node) => { text = node.textContent; };
      const row = document.querySelector('#filelist .file.selected');
      row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true, cancelable: true }));
      row.dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
      return text;
    });
    assert.strictEqual(count, '2 items');
    /* A real drag, shown while the button is held. */
    const from = await remoteRow('server.js').locator('.label').boundingBox();
    const to = await localRow('assets').boundingBox();
    await page().mouse.move(from.x + 5, from.y + 5);
    await page().mouse.down();
    await page().mouse.move(to.x + 40, to.y + 80, { steps: 6 });
    await page().mouse.move(to.x + 60, to.y + 90, { steps: 2 });
    await sleep(200);
    await shot('p2-drag-label');
    await page().keyboard.press('Escape');
    await page().mouse.up();
    await sleep(200);
    assert.strictEqual(await page().locator('#file-drag-label').count(), 0);
  });

  const prop = (label) => page().locator(`dialog.properties [data-prop="${label}"]`);
  const value = (label) => prop(label).locator('.prop-value').innerText();
  const copied = () => ctx.app.evaluate(({ clipboard }) => clipboard.readText());

  await step('properties of a file on the server: facts, copy, checksum, permissions', async () => {
    await size(1280, 800);
    await remoteRow('server.js').click();
    await remoteRow('server.js').click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Properties…' }).click();
    await page().locator('dialog.properties').waitFor();
    assert.strictEqual(await value('Name'), 'server.js');
    assert.strictEqual(await value('Path'), `${remote}/server.js`);
    assert.strictEqual(await value('Size'), '1.3 KB (1,300 bytes)');
    assert.strictEqual(await value('Permissions'), '-rw-r--r-- (644)');
    assert.strictEqual(await value('Owner'), `${server.user} (${server.uid})`);
    await prop('Path').locator('button').click();
    await until(async () => (await copied()) === `${remote}/server.js`, 'path copied');
    await prop('SHA-256').getByRole('button', { name: 'Calculate sha-256' }).click();
    await until(async () => /^[0-9a-f]{64}$/.test(await value('SHA-256')), 'checksum');
    assert.strictEqual(await value('SHA-256'), ctx.sha(path.join(remote, 'server.js')));
    await prop('SHA-256').getByRole('button', { name: 'Copy sha-256' }).click();
    await until(async () => (await copied()) === ctx.sha(path.join(remote, 'server.js')), 'checksum copied');
    await shot('p2-properties');
    await prop('Permissions').getByRole('button').click();
    await page().locator('dialog').last().locator('input[type=text]').fill('600');
    await dialogButton('Apply').click();
    await until(async () => (await value('Permissions')) === '-rw------- (600)', 'mode shown');
    assert.strictEqual(fs.statSync(path.join(remote, 'server.js')).mode & 0o777, 0o600);
    await dialogButton('Close').click();
    await until(async () => (await remoteRow('server.js').locator('.mode').innerText()) === '-rw-------', 'listing');
  });

  await step('properties of folders and local files: size on request', async () => {
    await remoteRow('config').click();
    await page().keyboard.press('Alt+Enter');
    await page().locator('dialog.properties').waitFor();
    assert.strictEqual(await value('Type'), 'Folder');
    await prop('Size').getByRole('button', { name: 'Calculate size' }).click();
    await until(async () => (await value('Size')) === '1 B (1 byte) in 1 file and 0 folders', 'size');
    assert.strictEqual(await prop('SHA-256').count(), 0);
    await dialogButton('Close').click();
    await localRow('server.js').click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Properties…' }).click();
    await prop('SHA-256').getByRole('button', { name: 'Calculate sha-256' }).click();
    await until(async () => (await value('SHA-256')) === ctx.sha(path.join(pc, 'server.js')), 'local checksum');
    assert.strictEqual(await value('Path'), path.join(pc, 'server.js'));
    await dialogButton('Close').click();
    /* With nothing selected: the folder that is shown. */
    await page().locator('#filelist').click({ position: { x: 100, y: 250 } });
    await page().click('#panel [data-act=more]');
    await page().getByRole('menuitem', { name: 'Properties…' }).click();
    assert.strictEqual(await value('Name'), 'panels');
    await dialogButton('Close').click();
  });

  await step('bookmarks: per server and for This PC, with recent folders', async () => {
    const serverMarks = async () => {
      await page().click('#panel [data-act=more]');
      await page().getByRole('menuitem', { name: 'Bookmarks' }).click();
    };
    const sub = () => page().locator('.submenu .menu-label').allInnerTexts();
    await goto('#path', `${remote}/config`);
    await serverMarks();
    assert.ok((await sub()).some((label) => label.endsWith('/home/panels')), 'recent');
    await page().locator('.submenu [role=menuitem]', { hasText: 'Add this folder' }).click();
    await until(() => settings().bookmarks?.s1?.[0] === `${remote}/config`, 'saved');
    await goto('#path', remote);
    await serverMarks();
    await shot('p2-bookmarks');
    await page().locator('.submenu [role=menuitem][title$="/config"]').first().click();
    await remoteRow('app.conf').waitFor();
    await page().click('#local-places');
    await page().getByRole('menuitem', { name: 'Add this folder' }).click();
    await until(() => settings().bookmarks?.['@local']?.[0] === pc, 'saved for this PC');
    await goto('#local-path', path.join(pc, 'assets'));
    await page().click('#local-places');
    assert.ok((await page().locator('#menu .menu-label').allInnerTexts()).includes('Desktop'));
    await page().locator(`#menu [role=menuitem][title="${pc}"]`).click();
    await localRow('server.js').waitFor();
    await serverMarks();
    await page().locator('.submenu [role=menuitem]', { hasText: 'Remove bookmarks…' }).click();
    await page().locator('.bookmark-list button').click();
    await until(() => !settings().bookmarks.s1, 'removed');
    await dialogButton('Close').click();
    await assert.rejects(page().evaluate(() => window.dermaga.addBookmark(null, 'relative')), /full path/);
    await assert.rejects(page().evaluate(() => window.dermaga.addBookmark('nope', '/x')), /tab is closed/);
  });

  await step('delete and recursive permissions run as work with progress, Cancel and a report', async () => {
    const bulk = path.join(remote, 'bulk');
    for (let i = 0; i < 2500; i++) put(bulk, `many/f${i}`);
    put(bulk, 'tree/a/b.txt');
    fs.symlinkSync('../../../server.js', path.join(bulk, 'tree/a/link'));
    fs.chmodSync(path.join(remote, 'server.js'), 0o644);
    server.own(bulk);
    await goto('#path', bulk);
    await remoteRow('tree').click({ button: 'right' });
    await page().getByRole('menuitem', { name: 'Permissions…' }).click();
    await page().getByText('Also change everything inside the folders').click();
    await page().getByLabel('Octal value for folders').fill('700');
    await page().getByLabel('Octal value for files').fill('640');
    await shot('p2-permissions-recursive');
    await dialogButton('Apply').click();
    await page().getByText('1 link was left unchanged.').waitFor();
    await dialogButton('Close').click();
    assert.deepStrictEqual(['tree', 'tree/a', 'tree/a/b.txt'].map((n) => fs.statSync(path.join(bulk, n)).mode & 0o777), [0o700, 0o700, 0o640]);
    assert.strictEqual(fs.statSync(path.join(remote, 'server.js')).mode & 0o777, 0o644);

    /* A server that takes its time, so that the work can be watched and stopped. */
    const sftpModule = require.resolve('ssh2/lib/protocol/SFTP.js');
    await ctx.app.evaluate((_, file) => {
      const { SFTP } = process.mainModule.require(file);
      global.unlink = SFTP.prototype.unlink;
      SFTP.prototype.unlink = function slow(...args) { setTimeout(() => global.unlink.apply(this, args), 15); };
    }, sftpModule);
    await remoteRow('many').click();
    await page().keyboard.press('Delete');
    await dialogButton('Delete').click();
    await page().locator('.operation', { hasText: /Deleting: \d+ of 2501/ }).waitFor();
    await shot('p2-delete-progress');
    await page().locator('.operation button', { hasText: 'Cancel' }).click();
    await page().getByText(/Delete was cancelled\. \d+ of 2501 items were finished\./).waitFor();
    await dialogButton('Close').click();
    await page().locator('#operations').waitFor({ state: 'hidden' });
    const left = fs.readdirSync(path.join(bulk, 'many')).length;
    assert.ok(left > 0 && left < 2500, String(left));
    await ctx.app.evaluate((_, file) => { process.mainModule.require(file).SFTP.prototype.unlink = global.unlink; }, sftpModule);
    await remoteRow('many').click();
    await page().keyboard.press('Delete');
    await dialogButton('Delete').click();
    await until(async () => (await remoteRow('many').count()) === 0, 'deleted', 60000);
    assert.ok(!fs.existsSync(path.join(bulk, 'many')));
    await goto('#path', remote);
  });

  await step('an upload and a download from the panels keep the date and gain no execute bit', async () => {
    const PAST = 1600000000;
    const mine = put(pc, 'dated.sh', '#!/bin/sh\n');
    fs.chmodSync(mine, 0o755);
    fs.utimesSync(mine, PAST, PAST);
    const theirs = put(remote, 'dated-run', 'x');
    fs.chmodSync(theirs, 0o755);
    fs.utimesSync(theirs, PAST, PAST);
    server.own(theirs);
    await page().locator('#localpanel [data-local=refresh]').click();
    await page().locator('#panel [data-act=refresh]').click();
    await page().locator('#locallist .file', { hasText: 'dated.sh' }).click();
    await page().locator('#localpanel [data-local=upload]').click();
    const sent = path.join(remote, 'dated.sh');
    await until(async () => (await remoteRow('dated.sh').count()) === 1 && fs.statSync(sent).mtimeMs === PAST * 1000, 'uploaded with its date');
    assert.strictEqual(fs.statSync(sent).mode & 0o777, 0o755);
    await remoteRow('dated-run').click();
    await page().locator('#panel [data-act=download]').click();
    const got = path.join(pc, 'dated-run');
    await until(async () => fs.existsSync(got) && fs.statSync(got).mtimeMs === PAST * 1000, 'downloaded with its date');
    assert.strictEqual(fs.statSync(got).mode & 0o111, 0);
  });

  await step('twenty thousand entries: only the rows in view exist, and sorting and scrolling stay quick', async () => {
    const huge = path.join(remote, 'huge');
    fs.mkdirSync(huge);
    for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(huge, `entry-with-a-fairly-long-name-${String(i).padStart(5, '0')}.log`), '');
    server.own(huge);
    let start = Date.now();
    await goto('#path', huge);
    await until(async () => (await page().locator('#filecount').innerText()).startsWith('20000 items'), 'listed', 60000);
    const listed = Date.now() - start;
    assert.ok((await page().locator('#filelist .file').count()) < 100);
    start = Date.now();
    await page().click('#columns .col[data-col=name] button');
    await until(async () => (await page().locator('#filelist .file .label').first().textContent()).includes('19999'), 'sorted');
    const sorted = Date.now() - start;
    await page().locator('#filelist').focus();
    start = Date.now();
    await page().keyboard.press('End');
    await until(async () => (await page().locator('#filelist .file .label').last().textContent()).includes('00000'), 'scrolled');
    const scrolled = Date.now() - start;
    console.log(`     20000 entries: listed ${listed} ms, sorted ${sorted} ms, to the end ${scrolled} ms`);
    assert.ok(sorted < 3000 && scrolled < 2000, `${sorted} ${scrolled}`);
    await page().click('#columns .col[data-col=name] button');
    await goto('#path', remote);
  });

  await step('Delete has a button on both panels: only with a selection, the same question, in "…" when narrow', async () => {
    const button = (panel) => page().locator(panel === '#panel' ? '#panel [data-act=delete]' : '#localpanel [data-local=delete]');
    put(remote, 'gone.txt');
    server.own(remote);
    put(pc, 'gone-here.txt');
    await size(1600, 900);
    if (!(await page().locator('#localpanel').isVisible())) await page().click('[data-act=local]');
    await page().click('#panel [data-act=refresh]');
    await goto('#local-path', pc);
    for (const [panel, row, question] of [['#panel', remoteRow('gone.txt'), /Delete 1 item from the server\?/], ['#localpanel', localRow('gone-here.txt'), /Move 1 item to the Trash\?/]]) {
      await row.waitFor();
      assert.ok(await button(panel).isDisabled(), `${panel}: nothing chosen`);
      await row.click();
      assert.ok(await button(panel).isEnabled());
      const box = await button(panel).boundingBox();
      const last = await page().locator(`${panel} .panel-tools > button:not(.labelled):visible`).last().boundingBox();
      assert.strictEqual(last.x, box.x, `${panel}: at the end`);
      await button(panel).click();
      assert.match(await page().locator('dialog[open]').innerText(), question);
      await page().keyboard.press('Escape');
      await row.waitFor();
    }
    assert.match(await button('#panel').getAttribute('title'), /^Delete \(Del\)$/);
    assert.match(await button('#localpanel').getAttribute('title'), /^Move to Trash \(Del\)$/);
    await size(900, 560);
    assert.ok(!(await button('#panel').isVisible()) || !(await button('#localpanel').isVisible()), 'one panel at a time here');
    const shown = (await page().locator('#panel').isVisible()) ? '#panel' : '#localpanel';
    await page().locator(`${shown} .file`).first().click();
    if (!(await button(shown).isVisible())) {
      await page().click(shown === '#panel' ? '#panel [data-act=more]' : '#localpanel [data-local=more]');
      assert.ok(await page().getByRole('menuitem', { name: 'Delete', exact: true }).isEnabled());
      await page().keyboard.press('Escape');
    }
    await size(1280, 800);
    await shot('p9-delete-button');
  });

  await step('a cursor with nothing going on stops blinking after 15 s and blinks again at a key', async () => {
    const blinks = () => page().evaluate(() => Tabs.current().term.options.cursorBlink);
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.type(' ');
    assert.ok(await blinks());
    await sleep(8000);
    await page().keyboard.type(' ');
    await sleep(9000);
    assert.ok(await blinks(), 'still within 15 s of the last key');
    await until(async () => !(await blinks()), 'the cursor stands still');
    await page().keyboard.press('Backspace');
    assert.ok(await blinks());
  });
};
