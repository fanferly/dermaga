// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* UI steps for section 18: splitters, collapsing, icon buttons, updates and startup times. */
const http = require('http');
const crypto = require('crypto');

module.exports = async (ctx) => {
  const { step, shot, size, until, sleep, assert, fs, path, server, work, connected, see, type, profileDir, relaunch, dialogButton } = ctx;
  const page = () => ctx.page;
  const app = () => ctx.app;
  const profile = profileDir('p-v4');
  const local = profileDir('v4-files');
  fs.writeFileSync(path.join(local, 'one.txt'), '1');
  fs.writeFileSync(path.join(local, 'two.txt'), '2');
  const settings = () => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
  const box = (selector) => page().locator(selector).boundingBox();
  const hit = (x, y) => page().evaluate(([px, py]) => {
    const n = document.elementFromPoint(px, py);
    return n.id || n.dataset.side || n.className || n.tagName;
  }, [x, y]);
  const press = async (x, y, toX, toY) => {
    await page().mouse.move(x, y);
    await page().mouse.down();
    await page().mouse.move(toX, toY, { steps: 6 });
  };
  const drag = async (...points) => { await press(...points); await page().mouse.up(); };
  const widths = () => page().evaluate(() => Object.fromEntries(['#sidebar', '#panel', '#localpanel', '#center'].map((s) => [s.slice(1), Math.round(document.querySelector(s).getBoundingClientRect().width)])));
  const connect = async () => {
    await page().dblclick('#tree .row.server >> nth=0');
    await page().locator('dialog input[type=password]').fill(server.password);
    await page().keyboard.press('Enter');
    await page().waitForSelector('dialog >> text=Trust this server?', { timeout: 2500 }).then(() => dialogButton('Trust').click(), () => {});
    await connected();
    await see('$');
  };
  const bars = { left: '.splitter[data-side=left]', right: '.splitter[data-side=right]', gutter: '#gutter', top: '#hsplit' };

  await step('v4: every bar is caught over 12 px and covers little of the list before it', async () => {
    await relaunch(profile);
    await page().evaluate((s) => window.dermaga.saveServer(s), { name: 'Example server', host: '127.0.0.1', port: server.port, username: server.user });
    await relaunch(profile);
    await size(1280, 800);
    await connect();
    const around = async (selector, name) => {
      const b = await box(selector);
      const row = selector === '#hsplit';
      /* Away from the middle, where the bar between the two panels meets this one. */
      const at = (offset) => (row ? hit(b.x + 40, b.y + offset) : hit(b.x + offset, b.y + b.height / 2));
      for (let offset = -2.5; offset < 9; offset += 1) assert.strictEqual(await at(offset), name, `${selector} at ${offset}`);
      for (const offset of [-4.5, 10]) assert.notStrictEqual(await at(offset), name, `${selector} at ${offset}`);
      assert.ok((row ? b.height : b.width) <= 4.5);
    };
    await around(bars.left, 'left');
    await around(bars.right, 'right');
    await page().click('[data-act=local]');
    await page().click('#local-path ~ .edit-path');
    await page().fill('#local-path', local);
    await page().press('#local-path', 'Enter');
    await page().locator('#locallist .file', { hasText: 'two.txt' }).waitFor();
    await around(bars.left, 'left');
    await around(bars.gutter, 'gutter');
    await around(bars.top, 'hsplit');
  });

  await step('splitters: a press beside the line drags it, never a rubber band or text selection', async () => {
    await page().locator('#locallist .file', { hasText: 'one.txt' }).click();
    const bar = await box(bars.gutter);
    const list = await box('#filelist');
    const before = await widths();
    /* 8 px from the left edge of the bar: over the empty part of the server list. */
    await press(bar.x + 8, list.y + list.height - 30, bar.x + 108, list.y + list.height - 90);
    const during = await page().evaluate(() => [document.body.className, document.querySelectorAll('.band').length, String(getSelection()),
      getComputedStyle(document.querySelector('#filelist')).cursor]);
    assert.deepStrictEqual(during, ['resizing-col', 0, '', 'col-resize']);
    await page().mouse.up();
    assert.strictEqual(await page().evaluate(() => document.body.className), '');
    assert.ok((await widths()).localpanel > before.localpanel + 80, JSON.stringify([before, await widths()]));
    assert.strictEqual(await page().locator('#locallist .file.selected').count(), 1);
    await until(() => settings().localSplit > 0.55, 'saved');
  });

  await step('splitters: losing the pointer ends the drag', async () => {
    const bar = await box(bars.left);
    await press(bar.x + 2, 400, bar.x + 42, 400);
    await page().evaluate(() => {
      const n = document.querySelector('.splitter[data-side=left]');
      n.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
    });
    const stopped = (await widths()).sidebar;
    await page().mouse.move(bar.x + 200, 400, { steps: 4 });
    assert.strictEqual((await widths()).sidebar, stopped);
    assert.strictEqual(await page().evaluate(() => document.body.className), '');
    await page().mouse.up();
  });

  await step('splitters: double click for the default, arrow keys when focused', async () => {
    const centre = async (selector) => { const b = await box(selector); return selector === '#hsplit' ? [b.x + b.width / 2, b.y + 2] : [b.x + 2, b.y + b.height / 2]; };
    await page().mouse.dblclick(...(await centre(bars.left)));
    await until(() => settings().sidebarWidth === 260, 'sidebar default');
    await page().mouse.dblclick(...(await centre(bars.gutter)));
    await until(() => settings().localSplit === 0.5, 'split default');
    await page().locator(bars.left).press('ArrowRight');
    await until(async () => (await widths()).sidebar === 270, 'arrow');
    await page().locator(bars.left).press('Shift+ArrowLeft');
    await until(() => settings().sidebarWidth === 220, 'shift arrow');
    await page().locator(bars.gutter).press('ArrowRight');
    await until(() => Math.abs(settings().localSplit - 0.52) < 0.001, 'split arrow');
    const tall = settings().termHeight;
    await page().locator('#hsplit').press('ArrowUp');
    await until(() => settings().termHeight === tall - 10, 'height arrow');
    await page().mouse.dblclick(...(await centre(bars.top)));
    await until(() => settings().termHeight === 260, 'height default');
    await page().mouse.dblclick(...(await centre(bars.left)));
    await page().mouse.dblclick(...(await centre(bars.gutter)));
    await page().click('[data-act=local]');
    await page().locator(bars.right).press('ArrowLeft');
    await until(() => settings().panelWidth === 390, 'panel arrow');
    await page().mouse.dblclick(...(await centre(bars.right)));
    await until(() => settings().panelWidth === 380, 'panel default');
  });

  await step('splitters: the terminal follows a drag without flooding the server with sizes', async () => {
    await app().evaluate(({ ipcMain }) => { global.sizes = []; ipcMain.on('session:resize', (_e, _id, cols) => global.sizes.push([Date.now(), cols])); });
    const bar = await box(bars.right);
    const started = Date.now();
    await page().mouse.move(bar.x + 2, 400);
    await page().mouse.down();
    for (let i = 1; i <= 60; i++) { await page().mouse.move(bar.x + 2 - i * 5, 400); await sleep(12); }
    await page().mouse.up();
    const took = Date.now() - started;
    await sleep(400);
    const sent = await app().evaluate(() => global.sizes);
    console.log(`     ${sent.length} sizes sent during ${took} ms of dragging`);
    assert.ok(sent.length >= 2 && sent.length <= took / 120 + 3, `${sent.length} in ${took} ms`);
    const cols = await page().evaluate(() => document.querySelector('.term-pane.active .xterm-rows > div').textContent.length);
    await type('clear; echo W $(tput cols) END');
    await until(async () => (await page().locator('.term-pane.active .xterm-rows').textContent()).replace(/\u00a0/g, ' ').includes(`W ${sent.at(-1)[1]} END`), `the last size ${sent.at(-1)[1]} (${cols})`);
    await page().mouse.dblclick((await box(bars.right)).x + 2, 400);
  });

  await step('sidebar collapses to a rail by button, Ctrl+Shift+B and dragging; connected servers stay marked', async () => {
    const collapsed = async () => (await widths()).sidebar === 52;
    await page().click('#btn-collapse');
    await until(collapsed, 'collapsed by the button');
    assert.ok(!(await page().locator('#tree').isVisible()) && !(await page().locator('#search').isVisible()));
    const mark = page().locator('#rail-servers button');
    assert.deepStrictEqual([await mark.count(), await mark.getAttribute('aria-label'), await mark.innerText()], [1, 'Example server, connected', 'EX']);
    await shot('v40-sidebar-rail-1280');
    await until(() => settings().sidebarCollapsed === true && settings().sidebarWidth === 260, 'saved');
    await page().click('#btn-expand');
    await until(async () => (await widths()).sidebar === 260, 'expanded');
    await page().locator('.term-pane.active .xterm-screen').click();
    await page().keyboard.press('Control+Shift+B');
    await until(collapsed, 'collapsed by the keys');
    await page().keyboard.press('Control+Shift+B');
    await until(async () => (await widths()).sidebar === 260, 'expanded by the keys');
    let bar = await box(bars.left);
    await drag(bar.x + 2, 400, 60, 400);
    await until(collapsed, 'collapsed by dragging');
    assert.strictEqual(settings().sidebarWidth, 260, 'the width from before is kept');
    await relaunch(profile);
    assert.ok(await collapsed(), 'still collapsed after a restart');
    assert.strictEqual(await page().locator('#rail-servers button').count(), 0);
    bar = await box(bars.left);
    await drag(bar.x + 2, 400, 300, 400);
    await until(async () => (await widths()).sidebar === 300, 'dragged open');
    await page().mouse.dblclick(301, 400);
    await until(() => settings().sidebarWidth === 260, 'default');
  });

  await step('file panel collapses by its button, Files, Ctrl+Shift+E and dragging past the minimum', async () => {
    await connect();
    const hidden = () => until(async () => !(await page().locator('#panel').isVisible()), 'collapsed');
    const shown = () => page().locator('#panel').waitFor();
    await page().click('[data-act=more]');
    await page().getByRole('menuitem', { name: 'Collapse files' }).click();
    await hidden();
    await until(() => settings().panelOpen === false, 'saved');
    await page().click('#btn-panel');
    await shown();
    await page().keyboard.press('Control+Shift+E');
    await hidden();
    await page().keyboard.press('Control+Shift+E');
    await shown();
    let bar = await box(bars.right);
    await drag(bar.x + 2, 400, bar.x - 60, 400);
    const chosen = (await widths()).panel;
    bar = await box(bars.right);
    /* Below the minimum, but not far enough to mean it. */
    await drag(bar.x + 2, 400, 1280 - 260, 400);
    assert.strictEqual((await widths()).panel, 280);
    await page().mouse.dblclick((await box(bars.right)).x + 2, 400);
    bar = await box(bars.right);
    await drag(bar.x + 2, 400, bar.x - 60, 400);
    bar = await box(bars.right);
    await drag(bar.x + 2, 400, 1260, 400);
    await hidden();
    await page().click('#btn-panel');
    await shown();
    assert.strictEqual((await widths()).panel, chosen, 'the width from before is kept');
  });

  await step('icon buttons: one size, a name and a tooltip each, both toolbars on one row at 1280 px', async () => {
    await page().click('[data-act=local]');
    await page().locator('#locallist .file').first().waitFor();
    await size(1280, 800);
    const found = await page().evaluate(() => [...document.querySelectorAll('.tool, [data-icon]')].filter((b) => b.getClientRects().length).map((b) => {
      const r = b.getBoundingClientRect();
      return { name: b.getAttribute('aria-label'), title: b.title, w: r.width, h: r.height, labelled: b.classList.contains('labelled'), icons: b.querySelectorAll('svg').length };
    }));
    assert.ok(found.length >= 20, String(found.length));
    for (const b of found) assert.ok(b.name && b.title && b.h === 28 && (b.labelled ? b.w > 28 : b.w === 28) && b.icons === 1, JSON.stringify(b));
    /* The number of lines each toolbar takes; hidden buttons do not count. */
    const rows = () => page().evaluate(() => [...document.querySelectorAll('.panel-tools')].map((t) => new Set([...t.children].filter((n) => n.getClientRects().length)
      .map((n) => { const r = n.getBoundingClientRect(); return Math.round(r.top + r.height / 2); })).size));
    assert.deepStrictEqual(await rows(), [1, 1]);
    for (const [name, role] of [['Upload', 'button'], ['Download', 'button'], ['Follow', 'button'], ['Find', 'button'], ['Add server', 'button']]) {
      assert.ok(await page().getByRole(role, { name, exact: true }).count(), name);
    }
    assert.strictEqual(await page().locator('[data-act=download]').getAttribute('title'), 'Select files or folders on the server to download them');
    assert.strictEqual(await page().evaluate(() => /[\u{1F300}-\u{1FAFF}]/u.test(document.body.innerText)), false);
    assert.ok(await page().locator('#locallist .file .ficon svg').count() >= 2 && await page().locator('#tree .row.server svg').count() >= 1);
    /* A pressed button is filled, not only coloured. */
    const fill = (s) => page().locator(s).evaluate((n) => getComputedStyle(n).backgroundColor);
    assert.notStrictEqual(await fill('[data-act=local]'), await fill('[data-act=up]'));
    await page().locator('[data-act=up]').focus();
    await page().keyboard.press('Tab');
    assert.match(await page().evaluate(() => getComputedStyle(document.activeElement).outlineStyle), /solid/);
    await shot('v41-icons-local-1280');
    await size(1920, 1080);
    await shot('v41-icons-local-1920');
    await size(900, 560);
    assert.deepStrictEqual((await rows()).filter((n) => n > 1), []);
    await shot('v42-icons-min-local');
    await page().click('#tab-remote');
    await shot('v43-icons-min-server');
    await page().click('#tab-local');
    await page().click('#btn-collapse');
    await shot('v44-min-rail');
    await page().click('#btn-expand');
    await page().click('#tab-remote');
    await page().click('[data-act=local]');
    await size(1280, 800);
    await shot('v45-icons-server-1280');
    await size(1920, 1080);
    await shot('v45-icons-server-1920');
    await size(1280, 800);
  });

  /* ---------- updates, against a stand-in on 127.0.0.1 ---------- */
  const setup = Buffer.from('#!/bin/sh\n# pretend installer\n'.repeat(4000));
  const sha = crypto.createHash('sha256').update(setup).digest('hex');
  const asked = [];
  let body = setup;
  let base = '';
  const releases = () => [{
    tag_name: 'dermaga-v9.0.0', draft: false, prerelease: true, body: 'New things <img src=x onerror="document.title=1">',
    assets: [['Dermaga-Setup-9.0.0.exe', setup.length], ['SHA256SUMS.txt', 92]].map(([name, length]) => ({ name, size: length, browser_download_url: `${base}/download/dermaga-v9.0.0/${name}` })),
  }];
  const stub = http.createServer((req, res) => {
    asked.push(req.url);
    if (req.url === '/releases') return res.end(JSON.stringify(releases()));
    if (req.url.endsWith('/SHA256SUMS.txt')) return res.end(`${sha}  Dermaga-Setup-9.0.0.exe\n`);
    if (req.url.endsWith('.exe')) { res.writeHead(302, { location: '/files/setup' }); return res.end(); }
    if (req.url === '/files/setup') return res.end(body);
    res.writeHead(404);
    return res.end();
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${stub.address().port}`;
  const installDir = profileDir('v4-installed');
  fs.writeFileSync(path.join(installDir, 'Uninstall Dermaga.exe'), '');
  const log = path.join(work, 'installer.json');
  const updateProfile = profileDir('p-v4-update');
  const stored = () => JSON.parse(fs.readFileSync(path.join(updateProfile, 'settings.json'), 'utf8'));
  const bar = () => page().locator('#updatebar');
  const link = () => page().locator('#strip-update');
  /* "Update available" in the strip opens the small panel with the choices. */
  const openBar = async () => { await link().waitFor(); if (!(await bar().isVisible())) await link().click(); };
  const openUpdates = async () => {
    await page().click('#btn-settings');
    await page().locator('dialog nav').getByRole('button', { name: 'Updates', exact: true }).click();
  };
  const launch = async (extra = {}) => {
    Object.assign(process.env, { DERMAGA_UPDATE_TEST: base, DERMAGA_UPDATE_LOG: log, ...extra });
    try { await relaunch(updateProfile); } finally { for (const k of ['DERMAGA_UPDATE_TEST', 'DERMAGA_UPDATE_LOG', 'DERMAGA_UPDATE_EXE']) delete process.env[k]; }
  };
  const again = () => fs.writeFileSync(path.join(updateProfile, 'settings.json'), JSON.stringify({ ...stored(), lastUpdateCheck: 0 }));
  const downloads = () => fs.readdirSync(require('os').tmpdir()).filter((n) => n.startsWith('dermaga-update-'));

  try {
    await step('update: the bar appears once the window is in use; notes are plain text; Later hides it', async () => {
      await launch();
      await openBar();
      assert.strictEqual(await bar().locator('span').innerText(), 'Dermaga 9.0.0 is available');
      assert.deepStrictEqual(await bar().locator('button').allInnerTexts(), ["What's new", 'Update', 'Later', 'Skip this version']);
      await shot('v46-update-bar-1280');
      await size(900, 560);
      await shot('v47-update-bar-min');
      await size(1920, 1080);
      await shot('v46-update-bar-1920');
      await size(1280, 800);
      await bar().getByRole('button', { name: "What's new" }).click();
      assert.match(await page().locator('dialog .notes').innerText(), /New things <img src=x onerror=/);
      assert.strictEqual(await page().locator('dialog img').count(), 0);
      await shot('v48-update-notes');
      await dialogButton('Close').click();
      await openBar();
      await bar().getByRole('button', { name: 'Later' }).click();
      await bar().waitFor({ state: 'hidden' });
      assert.ok(!(await link().isVisible()));
      assert.ok(stored().lastUpdateCheck > Date.now() - 60000);
    });

    await step('update: asked at most once a day, never when switched off; Skip is remembered', async () => {
      const quiet = async () => {
        const before = asked.length;
        await launch();
        await sleep(3500);
        assert.strictEqual(asked.length, before);
        assert.ok(!(await link().isVisible()));
      };
      await quiet();
      again();
      await launch();
      await openBar();
      await bar().getByRole('button', { name: 'Skip this version' }).click();
      await until(() => stored().skippedVersion === '9.0.0', 'saved');
      again();
      const before = asked.length;
      await launch();
      await until(() => asked.length > before, 'asked again');
      await sleep(500);
      assert.ok(!(await link().isVisible()), 'the skipped version is not offered again');
      await openUpdates();
      await page().getByLabel('Check for updates automatically').uncheck();
      await until(() => stored().updateCheck === false, 'saved');
      await dialogButton('Done').click();
      again();
      await quiet();
    });

    await step('update: the About button says what it found; a portable copy opens the release page', async () => {
      await app().evaluate(({ shell }) => { global.opened = []; shell.openExternal = async (url) => { global.opened.push(url); }; });
      await openUpdates();
      await page().getByRole('button', { name: 'Check now', exact: true }).click();
      await page().getByText('Version 9.0.0 is available; see "Update available" at the bottom.').waitFor();
      await shot('v49-about-update');
      await dialogButton('Done').click();
      await openBar();
      await bar().getByRole('button', { name: 'Update' }).click();
      await bar().waitFor({ state: 'hidden' });
      assert.deepStrictEqual(await app().evaluate(() => global.opened), ['https://github.com/fanferly/lumiera-releases/releases/tag/dermaga-v9.0.0']);
      assert.ok(!asked.some((u) => u.endsWith('.exe')));
    });

    const offer = async () => {
      await launch({ DERMAGA_UPDATE_EXE: path.join(installDir, 'Dermaga.exe') });
      await openUpdates();
      await page().getByRole('button', { name: 'Check now', exact: true }).click();
      await page().getByText('Version 9.0.0 is available').waitFor();
      await dialogButton('Done').click();
    };

    await step('update: a download that does not match is removed and nothing runs', async () => {
      body = Buffer.alloc(setup.length, 1);
      const before = downloads();
      await offer();
      await openBar();
      await bar().getByRole('button', { name: 'Update' }).click();
      await page().getByText('The download does not match its checksum, so it was removed').waitFor();
      assert.deepStrictEqual(downloads(), before);
      assert.ok(!fs.existsSync(log));
      assert.ok(await bar().getByRole('button', { name: 'Update' }).isEnabled());
      body = setup;
    });

    await step('update: with a session open it asks; Cancel keeps everything; then the checked installer runs', async () => {
      await offer();
      await page().evaluate((s) => window.dermaga.saveServer(s), { name: 'Example server', host: '127.0.0.1', port: server.port, username: server.user });
      await launch({ DERMAGA_UPDATE_EXE: path.join(installDir, 'Dermaga.exe') });
      await connect();
      await openUpdates();
      await page().getByRole('button', { name: 'Check now', exact: true }).click();
      await page().getByText('Version 9.0.0 is available').waitFor();
      await dialogButton('Done').click();
      await app().evaluate(({ dialog }) => { global.asked = []; dialog.showMessageBox = async (_w, o) => { global.asked.push([o.message, o.buttons]); return { response: 1 }; }; });
      const before = downloads();
      await openBar();
      await bar().getByRole('button', { name: 'Update' }).click();
      await until(async () => (await app().evaluate(() => global.asked.length)) === 1, 'the question');
      await until(async () => bar().getByRole('button', { name: 'Update' }).isEnabled(), 'cancelled');
      assert.deepStrictEqual(await app().evaluate(() => global.asked[0]), ['Quit Dermaga and install 9.0.0?', ['Quit and install', 'Cancel']]);
      await until(() => downloads().length === before.length, 'the download removed');
      assert.ok(!fs.existsSync(log) && (await page().locator('.tab.connected').count()) === 1);
      const closed = app().waitForEvent('close');
      await app().evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
      await openBar();
      await bar().getByRole('button', { name: 'Update' }).click();
      await closed;
      const run = JSON.parse(fs.readFileSync(log, 'utf8'));
      assert.deepStrictEqual([path.basename(run.file), run.args, run.sha256], ['Dermaga-Setup-9.0.0.exe', ['--updated', '/S', '--force-run'], sha]);
      assert.ok(path.basename(path.dirname(run.file)).startsWith('dermaga-update-'));
      /* The next start removes the installer. */
      await ctx.launch(updateProfile);
      await until(() => !fs.existsSync(path.dirname(run.file)), 'the installer removed');
    });

    await step('update: offline is silent by itself and explained from the button', async () => {
      stub.closeAllConnections();
      await new Promise((r) => stub.close(r));
      again();
      fs.writeFileSync(path.join(updateProfile, 'settings.json'), JSON.stringify({ ...stored(), updateCheck: true }));
      await launch();
      await sleep(3500);
      assert.strictEqual(await page().locator('.toast').count(), 0);
      assert.ok(!(await link().isVisible()));
      await openUpdates();
      await page().getByRole('button', { name: 'Check now', exact: true }).click();
      await page().getByText('Could not check: GitHub cannot be reached').waitFor();
      await dialogButton('Done').click();
    });
  } finally {
    stub.closeAllConnections();
    stub.close();
  }

  await step('startup times in About, copied without folders, servers or user names', async () => {
    await relaunch(profile);
    await page().click('#btn-settings');
    await page().locator('dialog nav').getByRole('button', { name: 'About', exact: true }).click();
    await page().locator('.startup summary').click();
    await page().locator('.startup td').first().waitFor();
    const table = await page().locator('.startup table').innerText();
    for (const label of ['main.js started', 'App ready', 'Window created', 'Window shown', 'Page loaded', 'Server list usable', 'Runs from']) assert.ok(table.includes(label), label);
    await shot('v50-about-startup');
    await app().evaluate(({ clipboard }) => clipboard.writeText(''));
    await page().getByRole('button', { name: 'Copy startup times' }).click();
    await until(async () => (await app().evaluate(({ clipboard }) => clipboard.readText())).includes('Dermaga 0.6.0'), 'copied');
    const text = await app().evaluate(({ clipboard }) => clipboard.readText());
    for (const secret of [work, server.user, 'Example server', '127.0.0.1', '/home/', '/tmp']) assert.ok(!text.includes(secret), `${secret} in ${text}`);
    console.log(text.split('\n').map((l) => `     ${l}`).join('\n'));
    await size(900, 560);
    await shot('v51-about-min');
    await size(1280, 800);
    await dialogButton('Done').click();
  });
};
