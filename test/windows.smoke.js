// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Smoke test of the packaged app on Windows, with a temporary profile and invented data:
 * window, DPAPI, local terminals, local panel, Recycle Bin, editing a local file, a splitter, the collapsed
 * sidebar and the startup times of three starts. Run after "npm run dist".
 * The update check is switched off, so nothing is asked of the internet.
 *
 * DERMAGA_EXE          the program to test (default: dist/win-unpacked/Dermaga.exe)
 * DERMAGA_FAKE_EDITOR  an .exe that appends its arguments to "<itself>.log"; by default one
 *                      is compiled with the C# compiler that comes with Windows.
 */
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { _electron } = require('playwright-core');

const root = path.join(__dirname, '..');
const executablePath = process.env.DERMAGA_EXE || path.join(root, 'dist', 'win-unpacked', 'Dermaga.exe');
const { version } = require('../package.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

function fakeEditor(dir) {
  if (process.env.DERMAGA_FAKE_EDITOR) {
    const copy = path.join(dir, 'fake-editor.exe');
    fs.copyFileSync(process.env.DERMAGA_FAKE_EDITOR, copy);
    return copy;
  }
  const source = path.join(dir, 'fake-editor.cs');
  const exe = path.join(dir, 'fake-editor.exe');
  fs.writeFileSync(source, [
    'class Editor {',
    '  static void Main(string[] args) {',
    '    var log = System.Reflection.Assembly.GetExecutingAssembly().Location + ".log";',
    '    System.IO.File.AppendAllText(log, args.Length + "|" + string.Join("|", args) + "\\n");',
    '  }',
    '}',
  ].join('\n'));
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:winexe', `/out:${exe}`, source], { stdio: 'inherit' });
  return exe;
}

(async () => {
  /* The long form, so that paths compare as the app shows them. */
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-smoke-')));
  const profile = path.join(work, 'profile');
  const folder = path.join(work, 'files');
  fs.mkdirSync(profile);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ updateCheck: false }));
  const password = 'smoke-test-Password-1';
  const errors = [];
  let app;
  let page;
  let failed = false;

  /* What the app measured itself, and the whole wait as this script saw it. */
  const printStartup = async (label, waited) => {
    let info;
    await until(async () => (info = await page.evaluate(() => window.dermaga.startupInfo())).rows.some(([name]) => name === 'Server list usable'), 'the startup times');
    console.log(`     ${label}: ${waited} ms until the list was there, as seen from outside`);
    console.log(info.text.split('\n').map((l) => `       ${l}`).join('\n'));
  };
  let waited = 0;

  const launch = async () => {
    const started = Date.now();
    app = await _electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], timeout: 60000 });
    page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
    await page.waitForSelector('#tree > *', { state: 'attached' });
    waited = Date.now() - started;
  };
  const step = async (name, fn) => {
    const start = Date.now();
    await fn();
    console.log(`ok   ${name} (${Date.now() - start} ms)`);
  };
  const row = (name) => page.locator(`#locallist .file[title="${name}"]`);
  /* Only the rows in view are in the page, so scroll down until the row turns up. */
  const find = async (name) => {
    await page.locator('#locallist').evaluate((n) => { n.scrollTop = 0; });
    await until(async () => {
      if (await row(name).count()) return true;
      await page.locator('#locallist').evaluate((n) => { n.scrollTop = n.scrollTop + n.clientHeight + 1 >= n.scrollHeight ? 0 : n.scrollTop + n.clientHeight; });
      return false;
    }, `"${name}" in the list`);
  };
  const go = async (dir) => {
    await page.click('#local-path ~ .edit-path');
    await page.fill('#local-path', dir);
    await page.press('#local-path', 'Enter');
    await until(async () => (await page.inputValue('#local-path')).toLowerCase() === dir.toLowerCase(), dir);
  };

  try {
    await step('the packaged app starts and shows its window', async () => {
      await launch();
      const info = await page.evaluate(() => window.dermaga.info());
      assert.strictEqual(info.version, version);
      await printStartup('first start', waited);
      assert.strictEqual(await page.evaluate(() => window.dermaga.secretsAvailable()), true, 'DPAPI is not available');
    });

    await step('a saved password is not stored as plain text and survives a restart', async () => {
      const id = await page.evaluate((secret) => window.dermaga.saveServer({ name: 'Example server', host: '127.0.0.1', username: 'demo' }, { password: secret }), password);
      await app.close();
      const stored = fs.readFileSync(path.join(profile, 'secrets.json'), 'utf8');
      assert.ok(JSON.parse(stored)[id].password, 'no password was saved');
      const forms = [Buffer.from(password), Buffer.from(password, 'utf16le'), Buffer.from(Buffer.from(password).toString('base64'))];
      for (const name of fs.readdirSync(profile)) {
        const file = path.join(profile, name);
        if (!fs.statSync(file).isFile()) continue;
        const data = fs.readFileSync(file);
        for (const form of forms) assert.ok(!data.includes(form), `plain password in ${name}`);
      }
      await launch();
      const [saved] = await page.evaluate(async () => (await window.dermaga.listServers()).servers);
      assert.deepStrictEqual([saved.id, saved.hasPassword], [id, true]);
      const decrypted = await app.evaluate(({ safeStorage }, data) => safeStorage.decryptString(Buffer.from(data, 'base64')), JSON.parse(stored)[id].password);
      assert.strictEqual(decrypted, password);
    });

    await step('This PC lists C:\\ and a temporary folder', async () => {
      await page.click('[data-act=local]');
      await page.locator('#localpanel').waitFor();
      await until(async () => (await page.inputValue('#local-path')) !== '', 'the first folder');
      await go('C:\\');
      await find('Users');
      await find('Windows');
      fs.writeFileSync(path.join(folder, 'delete me.txt'), 'x');
      fs.writeFileSync(path.join(folder, 'notes.txt'), 'example\r\n');
      await go(folder);
      await row('delete me.txt').waitFor();
      await row('notes.txt').waitFor();
    });

    await step('Delete moves a temporary file to the Recycle Bin', async () => {
      await row('delete me.txt').click();
      await page.keyboard.press('Delete');
      await page.locator('dialog[open]').getByRole('button', { name: 'Move to Recycle Bin', exact: true }).click();
      await until(() => !fs.existsSync(path.join(folder, 'delete me.txt')), 'the file to go');
      await until(async () => (await row('delete me.txt').count()) === 0, 'the list to refresh');
    });

    await step('Edit opens the file itself; a .bat file is not run', async () => {
      const editors = await page.evaluate(() => window.dermaga.editors());
      assert.ok(editors.available.includes('notepad'), 'Notepad was not found');
      const editor = fakeEditor(work);
      const log = `${editor}.log`;
      const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').replace(/\uFEFF/g, '').trim().split(/\r?\n/) : []);
      const marker = path.join(work, 'was-run');
      fs.writeFileSync(path.join(folder, 'start.bat'), `@echo off\r\necho x> "${marker}"\r\n`);
      await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, editor);
      await page.click('[data-local=refresh]');
      let count = 0;
      for (const name of ['notes.txt', 'start.bat']) {
        await row(name).click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Edit with ▸' }).click();
        await page.getByRole('menuitem', { name: 'Choose program…' }).click();
        count++;
        await until(() => calls().length === count, `the editor to start for ${name}`);
        assert.strictEqual(calls()[count - 1].toLowerCase(), `1|${path.join(folder, name)}`.toLowerCase());
      }
      await sleep(2000);
      assert.ok(!fs.existsSync(marker), 'the .bat file was run');
    });

    await step('a splitter drags from beside its line; the sidebar collapses and returns', async () => {
      const width = () => page.locator('#sidebar').evaluate((n) => Math.round(n.getBoundingClientRect().width));
      const bar = await page.locator('.splitter[data-side=left]').boundingBox();
      /* Beside the terminal: further down the bar above the panels crosses this one. */
      const y = bar.y + 120;
      await page.mouse.move(bar.x + 7, y);
      await page.mouse.down();
      await page.mouse.move(bar.x + 67, y, { steps: 6 });
      await page.mouse.up();
      await until(async () => (await width()) > 280, 'the wider sidebar');
      const wide = await width();
      await page.keyboard.press('Control+Shift+B');
      await until(async () => (await width()) === 40, 'the rail');
      await page.locator('#btn-expand').click();
      await until(async () => (await width()) === wide, 'the sidebar again');
    });

    await step('second and third start', async () => {
      for (const label of ['second start', 'third start']) {
        await app.close();
        await launch();
        await printStartup(label, waited);
      }
    });

    const terminalText = () => page.evaluate(() => document.querySelector('.term-pane.active .xterm-rows')?.textContent.replace(/\u00a0/g, ' ') || '');
    const see = (text) => until(async () => (await terminalText()).includes(text), `"${text}" in the terminal`);
    const type = async (command) => {
      await page.locator('.term-pane.active .xterm-screen').click();
      await page.keyboard.type(command);
      await page.keyboard.press('Enter');
    };
    const pings = () => execFileSync('tasklist', ['/FI', 'IMAGENAME eq PING.EXE', '/NH', '/FO', 'CSV']).toString().split(/\r?\n/).filter((l) => /^"PING\.EXE"/i.test(l)).length;
    const setSize = (w, h) => app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height), [w, h]);
    const columns = () => page.evaluate(() => Tabs.current().term.cols);
    const openShell = async (name) => {
      await page.click('#btn-new');
      await page.getByRole('menuitem', { name: new RegExp(`^${name}(\\s*Ctrl\\+Shift\\+T)?$`) }).click();
      await page.waitForSelector('.tab.active.connected', { timeout: 60000 });
    };
    const closeRunning = async () => {
      await page.locator('.tab.active button').click();
      await page.locator('dialog[open]').getByRole('button', { name: 'Close tab', exact: true }).click();
      await until(async () => (await page.locator('.tab').count()) === 0, 'the tab to close');
    };
    /* The typed line is shown too, so each answer differs from what was typed. */
    const shells = [
      { name: 'Windows PowerShell', say: '"sum-$(6*7)"', answer: 'sum-42', width: '"cols-$($Host.UI.RawUI.WindowSize.Width)-end"', child: 'Start-Process ping -ArgumentList "-n","600","127.0.0.1" -NoNewWindow -RedirectStandardOutput "$env:TEMP\\dermaga-ping.txt"' },
      { name: 'Command Prompt', say: 'echo sum-^42', answer: 'sum-42', width: null, child: 'start /b ping -n 600 127.0.0.1 >nul' },
    ];
    for (const shell of shells) {
      await step(`local terminal: ${shell.name} runs a command, resizes, reports its exit code and ends its children`, async () => {
        await setSize(1280, 800);
        await openShell(shell.name);
        await type(shell.say);
        await see(shell.answer);
        const wide = await columns();
        await setSize(940, 700);
        await until(async () => (await columns()) < wide, 'fewer columns');
        const narrow = await columns();
        await sleep(500);
        if (shell.width) {
          await type(shell.width);
          await see(`cols-${narrow}-end`);
        } else {
          await type('mode con');
          await until(async () => new RegExp(`Columns:\\s*${narrow}(?!\\d)`).test(await terminalText()), `${narrow} columns in "mode con"`);
        }
        await type('exit 7');
        await page.waitForSelector('.term-pane.active .term-status >> text=Process ended (exit 7)');
        await page.locator('.term-pane.active').getByRole('button', { name: 'Restart' }).click();
        await page.waitForSelector('.tab.active.connected', { timeout: 60000 });
        await type(shell.say);
        await see(shell.answer);
        const before = pings();
        await type(shell.child);
        await until(() => pings() === before + 1, 'the child program');
        await closeRunning();
        await until(() => pings() === before, 'the child program to end');
      });
    }

    const distros = (await page.evaluate(() => window.dermaga.localShells())).shells.filter((s) => s.kind === 'wsl');
    if (!distros.length) console.log('skip local terminal in WSL: this computer has no distribution');
    else {
      await step(`local terminal: ${distros[0].name}`, async () => {
        await openShell(distros[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        await type('echo sum-$((6*7))');
        await see('sum-42');
        await closeRunning();
      });
    }

    await step('no errors in the window', async () => assert.deepStrictEqual(errors, []));
  } catch (e) {
    failed = true;
    console.error(`FAIL ${e.stack || e.message}`);
    if (errors.length) console.error(errors.join('\n'));
    await page?.screenshot({ path: path.join(root, 'test', 'shots', 'smoke-fail.png') }).catch(() => {});
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    console.log(failed ? '\nWindows smoke test FAILED' : '\nWindows smoke test passed');
    process.exitCode = failed ? 1 : 0;
  }
})();
