// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Uses the built app on Linux against a private sshd and takes pictures. Root, under xvfb:
 *   xvfb-run -a -s "-screen 0 1280x800x24" node scripts/drive-linux.js <app> <out folder>
 * Needs tauri-driver, WebKitWebDriver and xdotool (for the system file dialogs).
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { startSshd } = require('../../test/sshd');
const { start, sleep, ROWS } = require('./webdriver');

const [app, out] = process.argv.slice(2).map((p) => path.resolve(p));
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const xdo = (...args) => execFileSync('xdotool', args).toString();

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const sshd = await startSshd();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-home-'));
  const many = path.join(sshd.home, 'many');
  fs.mkdirSync(many);
  for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(many, `report-${String(i).padStart(5, '0')}.log`), '');
  fs.mkdirSync(path.join(sshd.home, 'projects'));
  fs.writeFileSync(path.join(sshd.home, 'archive.bin'), crypto.randomBytes(8 * 1024 * 1024));
  fs.writeFileSync(path.join(sshd.home, '<img src=x onerror=alert(1)>.txt'), 'text, not markup');
  sshd.own(sshd.home);
  const upload = path.join(home, 'from-here.bin');
  fs.writeFileSync(upload, crypto.randomBytes(3 * 1024 * 1024));
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash' };
  for (const k of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) delete env[k];
  const w = await start(app, env);
  const fill = (name, value) => w.run('document.querySelector(`#connect [name=${arguments[0]}]`).value = arguments[1];', name, value);
  const clickRow = (name, twice) => w.run(`const row = [...document.querySelectorAll('.file')].find((r) => r.title === arguments[0]);
    row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: arguments[1] }));`, name, twice ? 2 : 1);
  const hasRow = (name) => w.until(`return [...document.querySelectorAll('.file')].some((r) => r.title === ${JSON.stringify(name)})`, `row ${name}`);
  /* A GTK file dialog is a window of its own: the path is typed into it. */
  const inDialog = async (title, file) => {
    let id = '';
    for (let i = 0; i < 100 && !id; i++) {
      await sleep(100);
      try { id = xdo('search', '--onlyvisible', '--name', `^${title}$`).trim().split('\n')[0]; } catch { /* not yet */ }
    }
    assert(id, `no ${title} dialog`);
    await sleep(500);
    xdo('windowfocus', id);
    /* A save dialog has the name selected; an open dialog needs its location box. */
    xdo('key', title === 'Upload' ? 'ctrl+l' : 'ctrl+a');
    xdo('type', '--delay', '10', file);
    await sleep(500);
    xdo('key', 'Return');
  };
  try {
    await w.until("return document.querySelectorAll('[data-shell]').length", 'shell buttons');
    await w.screenshot(path.join(out, '1-connect.png'));
    await fill('host', '127.0.0.1');
    await fill('port', String(sshd.port));
    await fill('user', sshd.user);
    await fill('secret', sshd.password);
    await w.click('#connect button[type=submit]');
    await w.until("return document.querySelector('dialog[open] .mono')?.textContent.includes('SHA256:')", 'host key dialog');
    await w.screenshot(path.join(out, '2-hostkey.png'));
    await w.click('dialog[open] button.primary');
    await hasRow('archive.bin');
    assert.strictEqual(await w.run("return document.querySelectorAll('img').length"), 0, 'a file name became markup');
    await w.run("document.querySelector('.term-pane.shown textarea').focus()");
    await w.type('ls -la; echo done-$((6*7))\n');
    await w.until(`${ROWS}.includes('done-42')`, 'ls');
    await w.screenshot(path.join(out, '3-ssh-files.png'));

    /* Download and upload through the system dialogs. */
    await clickRow('archive.bin', false);
    await w.click('#fs-download');
    const got = path.join(home, 'downloaded.bin');
    await inDialog('Download', got);
    await w.until("return document.querySelector('.job.done')", 'download');
    assert.strictEqual(hash(got), hash(path.join(sshd.home, 'archive.bin')));
    await w.click('#fs-upload');
    await inDialog('Upload', upload);
    await hasRow('from-here.bin');
    assert.strictEqual(hash(upload), hash(path.join(sshd.home, 'from-here.bin')));
    assert.deepStrictEqual(fs.readdirSync(sshd.home).filter((n) => n.includes('.part')), []);
    await w.screenshot(path.join(out, '4-transfers.png'));

    const started = Date.now();
    await clickRow('many', true);
    await w.until("return document.querySelector('#fs-count').textContent.startsWith('20000 items')", '20000 files');
    console.log(`20,000 files listed and shown in ${Date.now() - started} ms`);
    const rows = await w.run("return document.querySelectorAll('.file').length");
    assert(rows < 100, `${rows} rows in the page`);
    await w.run("const l = document.querySelector('#fs-list'); l.focus(); l.scrollTop = l.scrollHeight;");
    await hasRow('report-19999.log');
    await w.screenshot(path.join(out, '5-many.png'));

    await w.click('[data-shell]');
    await w.until("return document.querySelectorAll('.tab').length === 2", 'local tab');
    await sleep(800);
    await w.run("document.querySelector('.term-pane.shown textarea').focus()");
    await w.type('cd /usr/share && ls | head -20; stty size; echo local-$((6*7))\n');
    await w.until(`${ROWS}.includes('local-42')`, 'local shell');
    await w.screenshot(path.join(out, '6-local.png'));

    await w.click('#btn-report');
    const report = await w.until("return document.querySelector('#report-text')?.textContent", 'report', 20000);
    await w.screenshot(path.join(out, '7-report.png'));
    fs.writeFileSync(path.join(out, 'report-linux.txt'), report);
    console.log(report);
    assert(!report.includes(sshd.user) && !report.includes('127.0.0.1') && !report.includes(home), 'the report names something');

    /* Nothing that was typed as a password is on disk. grep answers 1 when it finds nothing. */
    assert.strictEqual(spawnSync('grep', ['-rqF', sshd.password, home]).status, 1, 'the password was stored');
    console.log('All checks passed.');
  } catch (e) {
    await w.screenshot(path.join(out, 'failed.png')).catch(() => {});
    throw e;
  } finally {
    await w.stop().catch(() => {});
    await sshd.destroy();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
