// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The part of the drive about two servers: This PC giving way to another server, the arrows,
 * dragging, Copy to server, Ctrl+C and Ctrl+V, and what closing a tab does. Called by drive.js
 * with no tab open; needs a keyring, as both passwords are saved.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sleep } = require('./webdriver');
const { remoteFolder, waitFor } = require('./drive-files');
const { part } = require('./parts');

module.exports = async function between({ w, p, env, shot, server: startServer }) {
  const q = JSON.stringify;
  const second = await startServer();
  try {
    const web = remoteFolder(env.sshd);
    const db = remoteFolder(second);
    const fake = web.root === '/home/sam';
    const big = fake ? 8 << 20 : 2 ** 30;
    const put = (side, sshd, name, data) => {
      if (fake) return side.write(name, data);
      fs.mkdirSync(path.dirname(path.join(sshd.home, name)), { recursive: true });
      fs.writeFileSync(path.join(sshd.home, name), data);
      return undefined;
    };
    put(web, env.sshd, 'copy-app.conf', 'listen 8080\n');
    put(web, env.sshd, 'copy-notes.txt', 'invented notes\n');
    put(db, second, 'copy-report.csv', 'a,b\n1,2\n');
    if (fake) web.write('copy-big.bin', Buffer.alloc(big, 7));
    else {
      fs.writeFileSync(path.join(env.sshd.home, 'copy-big.bin'), '');
      fs.truncateSync(path.join(env.sshd.home, 'copy-big.bin'), big);
      env.sshd.own(env.sshd.home);
      second.own(second.home);
    }

    const tabs = await w.run(`const [one, two] = arguments;
      return (async () => {
        const save = (name, s) => window.dermaga.saveServer({ name, host: '127.0.0.1', port: s.port, username: s.user, auth: 'password' }, { password: s.password });
        const ids = [await save('web-01', one), await save('db-01', two)];
        await Sidebar.reload();
        return ids;
      })();`, { port: env.sshd.port, user: env.sshd.user, password: env.sshd.password }, { port: second.port, user: second.user, password: second.password });

    const open = async (id) => {
      const before = await w.run("return document.querySelectorAll('.tab.connected').length;");
      await w.run('Tabs.open(arguments[0]);', id);
      await w.until(`return !!document.querySelector('dialog[open]') || document.querySelectorAll('.tab.connected').length > ${before}`, 'a connection or a question');
      if (await w.run("return !!document.querySelector('dialog[open]')")) {
        await p.dialog('Trust this server?');
        await p.primary();
      }
      await w.until(`return document.querySelectorAll('.tab.connected').length > ${before}`, 'connected');
      return w.run('return Tabs.current().id;');
    };
    const webTab = await open(tabs[0]);
    const dbTab = await open(tabs[1]);
    const activate = (id) => w.run('Tabs.activate(arguments[0]);', id);
    await activate(webTab);
    await w.run(`return (async () => { await App.save({ localOpen: true, panelOpen: true, termHeight: 160 }); App.relayout(); Local.show(Tabs.current()); })();`);

    const row = (list, name) => `[...document.querySelectorAll('${list} .file')].find((r) => r.title === ${q(name)})`;
    /* Only the rows in sight exist, so a list is looked through page by page. */
    const shows = (list, name) => w.until(`const l = document.querySelector(${q(list)});
      if (${row(list, name)}) return true;
      l.scrollTop = l.scrollTop + l.clientHeight >= l.scrollHeight - 1 ? 0 : l.scrollTop + l.clientHeight;
      return false;`, `${name} in ${list}`);
    const mouse = (list, name, type, init = {}) => w.run(`const r = ${row(list, name)}; const b = r.getBoundingClientRect();
      r.dispatchEvent(new MouseEvent(arguments[0], { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: b.x + 30, clientY: b.y + 8, ...arguments[1] }));`, type, init);
    const select = async (list, name) => {
      await shows(list, name);
      await mouse(list, name, 'mousedown', { buttons: 1 });
      await mouse(list, name, 'mouseup');
    };
    const refresh = (scope) => p.click(`${scope} [data-${scope === '#panel' ? 'act' : 'local'}=refresh]`);
    const has = (side, name, text) => waitFor(() => side.read(name)?.toString() === text, `${name} copied`);
    const menuButton = (text) => `[...document.querySelectorAll('.menu button')].find((b) => b.querySelector('.menu-label').textContent.startsWith(${q(text)}))`;
    const noToasts = () => w.run("document.querySelectorAll('#toasts .dismiss').forEach((b) => b.click());");
    const toastSays = (text) => w.until(`return [...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes(${q(text)}))`, `the message "${text}"`);
    /* The picture of a window without a screen lags a little behind the page. */
    const picture = async (name) => {
      await sleep(600);
      await shot(w, name);
    };
    const pickLeft = async (name) => {
      await p.click('#local-place');
      await w.until(`return !!(${menuButton(name)})`, `${name} in the picker`);
      await w.run(`${menuButton(name)}.click();`);
    };

    await part({ w, shot }, 'another server on the left', async () => {
      await shows('#filelist', 'copy-app.conf');
      await pickLeft('db-01');
      await shows('#locallist', 'copy-report.csv');
      assert.strictEqual(await w.run("return document.querySelector('#localpanel .head-name').textContent"), 'db-01');
      assert.strictEqual(await w.run("return document.querySelector('[data-local=delete]').disabled && document.querySelector('[data-local=mkdir]').disabled"), true);
      await p.click('#local-place');
      await picture('40-picker');
      await w.press(['Escape']);

      await select('#filelist', 'copy-app.conf');
      await w.until("return !document.querySelector('[data-act=download]').disabled", 'the arrow to the left');
      assert.strictEqual(await w.run("return document.querySelector('[data-act=download]').textContent"), 'Copy to db-01');
      await select('#locallist', 'copy-report.csv');
      assert.strictEqual(await w.run("return document.querySelector('[data-local=upload]').textContent"), 'Copy to web-01');
      assert.strictEqual(await w.run("return document.querySelector('[data-local=upload]').disabled"), false);
      await picture('41-arrows');
      await p.click('[data-act=download]');
      await has(db, 'copy-app.conf', 'listen 8080\n');
      await toastSays('copy-app.conf copied to db-01');
      await shows('#locallist', 'copy-app.conf');
      await noToasts();
      await select('#locallist', 'copy-report.csv');
      await p.click('[data-local=upload]');
      await has(web, 'copy-report.csv', 'a,b\n1,2\n');
      await shows('#filelist', 'copy-report.csv');
      await noToasts();

      /* Dragged from the server panel onto the other server. */
      await w.run(`const data = new DataTransfer();
        const from = ${row('#filelist', 'copy-report.csv')};
        const fire = (node, type) => { const b = node.getBoundingClientRect(); node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: b.x + 30, clientY: b.bottom - 8 })); };
        const notes = ${row('#filelist', 'copy-notes.txt')};
        fire(notes, 'dragstart'); fire(document.querySelector('#localpanel'), 'dragover');
        window.__hint = document.querySelector('#file-drag-label')?.textContent;
        fire(document.querySelector('#localpanel'), 'drop'); fire(notes, 'dragend');`);
      assert.match(await w.run('return window.__hint;'), /^Copy 1 item to /);
      await has(db, 'copy-notes.txt', 'invented notes\n');
      await noToasts();
    });

    await part({ w, shot }, 'Copy to server', async () => {
      await pickLeft('This PC');
      await w.until("return document.querySelector('[data-local=upload]').textContent === 'Upload'", 'This PC again');
      put(web, env.sshd, 'copy-menu.txt', 'by the menu\n');
      if (!fake) env.sshd.own(env.sshd.home);
      await refresh('#panel');
      await select('#filelist', 'copy-menu.txt');
      await mouse('#filelist', 'copy-menu.txt', 'contextmenu');
      await w.until(`return !!(${menuButton('Copy to server')})`, 'the menu');
      await w.run(`${menuButton('Copy to server')}.click();`);
      await w.until("return !!document.querySelector('.menu.submenu button')", 'the servers');
      await picture('42-copy-to-server');
      await w.run("document.querySelector('.menu.submenu button').click();");
      await has(db, 'copy-menu.txt', 'by the menu\n');
      await noToasts();
    });

    await part({ w, shot }, 'Ctrl+C and Ctrl+V', async () => {
      put(web, env.sshd, 'copy-keys.txt', 'by the keys\n');
      if (!fake) env.sshd.own(env.sshd.home);
      await refresh('#panel');
      await select('#filelist', 'copy-keys.txt');
      await w.press(['Control', 'c']);
      await toastSays('1 item copied from web-01. Open a folder on another server and press Ctrl+V.');
      /* The same folder: another name is asked for. */
      await w.press(['Control', 'v']);
      await p.dialog('Duplicate copy-keys.txt');
      await w.press(['Escape']);
      await p.closed();
      await activate(dbTab);
      await shows('#filelist', 'copy-report.csv');
      await w.run("document.querySelector('#filelist').focus();");
      await w.press(['Control', 'v']);
      await has(db, 'copy-keys.txt', 'by the keys\n');
      await activate(webTab);
      await noToasts();
    });

    await part({ w, shot }, 'a running copy', async () => {
      await pickLeft('db-01');
      await shows('#locallist', 'copy-report.csv');
      if (fake) web.slow(300);
      try {
        await select('#filelist', 'copy-big.bin');
        await p.click('[data-act=download]');
        await p.click('#strip-transfers');
        await p.click('#transfer-clear');
        const active = "[...document.querySelectorAll('.transfer.active')].find((r) => r.textContent.includes('copy-big.bin') && /\\/s/.test(r.textContent))";
        await w.until(`return !!${active}`, 'the copy runs', 60000);
        assert.strictEqual(await w.run(`return ${active}.querySelector('.server').textContent`), 'web-01 → db-01');
        await w.run(`${active}.scrollIntoView({ block: 'nearest' });`);
        await picture('43-copying');
        /* Closing the tab it is read from asks first. */
        await w.run('Tabs.close(arguments[0]);', webTab);
        await p.present('dialog[open]', 'the question about closing');
        assert.match(await w.run("return document.querySelector('dialog[open]').textContent"), /still being copied from this server|transfers are still running/);
        await p.button('dialog[open] button', 'Cancel');
        await p.closed();
        await w.until("return [...document.querySelectorAll('.transfer.done')].some((r) => r.textContent.includes('copy-big.bin'))", 'the big file is copied', 180000);
        await waitFor(() => (fake ? db.read('copy-big.bin')?.length : fs.statSync(path.join(second.home, 'copy-big.bin')).size) === big, 'its size');
        await p.click('#activity-close');
        await noToasts();
      } finally {
        web.slow(0);
      }
    });

    await part({ w, shot }, 'the other tab closes', async () => {
      await shows('#locallist', 'copy-report.csv');
      await w.run('Tabs.close(arguments[0]);', dbTab);
      await p.present('dialog[open]', 'the question about closing');
      await p.button('dialog[open] button', 'Close tab');
      await toastSays('db-01 is no longer connected. This PC is shown again.');
      assert.strictEqual(await w.run("return document.querySelector('#localpanel .head-name').textContent"), 'This PC');
      await picture('44-source-closed');
      await noToasts();
    });

    await w.run(`App.settings.localOpen = false; App.relayout(); return window.dermaga.setSettings({ localOpen: false });`);
  } finally {
    await second.destroy();
  }
};
