// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for the local panel, editing server files, Duplicate and Move To. */
module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, sha, assert, fs, path, server, work, openDialog, dialogButton, type, see, connected, profileDir, relaunch } = ctx;
  const { launch } = ctx;
  const profile = profileDir('p-v2');
  const pc = profileDir('pc');
  const remote = path.join(server.home, 'v2');
  const editorLog = path.join(work, 'editor.log');
  const editor = path.join(work, 'fake-editor.sh');
  fs.writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$#|$1" >> '${editorLog}'\n`, { mode: 0o755 });

  const put = (root, name, content) => {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };
  fs.mkdirSync(remote);
  put(remote, 'app.conf', 'port=8080\nname=example\n');
  put(remote, 'notes.txt', 'server notes\n');
  put(remote, 'report.csv', 'a,b\n1,2\n');
  put(remote, 'logs/today.log', 'log\n');
  put(remote, 'archive/keep', 'k');
  put(remote, 'blob.bin', Buffer.from([0, 1, 2, 3]));
  server.own(remote);
  put(pc, 'site/index.html', '<p>example</p>');
  put(pc, 'release notes.md', '# Release\n');
  put(pc, 'photo.jpg', Buffer.alloc(120000, 7));
  put(pc, 'notes.txt', 'local notes, longer than the server ones\n');
  put(pc, '.env', 'A=1');

  const page = () => ctx.page;
  const app = () => ctx.app;
  const exact = (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( ↪)?$`);
  const remoteRow = (name) => page().locator('#filelist .file', { has: page().locator('.label', { hasText: exact(name) }) });
  const localRow = (name) => page().locator('#locallist .file', { has: page().locator('.label', { hasText: exact(name) }) });
  const menuItem = (name) => page().getByRole('menuitem', { name });
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
   const goLocal = async (dir) => {
    await page().click('#local-path ~ .edit-path');
    await page().fill('#local-path', dir);
    await page().press('#local-path', 'Enter');
    await until(async () => (await page().inputValue('#local-path')) === dir, `local ${dir}`);
  };
  const goRemote = async (dir) => {
    await page().click('#path ~ .edit-path');
    await page().fill('#path', dir);
    await page().press('#path', 'Enter');
    await until(async () => (await page().inputValue('#path')) === dir && (await page().locator('#filelist .file').count()) > 0, `remote ${dir}`);
  };
  const connect = async () => {
    await page().dblclick('#tree .row.server >> nth=0');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2500 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await see('$');
  };
  /* Stands in for the Recycle Bin and Explorer, which this machine does not have. */
  const fakeShell = () => app().evaluate(({ shell }, bin) => {
    global.trashed = [];
    global.revealed = [];
    shell.trashItem = async (p) => { global.trashed.push(p); process.mainModule.require('fs').renameSync(p, `${bin}/${global.trashed.length}-${Date.now()}`); };
    shell.showItemInFolder = (p) => { global.revealed.push(p); };
  }, profileDir(`bin-${Date.now()}`));
  const edited = () => (fs.existsSync(editorLog) ? fs.readFileSync(editorLog, 'utf8').trim().split('\n').map((l) => l.split('|')) : []);
  const lastCopy = () => edited().at(-1)[1];
  const editRow = (name) => page().locator('.edit-row', { has: page().locator('.label', { hasText: exact(name) }) });
  const editState = (name, pattern) => until(async () => (await editRow(name).count()) && pattern.test(await editRow(name).locator('.state').innerText()), `${name} ${pattern}`);
  /* A button of a row in Editing: the panel is opened for it and closed again. */
  const editButton = async (name, button) => {
    await page().evaluate(() => Activity.show('editing'));
    await editRow(name).getByRole('button', { name: button }).click();
    await page().evaluate(() => Activity.close());
  };
  const clearToasts = () => page().evaluate(() => document.querySelector('#toasts').replaceChildren());
  const rows = () => page().evaluate(() => ({
    app: document.querySelector('#app').className,
    local: document.querySelector('#localpanel').getBoundingClientRect().toJSON(),
    remote: document.querySelector('#panel').getBoundingClientRect().toJSON(),
    term: document.querySelector('#center').getBoundingClientRect().toJSON(),
  }));

  /* A real press, move and release: the page gets ordinary drag events. */
  const drag = async (from, to, at) => {
    /* Lists scroll: bring both ends on screen before measuring. */
    if (await to.getAttribute('data-index')) await to.scrollIntoViewIfNeeded();
    await from.scrollIntoViewIfNeeded();
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    await page().mouse.move(a.x + 40, a.y + a.height / 2);
    await page().mouse.down();
    await page().mouse.move(b.x + (at?.x ?? 60), b.y + (at?.y ?? b.height / 2), { steps: 8 });
    await page().mouse.up();
  };

  await step('v2: connect; the layout without Local is unchanged', async () => {
    await relaunch(profile);
    await page().evaluate((s) => window.dermaga.saveServer(s), { name: 'Example server', host: '127.0.0.1', port: server.port, username: server.user, startDir: remote });
    await relaunch(profile);
    await connect();
    await remoteRow('app.conf').waitFor();
    assert.ok(!(await page().locator('#localpanel').isVisible()) && !(await page().locator('#gutter').isVisible()));
    const r = await rows();
    assert.ok(Math.abs(r.remote.width - 380) < 2 && r.remote.left > r.term.right, JSON.stringify(r));
  });

  await step('Local: This PC left, server right, terminal above; saved', async () => {
    await page().click('[data-act=local]');
    await page().locator('#localpanel').waitFor();
    await goLocal(pc);
    await localRow('photo.jpg').waitFor();
    const r = await rows();
    assert.ok(r.local.right <= r.remote.left && r.term.bottom <= r.local.top && Math.abs(r.local.top - r.remote.top) < 1, JSON.stringify(r));
    await until(() => settings().localOpen === true, 'saved');
    assert.strictEqual(await localRow('.env').count(), 0);
    assert.match(await page().locator('#localcount').innerText(), /4 items \(1 hidden\)/);
    await localRow('notes.txt').click();
    await remoteRow('app.conf').click();
    await shot('v01-two-panels-1280');
    await size(1920, 1080);
    await shot('v01-two-panels-1920');
    await size(900, 560);
    await shot('v02-min-window-local');
    await page().click('#tab-remote');
    assert.ok((await page().locator('#panel').isVisible()) && !(await page().locator('#localpanel').isVisible()));
    await shot('v03-min-window-server');
    const inside = async (id) => {
      const box = await page().locator(id).boundingBox();
      assert.ok(box && box.y + box.height <= 561 && box.x + box.width <= 901, `${id} ${JSON.stringify(box)}`);
    };
    for (const id of ['[data-act=download]', '#filecount', '#tab-local']) await inside(id);
    await page().click('#tab-local');
    for (const id of ['[data-local=upload]', '#localcount', '#tab-remote']) await inside(id);
    await size(1100, 700);
    assert.ok((await page().locator('#panel').isVisible()) && (await page().locator('#localpanel').isVisible()));
    await shot('v04-1100');
    await size(1280, 800);
  });

  await step('toolbars: one row for This PC, no middle column, what each button needs', async () => {
    const tops = await page().evaluate(() => [...document.querySelector('#localpanel .panel-tools').children].filter((n) => n.getClientRects().length).map((n) => { const b = n.getBoundingClientRect(); return Math.round(b.top + b.height / 2); }));
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `local toolbar wraps: ${tops}`);
    assert.deepStrictEqual(await page().locator('#localpanel .panel-tools button:visible').evaluateAll((list) => list.map((b) => b.getAttribute('aria-label'))),
      ['Places', 'Up', 'Refresh', 'New folder', 'More', 'Delete', 'Upload']);
    assert.strictEqual(await page().locator('[data-local=upload]').innerText(), 'Upload');
    const r = await rows();
    assert.ok(Math.abs(r.remote.left - r.local.right - 4) < 1, `gap between the panels: ${r.remote.left - r.local.right}`);
    assert.strictEqual(await page().locator('[data-act=upload]').isVisible(), false);
    assert.strictEqual(await page().locator('[data-act=download]').innerText(), 'Download');
    const state = (sel) => page().locator(sel).evaluate((b) => [b.disabled, b.title]);
    await page().locator('#locallist').click({ position: { x: 100, y: 300 } });
    await page().locator('#filelist').click({ position: { x: 100, y: 300 } });
    assert.deepStrictEqual(await state('[data-local=upload]'), [true, 'Select files or folders on This PC to upload them']);
    assert.deepStrictEqual(await state('[data-act=download]'), [true, 'Select files or folders on the server to download them']);
    await localRow('photo.jpg').click();
    await remoteRow('app.conf').click();
    assert.strictEqual((await state('[data-local=upload]'))[0], false);
    assert.strictEqual((await state('[data-act=download]'))[0], false);
    for (const target of [remoteRow('app.conf'), page().locator('#filelist')]) {
      await target.click({ button: 'right', position: { x: 200, y: (await target.getAttribute('id')) === 'filelist' ? 300 : 12 } });
      await menuItem('Upload files…').waitFor();
      await menuItem('Upload folders…').waitFor();
      await page().keyboard.press('Escape');
    }
    /* The thin bar still changes the widths. */
    const bar = await page().locator('#gutter').boundingBox();
    assert.ok(bar.width <= 4.5, `${bar.width}`);
    await page().mouse.move(bar.x + 2, bar.y + 100);
    await page().mouse.down();
    await page().mouse.move(bar.x + 82, bar.y + 100, { steps: 4 });
    await page().mouse.up();
    assert.ok((await rows()).local.width > r.local.width + 60);
    await until(() => settings().localSplit > 0.55, 'split saved');
    const moved = await page().locator('#gutter').boundingBox();
    await page().mouse.move(moved.x + 2, moved.y + 100);
    await page().mouse.down();
    await page().mouse.move(bar.x + 2, bar.y + 100, { steps: 4 });
    await page().mouse.up();
    await page().click('[data-act=local]');
    assert.strictEqual(await page().locator('[data-act=upload]').isVisible(), true);
    assert.strictEqual(await page().locator('[data-act=download]').innerText(), '');
    assert.strictEqual(await page().locator('[data-act=download]').isEnabled(), true);
    await page().click('[data-act=local]');
    await localRow('photo.jpg').waitFor();
  });

  await step('local panel: drives, shortcuts, breadcrumbs, sort, hidden, path errors', async () => {
    assert.deepStrictEqual(await page().locator('#local-drive option').allInnerTexts(), ['/']);
    await page().click('#local-places');
    assert.deepStrictEqual(await page().getByRole('menuitem').allInnerTexts(), ['Desktop', 'Documents', 'Downloads', 'Add this folder']);
    await page().keyboard.press('Escape');
    const hiddenFiles = async () => {
      await page().click('[data-local=more]');
      await page().getByRole('menuitemcheckbox', { name: 'Hidden files' }).click();
    };
    await hiddenFiles();
    await localRow('.env').waitFor();
    await hiddenFiles();
    await page().click('#local-columns [data-sort=size]');
    assert.strictEqual(await page().locator('#locallist .file .label').nth(0).innerText(), 'site');
    await page().click('#local-columns [data-sort=name]');
    await localRow('site').dblclick();
    await localRow('index.html').waitFor();
    await page().locator('#locallist').press('Backspace');
    await localRow('site').waitFor();
    await page().locator('#local-crumbs button', { hasText: path.basename(work) }).click();
    await localRow('pc').waitFor();
    await localRow('pc').dblclick();
    await localRow('site').waitFor();
    for (const bad of ['relative/path', '/no/such/folder']) {
      await clearToasts();
      await page().click('#local-path ~ .edit-path');
      await page().fill('#local-path', bad);
      await page().press('#local-path', 'Enter');
      await page().waitForSelector('.toast');
    }
    await clearToasts();
    await goLocal(pc);
    /* A listing that arrives late must not replace a path that is being typed. */
    for (const [box, panel] of [['#local-path', 'Local'], ['#path', 'Files']]) {
      const before = await page().inputValue(box);
      await page().click(`${box} ~ .edit-path`);
      await page().fill(box, '/half/typed');
      await page().evaluate((name) => (name === 'Local' ? Local : Files).refresh(), panel); // eslint-disable-line no-undef
      await new Promise((r) => setTimeout(r, 700));
      assert.strictEqual(await page().inputValue(box), '/half/typed', panel);
      await page().press(box, 'Escape');
      assert.strictEqual(await page().inputValue(box), before);
    }
    /* A listing that arrives between selecting the text and the first key must not end up in front of it. */
    for (const box of ['#local-path', '#path']) {
      const before = await page().inputValue(box);
      for (const shown of ['', before]) {
        await page().click(`${box} ~ .edit-path`);
        await page().evaluate(([sel, empty, path]) => {
          const n = document.querySelector(sel);
          n.value = empty;
          n.focus();
          n.select();
          showPath(n, path); // eslint-disable-line no-undef
        }, [box, shown, before]);
        await page().keyboard.insertText('/typed/after');
        assert.strictEqual(await page().inputValue(box), '/typed/after', `${box} from "${shown}"`);
        await page().press(box, 'Escape');
        assert.strictEqual(await page().inputValue(box), before);
      }
    }
    /* The window has no way to read a file or run one. */
    const api = await page().evaluate(() => Object.keys(window.dermaga));
    assert.ok(!api.some((k) => /read(?!Clipboard)|writeFile|openPath|exec|launch|spawn/i.test(k)), api.join());
    /* The main process checks what the window sends, whatever the page does. */
    const refused = await page().evaluate(async (dir) => {
      const d = window.dermaga;
      const tab = document.querySelector('.term-pane.active').dataset.tab;
      const calls = [
        () => d.listLocal(null, 'relative', true), () => d.makeLocalFolder(dir, '../out'), () => d.renameLocal(dir, 'notes.txt', '/etc/x'),
        () => d.trashLocal(dir, ['..']), () => d.uploadLocal(tab, '/tmp', dir, ['../x']), () => d.downloadLocal(tab, '/tmp', ['a'], 'relative'),
        () => d.editFile(tab, '/tmp', '../x', 'default'), () => d.editFile(tab, '/tmp', 'x', '/bin/sh'), () => d.setDefaultEditor('/bin/sh'),
        () => d.moveFiles(tab, '/tmp', ['a/b'], '/tmp'), () => d.duplicateFiles(tab, 'relative', ['a'], '/tmp/x'),
      ];
      const results = [];
      for (const call of calls) results.push(await call().then(() => 'accepted', () => 'refused'));
      return results;
    }, pc);
    assert.deepStrictEqual(refused, Array(11).fill('refused'));
  });

  await step('local panel: new folder, rename, delete to the Trash, show in the file manager', async () => {
    await fakeShell();
    await page().click('[data-local=mkdir]');
    await page().locator('dialog input').fill('made on pc');
    await page().keyboard.press('Enter');
    await localRow('made on pc').waitFor();
    await localRow('made on pc').click();
    await page().keyboard.press('F2');
    await page().locator('dialog input').fill('photo.jpg');
    await page().keyboard.press('Enter');
    await page().getByText('"photo.jpg" already exists').waitFor();
    await clearToasts();
    await localRow('made on pc').click();
    await localRow('made on pc').click({ button: 'right' });
    await menuItem('Rename…').click();
    await page().locator('dialog input').fill('renamed');
    await page().keyboard.press('Enter');
    await localRow('renamed').waitFor();
    await localRow('renamed').click();
    await localRow('renamed').click({ button: 'right' });
    await menuItem('Show in file manager').click();
    await localRow('renamed').click();
    await page().keyboard.press('Delete');
    assert.match(await page().locator('dialog[open]').innerText(), /to the Trash/);
    await shot('v05-recycle');
    await dialogButton('Move to Trash').click();
    await until(async () => (await localRow('renamed').count()) === 0, 'trashed');
    assert.deepStrictEqual(await app().evaluate(() => [global.trashed, global.revealed]), [[path.join(pc, 'renamed')], [path.join(pc, 'renamed')]]);
    await localRow('site').click({ button: 'right' });
    await shot('v06-local-menu');
    await page().keyboard.press('Escape');
  });

  await step('Upload → and ← Download without a folder dialog; panels refresh and keep the selection', async () => {
    await app().evaluate(({ dialog }) => { global.asked = 0; dialog.showOpenDialog = async () => { global.asked++; return { canceled: true, filePaths: [] }; }; });
    await localRow('photo.jpg').click();
    await localRow('site').click({ modifiers: ['Control'] });
    await remoteRow('app.conf').click();
    await page().click('[data-local=upload]');
    await remoteRow('photo.jpg').waitFor();
    await remoteRow('site').waitFor();
    await until(() => fs.existsSync(path.join(remote, 'site', 'index.html')), 'folder uploaded');
    assert.ok((await remoteRow('app.conf').getAttribute('class')).includes('selected'));
    await remoteRow('report.csv').click();
    await localRow('photo.jpg').click();
    await page().click('[data-act=download]');
    await localRow('report.csv').waitFor();
    assert.ok((await localRow('photo.jpg').getAttribute('class')).includes('selected'));
    assert.strictEqual(sha(path.join(pc, 'report.csv')), sha(path.join(remote, 'report.csv')));
    assert.strictEqual(await app().evaluate(() => global.asked), 0);
    fs.writeFileSync(path.join(pc, 'appeared.txt'), 'x');
    await localRow('photo.jpg').click();
    await page().keyboard.press('F5');
    await localRow('appeared.txt').waitFor();
  });

  await step('dragging between the panels, both ways; conflict shows sizes and dates', async () => {
    await drag(localRow('release notes.md'), page().locator('#filelist'), { x: 60, y: 150 });
    await until(() => fs.existsSync(path.join(remote, 'release notes.md')), 'dragged up');
    await drag(localRow('notes.txt'), page().locator('#filelist'), { x: 60, y: 150 });
    await page().waitForSelector('dialog >> text=File already exists');
    assert.match(await page().locator('dialog[open]').innerText(), /New file\s+41 B[\s\S]*Existing file\s+13 B/);
    await shot('v07-conflict');
    await dialogButton('Skip').click();
    assert.strictEqual(fs.readFileSync(path.join(remote, 'notes.txt'), 'utf8'), 'server notes\n');
    await drag(remoteRow('app.conf'), page().locator('#locallist'), { x: 60, y: 150 });
    await localRow('app.conf').waitFor();
    /* Onto a folder of the other panel. */
    await drag(remoteRow('report.csv'), localRow('site'));
    await until(() => fs.existsSync(path.join(pc, 'site', 'report.csv')), 'into local folder');
    await drag(localRow('photo.jpg'), remoteRow('archive'));
    await until(() => fs.existsSync(path.join(remote, 'archive', 'photo.jpg')), 'into remote folder');
    await page().click('#strip-transfers');
    await page().click('#transfer-clear');
    await page().click('#activity-close');
  });

  await step('terminal height: drag, double click for the default, drag shut, find brings it back', async () => {
    const height = () => page().evaluate(() => document.querySelector('#center').getBoundingClientRect().height);
    const bar = await page().locator('#hsplit').boundingBox();
    await page().mouse.move(bar.x + 200, bar.y + 2);
    await page().mouse.down();
    await page().mouse.move(bar.x + 200, bar.y - 80, { steps: 5 });
    await page().mouse.up();
    assert.ok(Math.abs((await height()) - (bar.y - 80)) < 6);
    await until(() => settings().termHeight < 260, 'saved');
    await page().dblclick('#hsplit');
    await until(() => settings().termHeight === 260, 'the default height');
    const again = await page().locator('#hsplit').boundingBox();
    await page().mouse.move(again.x + 200, again.y + 2);
    await page().mouse.down();
    await page().mouse.move(again.x + 200, 20, { steps: 5 });
    await page().mouse.up();
    await until(async () => (await height()) <= 39, 'collapsed');
    await shot('v08-terminal-collapsed');
    await page().keyboard.press('Control+Shift+F');
    await until(async () => (await height()) > 100, 'expanded');
    await page().press('#find-input', 'Escape');
    await type('clear; echo still$((1+1))here');
    await see('still2here');
    await page().click('[data-act=local]');
    await page().locator('#localpanel').waitFor({ state: 'hidden' });
    const r = await rows();
    assert.ok(Math.abs(r.remote.width - 380) < 2);
    await page().click('[data-act=local]');
    await localRow('photo.jpg').waitFor();
  });

  await step('the local folder is remembered per server', async () => {
    await goLocal(path.join(pc, 'site'));
    await until(() => Object.values(settings().localDirs)[0] === path.join(pc, 'site'), 'saved');
    await relaunch(profile);
    await connect();
    await localRow('index.html').waitFor();
    assert.strictEqual(await page().inputValue('#local-path'), path.join(pc, 'site'));
    await goLocal(pc);
    await fakeShell();
  });

  await step('Edit with > Choose program; the editor gets one path; a save uploads', async () => {
    await openDialog([editor]);
    await remoteRow('app.conf').click({ button: 'right' });
    await shot('v09-remote-menu');
    await menuItem('Edit with ▸').click();
    await shot('v10-edit-with');
    await menuItem('Choose program…').click();
    await until(() => edited().length === 1, 'editor started');
    assert.strictEqual(edited()[0][0], '1');
    assert.ok(lastCopy().startsWith(path.join(profile, 'edit') + path.sep) && lastCopy().endsWith('app.conf'), lastCopy());
    await editState('app.conf', /Editing/);
    const before = fs.statSync(path.join(remote, 'app.conf'));
    fs.writeFileSync(lastCopy(), 'port=9090\r\nname=example\n');
    await until(() => fs.readFileSync(path.join(remote, 'app.conf'), 'utf8') === 'port=9090\r\nname=example\n', 'uploaded');
    await editState('app.conf', /Uploaded \d\d:\d\d/);
    await until(async () => (await remoteRow('app.conf').locator('.size').innerText()) === '24 B', 'panel refreshed');
    assert.strictEqual(fs.statSync(path.join(remote, 'app.conf')).ino, before.ino);
    await shot('v11-editing-bar');
  });

  await step('default editor: set it, then double click and F4 use it; same file reuses the copy', async () => {
    await remoteRow('notes.txt').click({ button: 'right' });
    await menuItem('Edit with ▸').click();
    await menuItem('Set default editor…').click();
    await page().locator('dialog select').selectOption('choose');
    await shot('v12-default-editor');
    await openDialog([editor]);
    await dialogButton('Save').click();
    await until(() => settings().editor === 'custom' && settings().editorPath === editor, 'default saved');
    await remoteRow('notes.txt').dblclick();
    await until(() => edited().length === 2, 'double click');
    const copy = lastCopy();
    await remoteRow('notes.txt').click();
    await page().keyboard.press('F4');
    await until(() => edited().length === 3, 'F4');
    assert.strictEqual(lastCopy(), copy);
    assert.strictEqual(await page().locator('.edit-row').count(), 2);
    await remoteRow('logs').dblclick();
    await remoteRow('today.log').waitFor();
    assert.strictEqual(edited().length, 3, 'folders are opened, not edited');
    await goRemote(remote);
    /* The window cannot set the program. */
    await page().evaluate(() => window.dermaga.setSettings({ editorPath: '/bin/false', editor: 'custom', localDirs: { x: '/' } }));
    assert.strictEqual(settings().editorPath, editor);
  });

  const notesCopy = () => path.join(path.dirname(path.dirname(edited()[1][1])), 'file', 'notes.txt');
  await step('binary file asks before editing; changed on the server offers three choices', async () => {
    await remoteRow('blob.bin').dblclick();
    await page().waitForSelector('dialog >> text=Edit this file?');
    await shot('v13-binary');
    await dialogButton('Cancel').click();
    await sleep(300);
    assert.strictEqual(edited().length, 3);
    fs.writeFileSync(path.join(remote, 'notes.txt'), 'changed by a colleague\n');
    fs.writeFileSync(notesCopy(), 'my own change\n');
    await page().waitForSelector('dialog >> text=The file was changed on the server');
    await shot('v14-edit-conflict');
    await dialogButton('Keep server version').click();
    await editState('notes.txt', /Not uploaded: Server version kept/);
    await editButton('notes.txt', 'Retry');
    await page().waitForSelector('dialog >> text=The file was changed on the server');
    await dialogButton('Overwrite').click();
    await until(() => fs.readFileSync(path.join(remote, 'notes.txt'), 'utf8') === 'my own change\n', 'overwritten');
    await editState('notes.txt', /Uploaded/);
  });

  await step('saving an empty file asks first', async () => {
    fs.writeFileSync(notesCopy(), '');
    await page().waitForSelector('dialog >> text=Upload an empty file?');
    await shot('v15-empty');
    await dialogButton('Do not upload').click();
    await editState('notes.txt', /Not uploaded: The file is empty/);
    assert.strictEqual(fs.readFileSync(path.join(remote, 'notes.txt'), 'utf8'), 'my own change\n');
    fs.writeFileSync(notesCopy(), 'filled again\n');
    await editState('notes.txt', /Uploaded/);
  });

  await step('permission denied: Not uploaded, Show local copy, Stop editing asks before discarding', async () => {
    fs.chmodSync(path.join(remote, 'report.csv'), 0o444);
    await page().click('[data-act=refresh]');
    await remoteRow('report.csv').dblclick();
    await until(() => edited().length === 4, 'editor');
    const copy = lastCopy();
    fs.writeFileSync(copy, 'a,b\n3,4\n');
    await editState('report.csv', /Not uploaded: Permission denied/);
    await shot('v16-not-uploaded');
    /* Smallest window with the transfer and editing bars open. */
    await size(900, 560);
    await shot('v26-min-window-bars');
    const small = await page().evaluate(() => [document.querySelector('#center').offsetHeight, document.querySelector('#filelist').offsetHeight, document.querySelector('#locallist').offsetHeight]);
    assert.ok(small[0] >= 90 && Math.max(small[1], small[2]) >= 26, JSON.stringify(small));
    await size(1280, 800);
    await editButton('report.csv', 'Show local copy');
    assert.deepStrictEqual(await app().evaluate(() => global.revealed), [copy]);
    await editButton('report.csv', 'Stop editing');
    await page().waitForSelector('dialog >> text=Discard the changes');
    await shot('v17-discard');
    await dialogButton('Cancel').click();
    assert.ok(fs.existsSync(copy));
    await editButton('report.csv', 'Stop editing');
    await dialogButton('Discard changes').click();
    await until(async () => (await editRow('report.csv').count()) === 0, 'stopped');
    assert.strictEqual((await app().evaluate(() => global.trashed)).length, 1);
  });

  const confCopy = () => edited()[0][1];
  await step('connection lost: the save waits as Not uploaded; Reconnect and Retry', async () => {
    /* Only the processes of the throwaway user. */
    require('child_process').execFileSync('pkill', ['-KILL', '-u', server.user]);
    await page().waitForSelector('.term-status:visible');
    fs.writeFileSync(confCopy(), 'port=7070\n');
    await editState('app.conf', /Not uploaded: Not connected/);
    await page().locator('.term-status:visible button').click();
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await connected();
    await editButton('app.conf', 'Retry');
    await until(() => fs.readFileSync(path.join(remote, 'app.conf'), 'utf8') === 'port=7070\n', 'retried');
    await editState('app.conf', /Uploaded/);
  });

  await step('Move is refused for a file being edited', async () => {
    /* The saves that failed above have said so; their messages stay until closed and lie over the list. */
    await page().evaluate(() => document.querySelectorAll('#toasts .dismiss').forEach((b) => b.click()));
    await remoteRow('app.conf').click();
    await page().keyboard.press('Shift+F6');
    await page().locator('dialog input').fill(path.join(remote, 'archive'));
    await shot('v18-move-to');
    await dialogButton('Move').click();
    await page().waitForSelector('dialog >> text=Move finished with problems');
    assert.match(await page().locator('dialog[open]').innerText(), /app\.conf: It is being edited/);
    await shot('v19-move-report');
    await dialogButton('Close').click();
    assert.ok(fs.existsSync(path.join(remote, 'app.conf')));
  });

  await step('Duplicate (Shift+F5): suggested name; several into a folder; Move To and drag to move', async () => {
    await remoteRow('release notes.md').click();
    await page().keyboard.press('Shift+F5');
    const input = page().locator('dialog input');
    assert.strictEqual(await input.inputValue(), path.join(remote, 'release notes - copy.md'));
    await shot('v20-duplicate');
    await dialogButton('Duplicate').click();
    await remoteRow('release notes - copy.md').waitFor();
    await remoteRow('release notes - copy.md').click();
    await remoteRow('site').click({ modifiers: ['Control'] });
    await page().keyboard.press('Shift+F5');
    assert.strictEqual(await input.inputValue(), remote);
    await input.fill(path.join(remote, 'logs'));
    await dialogButton('Duplicate').click();
    await until(() => fs.existsSync(path.join(remote, 'logs', 'site', 'index.html')) && fs.existsSync(path.join(remote, 'logs', 'release notes - copy.md')), 'copied');
    await remoteRow('release notes - copy.md').click({ button: 'right' });
    await menuItem(/Move to…/).click();
    await input.fill(path.join(remote, 'archive'));
    await dialogButton('Move').click();
    await until(() => fs.existsSync(path.join(remote, 'archive', 'release notes - copy.md')), 'moved');
    await until(async () => (await remoteRow('release notes - copy.md').count()) === 0, 'refreshed');
    await drag(remoteRow('photo.jpg'), remoteRow('logs'));
    await page().waitForSelector('dialog >> text=Into the folder:');
    await shot('v21-drag-move');
    await dialogButton('Cancel').click();
    assert.ok(fs.existsSync(path.join(remote, 'photo.jpg')));
    await drag(remoteRow('photo.jpg'), remoteRow('logs'));
    await dialogButton('Move').click();
    await until(() => fs.existsSync(path.join(remote, 'logs', 'photo.jpg')) && !fs.existsSync(path.join(remote, 'photo.jpg')), 'drag moved');
  });

  await step('a long Duplicate shows in the bottom bar and can be cancelled', async () => {
    const rc = path.join(server.home, '.bashrc');
    const original = fs.readFileSync(rc, 'utf8');
    /* A cp that takes long, only for the throwaway user. */
    put(server.home, 'slowbin/cp', '#!/bin/sh\nexec sleep 40\n');
    fs.chmodSync(path.join(server.home, 'slowbin/cp'), 0o755);
    server.own(path.join(server.home, 'slowbin'));
    fs.writeFileSync(rc, `PATH="$HOME/slowbin:$PATH"\n${original}`);
    try {
      await remoteRow('notes.txt').click();
      await page().keyboard.press('Shift+F5');
      await dialogButton('Duplicate').click();
      await page().locator('.operation').waitFor();
      /* Until the slow command is really running. */
      await until(() => { try { require('child_process').execFileSync('pgrep', ['-u', server.user, '-f', '^sleep 40$']); return true; } catch { return false; } }, 'cp running');
      await shot('v22-operation');
      await page().locator('.operation button').click();
      await page().waitForSelector('dialog >> text=Duplicate cancelled');
      assert.match(await page().locator('dialog[open]').innerText(), /may be incomplete[\s\S]*dermaga-partial/);
      await shot('v23-cancelled');
      await dialogButton('Close').click();
      await page().locator('.operation').waitFor({ state: 'detached' });
      await until(() => { try { require('child_process').execFileSync('pgrep', ['-u', server.user, '-f', '^sleep 40$']); return false; } catch { return true; } }, 'cp stopped', 5000);
    } finally {
      fs.writeFileSync(rc, original);
    }
  });

  await step('closing a tab or the app with an unuploaded change asks first', async () => {
    fs.chmodSync(path.join(remote, 'app.conf'), 0o444);
    fs.writeFileSync(confCopy(), 'port=1111\n');
    await editState('app.conf', /Not uploaded/);
    await page().locator('.tab.active button').click();
    await page().waitForSelector('dialog >> text=not uploaded');
    await shot('v24-close-tab');
    await dialogButton('Cancel').click();
    await app().evaluate(({ dialog, BrowserWindow }) => {
      global.quit = [];
      dialog.showMessageBox = async (_w, o) => { global.quit.push(o.detail); return { response: 1 }; };
      BrowserWindow.getAllWindows()[0].close();
    });
    await until(async () => (await app().evaluate(() => global.quit.length)) === 1, 'asked');
    assert.match(await app().evaluate(() => global.quit[0]), /1 edited file is not uploaded/);
  });

  await step('after a sudden end, unuploaded edits are offered; uploaded copies are removed', async () => {
    const conf = confCopy();
    const notes = notesCopy();
    const gone = app().waitForEvent('close');
    app().process().kill('SIGKILL');
    await gone;
    await launch(profile);
    await size(1280, 800);
    await page().waitForSelector('dialog >> text=Edited files not uploaded');
    assert.match(await page().locator('dialog[open]').innerText(), /app\.conf — Example server/);
    await shot('v25-recovered');
    await dialogButton('OK').click();
    assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'port=1111\n');
    assert.ok(!fs.existsSync(notes));
    assert.strictEqual(await page().locator('.edit-row').count(), 1);
    await fakeShell();
    fs.chmodSync(path.join(remote, 'app.conf'), 0o644);
    await connect();
    await editButton('app.conf', 'Retry');
    await until(() => fs.readFileSync(path.join(remote, 'app.conf'), 'utf8') === 'port=1111\n', 'uploaded after restart');
    await editState('app.conf', /Uploaded/);
  });

  await step('uploaded copies are removed when the tab closes', async () => {
    const conf = confCopy();
    await page().locator('.tab.active button').click();
    await dialogButton('Close tab').click();
    await until(() => !fs.existsSync(conf), 'copy removed');
    await page().locator('#editing').waitFor({ state: 'hidden' });
    await page().click('[data-act=local]');
  });

  const localEdited = async (count, name) => {
    await until(() => edited().length === count, `editor start ${count} for ${name}`);
    assert.deepStrictEqual(edited().at(-1), ['1', path.join(pc, name)]);
  };
  await step('This PC: double click, F4 and Edit open the file itself; nothing is transferred or copied', async () => {
    /* The default editor chosen earlier is still set for this profile. */
    assert.strictEqual(settings().editorPath, editor);
    await page().click('[data-act=local]');
    await goLocal(pc);
    const before = edited().length;
    const bars = await page().locator('.edit-row').count();
    const serverFiles = () => fs.readdirSync(remote).sort().map((n) => `${n} ${fs.statSync(path.join(remote, n)).mtimeMs}`);
    const untouched = serverFiles();
    await localRow('release notes.md').dblclick();
    await localEdited(before + 1, 'release notes.md');
    await localRow('notes.txt').click();
    await page().keyboard.press('F4');
    await localEdited(before + 2, 'notes.txt');
    await localRow('notes.txt').click({ button: 'right' });
    await shot('v26-local-edit-menu');
    await menuItem(/^Edit\s*F4$/).click();
    await localEdited(before + 3, 'notes.txt');
    assert.strictEqual(await page().locator('.edit-row').count(), bars, 'no Editing bar entry');
    await sleep(500);
    assert.deepStrictEqual(serverFiles(), untouched, 'a double click must not transfer');
    await localRow('site').dblclick();
    await localRow('index.html').waitFor();
    assert.strictEqual(edited().length, before + 3, 'folders are opened, not edited');
    await goLocal(pc);
    await localRow('site').click({ button: 'right' });
    assert.ok(await menuItem(/^Edit\s*F4$/).isDisabled());
    await page().keyboard.press('Escape');
    await page().keyboard.press('F4');
    await sleep(300);
    assert.strictEqual(edited().length, before + 3);
  });

  await step('This PC: .bat and .exe files go to the editor as text and are never run; binary asks', async () => {
    const marker = path.join(work, 'was-run');
    fs.writeFileSync(path.join(pc, 'start.bat'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(pc, 'tool.exe'), Buffer.from([0x4d, 0x5a, 0, 0, 1]), { mode: 0o755 });
    await page().click('[data-local=refresh]');
    const before = edited().length;
    await localRow('start.bat').dblclick();
    await localEdited(before + 1, 'start.bat');
    await localRow('tool.exe').dblclick();
    await page().waitForSelector('dialog >> text=Edit this file?');
    assert.match(await page().locator('dialog').innerText(), /tool\.exe[\s\S]*does not look like a text file/);
    await shot('v27-local-binary');
    await dialogButton('Cancel').click();
    await sleep(300);
    assert.strictEqual(edited().length, before + 1);
    await localRow('tool.exe').dblclick();
    await dialogButton('Edit').click();
    await localEdited(before + 2, 'tool.exe');
    await sleep(300);
    assert.ok(!fs.existsSync(marker), 'the file was run');
  });

  await step('This PC: Edit with > Choose program; the list is read again when the window is active again', async () => {
    const other = path.join(work, 'other-editor.sh');
    const otherLog = path.join(work, 'other.log');
    fs.writeFileSync(other, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${otherLog}'\n`, { mode: 0o755 });
    await openDialog([other]);
    await localRow('notes.txt').click({ button: 'right' });
    await menuItem('Edit with ▸').click();
    await menuItem('Choose program…').click();
    await until(() => fs.existsSync(otherLog) && fs.readFileSync(otherLog, 'utf8') === `${path.join(pc, 'notes.txt')}\n`, 'chosen program');

    for (let i = 0; i < 80; i++) fs.writeFileSync(path.join(pc, `z${String(i).padStart(2, '0')}`), '');
    await page().click('[data-local=refresh]');
    await localRow('notes.txt').click();
    await page().locator('#locallist').evaluate((n) => { n.scrollTop = 600; });
    const scroll = await page().locator('#locallist').evaluate((n) => n.scrollTop);
    assert.ok(scroll > 200, `${scroll}`);
    await page().click('#local-path ~ .edit-path');
    await page().fill('#local-path', 'half typed');
    const items = async () => Number((await page().locator('#localcount').innerText()).match(/\d+/)[0]);
    const count = await items();
    fs.writeFileSync(path.join(pc, 'notes.txt'), 'saved by the editor\n');
    fs.writeFileSync(path.join(pc, 'z80-new'), '');
    await page().evaluate(() => window.dispatchEvent(new Event('focus')));
    await until(async () => (await items()) === count + 1, 'refreshed');
    assert.match(await page().locator('#localcount').innerText(), /1 selected/);
    assert.strictEqual(await page().locator('#locallist').evaluate((n) => n.scrollTop), scroll);
    assert.strictEqual(await page().inputValue('#local-path'), 'half typed');
    await page().press('#local-path', 'Escape');
    await page().locator('#locallist').evaluate((n) => { n.scrollTop = 0; });
    await until(async () => (await localRow('notes.txt').locator('.size').innerText()) === '20 B', 'new size shown');
    assert.ok((await localRow('notes.txt').getAttribute('class')).includes('selected'));
    for (const name of fs.readdirSync(pc)) if (name.startsWith('z') || ['start.bat', 'tool.exe'].includes(name)) fs.rmSync(path.join(pc, name));
    fs.writeFileSync(path.join(pc, 'notes.txt'), 'local notes, longer than the server ones\n');
    await page().click('[data-local=refresh]');
  });

  await step('This PC: back to one panel', async () => {
    await page().click('[data-act=local]');
  });
};
