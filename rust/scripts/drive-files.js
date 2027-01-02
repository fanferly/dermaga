// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The part of the drive about files, editing, the welcome page and the keys. Called by
 * drive.js with the app running, on a terminal tab of the test server.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sleep } = require('./webdriver');

const windows = process.platform === 'win32';

/* The folder of the server, whichever server it is. */
function remoteFolder(sshd) {
  if (sshd.tree) {
    const root = '/home/sam';
    const at = (name) => `${root}/${name}`;
    return {
      root,
      read: (name) => sshd.tree.get(at(name))?.data,
      write: (name, data) => sshd.tree.set(at(name), { mode: 0o100644, data: Buffer.from(data), mtime: Math.floor(Date.now() / 1000) + 5 }),
      exists: (name) => sshd.tree.has(at(name)),
      mode: (name) => sshd.tree.get(at(name)).mode & 0o7777,
      slow: (ms) => { sshd.options.slow = ms; },
    };
  }
  const at = (name) => path.join(sshd.home, name);
  return {
    root: sshd.home,
    read: (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name)) : undefined),
    write: (name, data) => { fs.writeFileSync(at(name), data); sshd.own(at(name)); },
    exists: (name) => fs.existsSync(at(name)),
    mode: (name) => fs.statSync(at(name)).mode & 0o7777,
    slow: () => {},
  };
}

async function waitFor(test, what, timeout = 30000) {
  const end = Date.now() + timeout;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(100);
  }
}

const { part } = require('./parts');

module.exports = async function filesAndMore({ w, p, env, out, shot }) {
  const q = JSON.stringify;
  const remote = remoteFolder(env.sshd);
  const here = path.join(out, '..', 'drive-local');
  fs.rmSync(here, { recursive: true, force: true });
  fs.mkdirSync(here, { recursive: true });
  const size = remote.root === '/home/sam' ? 8 << 20 : 600 << 20;
  fs.writeFileSync(path.join(here, 'upload.txt'), 'from this computer\n');
  fs.writeFileSync(path.join(here, 'dropped.txt'), 'dragged in from outside\n');
  fs.writeFileSync(path.join(here, 'big.bin'), Buffer.alloc(size, 7));

  const row = (list, name) => `[...document.querySelectorAll('${list} .file')].find((r) => r.textContent.includes(${q(name)}))`;
  /*
   * Only the rows in sight exist, so a list is looked through page by page. A narrow window shows
   * one of the two panels: its button is pressed first, as a user would.
   */
  const shows = (list, name) => w.until(`const l = document.querySelector(${q(list)});
    if (!l.clientHeight) { document.querySelector(${q(list === '#filelist' ? '#tab-remote' : '#tab-local')}).click(); return false; }
    if (${row(list, name)}) return true;
    l.scrollTop = l.scrollTop + l.clientHeight >= l.scrollHeight - 1 ? 0 : l.scrollTop + l.clientHeight;
    return false;`, `${name} in ${list}`);
  const tabId = await w.run('return Tabs.current().id;');
  const call = (code, ...args) => w.run(`return (${code}).apply(null, arguments);`, ...args);
  await w.run('window.__jobs = {}; window.dermaga.onTransfers((tab, list) => { for (const j of list) window.__jobs[j.id] = j; });');
  const job = (name) => w.run('return Object.values(window.__jobs).filter((j) => j.name === arguments[0]).at(-1) || null;', name);
  const done = (name) => w.until(`return Object.values(window.__jobs).some((j) => j.name === ${q(name)} && j.state === 'done')`, `${name} transferred`, 120000).catch(async (e) => {
    /* What the queue says, for the log. */
    console.log(JSON.stringify(await w.run('return Object.values(window.__jobs);')));
    throw e;
  });

  await part({ w, shot }, 'This PC and the two panels', async () => {
    /* This PC: the second panel, on a folder of the test. */
    await p.click('#panel [data-act=local]');
    await p.click('#localpanel .edit-path');
    await w.run('document.querySelector("#local-path").focus();');
    await p.fill('#local-path', here);
    await w.run("document.querySelector('#local-path').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));");
    await shows('#locallist', 'upload.txt');
    await shows('#filelist', 'notes.txt');
    await shot(w, '20-this-pc');

    /* Drag between the panels. */
    const dragRow = (from, name, to) => w.run(`const data = new DataTransfer();
      const source = ${row('${from}', '${name}')};
      const fire = (node, type) => { const box = node.getBoundingClientRect(); node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: box.x + 20, clientY: box.bottom - 8 })); };
      fire(source, 'dragstart'); fire(document.querySelector(arguments[0]), 'dragover'); fire(document.querySelector(arguments[0]), 'drop'); fire(source, 'dragend');`.replace('${from}', from).replace('${name}', name), to);
    await dragRow('#locallist', 'upload.txt', '#panel');
    await done('upload.txt');
    await waitFor(() => remote.read('upload.txt')?.toString() === 'from this computer\n', 'the uploaded file');
    await shows('#filelist', 'upload.txt');
    remote.write('download.txt', 'from the server\n');
    await p.click('#panel [data-act=refresh]');
    await shows('#filelist', 'download.txt');
    await dragRow('#filelist', 'download.txt', '#localpanel');
    await done('download.txt');
    await waitFor(() => fs.existsSync(path.join(here, 'download.txt')), 'the downloaded file');
    assert.strictEqual(fs.readFileSync(path.join(here, 'download.txt'), 'utf8'), 'from the server\n');
    await shot(w, '21-transferred');
  });

  await part({ w, shot }, 'drop', async () => {
    /*
     * A drop with a real file of this computer. The drag out of Explorer itself cannot be made
     * here, so the file comes from a file input; from the drop on, everything is as for Explorer.
     */
    if (windows) {
      await w.run("document.body.append(Object.assign(document.createElement('input'), { type: 'file', id: 'drive-drop', hidden: true }));");
      await w.chooseFiles('#drive-drop', [path.join(here, 'dropped.txt')]);
      await w.run(`const input = document.querySelector('#drive-drop');
        const data = new DataTransfer();
        data.items.add(input.files[0]);
        const list = document.querySelector('#filelist');
        for (const type of ['dragenter', 'dragover', 'drop']) list.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
        input.remove();`);
      await done('dropped.txt');
      await waitFor(() => remote.read('dropped.txt')?.toString() === 'dragged in from outside\n', 'the dropped file');
      console.log('A drop of a file of this computer was uploaded.');
      assert.match(await call('() => window.dermaga.uploadDropped(Tabs.current().id, "/", [new File(["x"], "made-by-page")]).then(() => "uploaded", (e) => e.message)'), /Only files and folders from this computer/);
    }
  });

  await part({ w, shot }, 'pause and resume', async () => {
    try {
      /* Slow enough that the file cannot be finished before the pause is pressed. */
      remote.slow(400);
      await call('(tab, dir, here) => { window.dermaga.uploadLocal(tab, dir, here, ["big.bin"]); }', tabId, remote.root, here);
      await w.until("return Object.values(window.__jobs).some((j) => j.name === 'big.bin' && j.state === 'active')", 'the big upload starts', 30000);
      const big = (await job('big.bin')).id;
      await call('(tab, id) => window.dermaga.pauseTransfer(tab, id)', tabId, big);
      await w.until("return Object.values(window.__jobs).some((j) => j.name === 'big.bin' && j.state === 'paused')", 'paused');
      await p.click('#strip-transfers');
      await sleep(700);
      await shot(w, '22-paused');
      await call('(tab, id) => window.dermaga.resumeTransfer(tab, id)', tabId, big);
      await done('big.bin');
      remote.slow(0);
      await waitFor(() => remote.read('big.bin')?.length === size, 'the big file');
      await shot(w, '23-transfers-done');
      /* Closed again: docked, it takes most of a low file list. */
      await p.click('#activity-close');
    } finally {
      remote.slow(0);
    }
  });

  await part({ w, shot }, 'files on the server', async () => {
    /* New folder, permissions, rename, delete, on the server. */
    await call('(tab, dir) => window.dermaga.makeFolder(tab, dir, "made-folder")', tabId, remote.root);
    await call('(tab, dir) => window.dermaga.chmodFiles(tab, dir, ["upload.txt"], 384)', tabId, remote.root);
    assert.strictEqual(remote.mode('upload.txt'), 0o600);
    await call('(tab, dir) => window.dermaga.renameFile(tab, dir, "download.txt", "renamed.txt")', tabId, remote.root);
    assert(remote.exists('renamed.txt') && !remote.exists('download.txt'));
    await p.click('#panel [data-act=refresh]');
    await shows('#filelist', 'renamed.txt');
    await w.run(`const r = ${row('#filelist', 'renamed.txt')}; r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.getBoundingClientRect().x + 30, clientY: r.getBoundingClientRect().y + 5 }));`);
    await shot(w, '24-file-menu');
    await p.button('#menu button', 'Delete');
    await p.present('dialog[open]', 'the question about deleting');
    await shot(w, '25-delete');
    await p.button('dialog[open] button', 'Delete');
    await waitFor(() => !remote.exists('renamed.txt'), 'the file is deleted');
    await p.closed();
  });

  await part({ w, shot }, 'editing', async () => {
    /* Edit in an external editor: a save goes back; a change on the server is asked about. */
    remote.write('edit-me.txt', 'first\n');
    await p.click('#panel [data-act=refresh]');
    await shows('#filelist', 'edit-me.txt');
    await call('(tab, dir) => window.dermaga.editFile(tab, dir, "edit-me.txt", "default")', tabId, remote.root);
    const folder = path.join(env.data, 'edit');
    const copy = () => fs.readdirSync(folder).map((id) => path.join(folder, id, 'file', 'edit-me.txt')).find((f) => fs.existsSync(f));
    await sleep(1000);
    fs.writeFileSync(copy(), 'saved by the editor\n');
    await waitFor(() => remote.read('edit-me.txt').toString() === 'saved by the editor\n', 'the saved file is uploaded');
    await shot(w, '26-edited');
    remote.write('edit-me.txt', 'changed on the server meanwhile\n');
    await sleep(1200);
    fs.writeFileSync(copy(), 'saved again\n');
    await p.present('dialog[open]', 'the conflict question');
    await sleep(300);
    await shot(w, '27-edit-conflict');
    await p.button('dialog[open] button', 'Keep');
    await p.closed();
    assert.strictEqual(remote.read('edit-me.txt').toString(), 'changed on the server meanwhile\n');
    const edits = await call('() => window.dermaga.listEdits()');
    await call('(id) => window.dermaga.stopEdit(id, true)', edits.edits[0].id).catch((e) => console.log(`stop editing: ${e.message}`));
  });

  /* The next parts find the window as it was: no This PC and no panel over it. */
  await w.run(`if (!document.querySelector('#activity').hidden) document.querySelector('#activity-close').click();
    App.settings.localOpen = false; App.relayout(); return window.dermaga.setSettings({ localOpen: false });`);
};
Object.assign(module.exports, { remoteFolder, waitFor });
