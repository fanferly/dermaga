// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The welcome page, About, the keys for the tabs and, on Windows, the processor use at rest. */
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const { sleep } = require('./webdriver');
const { part } = require('./parts');

/* The processor time of a program and everything it started, as a share of one core. */
function cpu(pid, seconds) {
  const script = `$ErrorActionPreference='SilentlyContinue'
function tree($id) { $id; Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" | ForEach-Object { tree $_.ProcessId } }
$ids = @(tree ${pid})
$a = @{}; foreach ($i in $ids) { $p = Get-Process -Id $i; if ($p) { $a[$i] = $p.TotalProcessorTime.TotalMilliseconds } }
Start-Sleep -Seconds ${seconds}
$sum = 0; $parts = @(); foreach ($i in $a.Keys) { $p = Get-Process -Id $i; if ($p) { $d = $p.TotalProcessorTime.TotalMilliseconds - $a[$i]; $sum += $d; $parts += "$($p.ProcessName):$([int]$d)" } }
"{0:N1}% of one core ({1})" -f ($sum / ${seconds * 10}), ($parts -join ' ')`;
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
}

/*
 * Waits for the splash window while the program starts and takes a picture of the screen. Says
 * what happened; a quick start shows none.
 */
function watchSplash(file) {
  const script = `Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type 'using System; using System.Runtime.InteropServices; public class W { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); }'
'ready'
$clock = [Diagnostics.Stopwatch]::StartNew()
$seen = $null
while ($clock.Elapsed.TotalSeconds -lt 20) {
  $found = [W]::FindWindow('DermagaSplash', [NullString]::Value) -ne [IntPtr]::Zero
  if ($found -and $null -eq $seen) {
    Start-Sleep -Milliseconds 60
    $area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $picture = New-Object System.Drawing.Bitmap $area.Width, $area.Height
    [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
    $picture.Save('${file}')
    $seen = $clock.ElapsedMilliseconds
  }
  if (-not $found -and $null -ne $seen) { "splash window seen and gone after $($clock.ElapsedMilliseconds - $seen) ms"; exit }
  Start-Sleep -Milliseconds 10
}
if ($null -eq $seen) { 'no splash window appeared' } else { 'the splash window stayed' }`;
  const child = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  const ready = new Promise((resolve) => child.stdout.on('data', (d) => { said += d; if (said.includes('ready')) resolve(); }));
  const end = new Promise((resolve) => child.on('close', () => resolve(said.replace('ready', '').trim())));
  return { ready, end };
}

async function pages({ w, p, shot }) {
  const count = (n) => w.until(`return document.querySelectorAll('.tab').length === ${n}`, `${n} tabs`);
  const active = () => w.run("return [...document.querySelectorAll('.tab')].findIndex((t) => t.classList.contains('active'));");
  const idle = (what) => part({ w, shot }, `CPU, ${what}`, async () => { if (w.pid) { await sleep(3000); console.log(`Idle CPU, ${what}: ${cpu(w.pid, 10)}`); } });

  await part({ w, shot }, 'welcome page', async () => {
    /* The welcome page, with what there is to connect to. */
    await w.until("return !!document.querySelector('#empty.welcome .welcome-server')", 'the welcome page with servers');
    await w.until("return [...document.querySelectorAll('#empty img')].every((i) => i.naturalWidth > 0)", 'the logos');
    await shot(w, '30-welcome');
  });

  await idle('no tab (welcome page)');

  await part({ w, shot }, 'welcome page in the smallest window', async () => {
    const panel = (open) => w.run(`if (document.querySelector('#activity').hidden === ${open}) document.querySelector('#strip-transfers').click();`);
    try {
      /* The smallest window with the panel open: the Lumiera logo is not behind it. */
      await w.resize(900, 560);
      await panel(true);
      await sleep(600);
      assert.strictEqual(await w.run("return document.querySelector('#activity').hidden"), false);
      assert.strictEqual(await w.run(`const img = document.querySelector('#empty .welcome-foot img');
        const r = img.getBoundingClientRect();
        const box = document.querySelector('#empty').getBoundingClientRect();
        const x = r.left + r.width / 2;
        return r.height > 0 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5 && r.bottom <= innerHeight
          && document.elementFromPoint(x, r.top + 2) === img && document.elementFromPoint(x, r.bottom - 2) === img;`), true, 'the Lumiera logo is covered');
      await shot(w, '30b-welcome-panel-smallest');
    } finally {
      await panel(false);
      await w.resize(1280, 800);
      await sleep(600);
    }
  });

  await part({ w, shot }, 'keys for the tabs', async () => {
    try {
      /* Three terminals and the keys for them. */
      for (let i = 1; i <= 3; i++) {
        await w.run('Tabs.openLocal();');
        await count(i);
        await sleep(1200);
      }
      const press = async (keys, at, what) => {
        await w.run('Tabs.current().term.focus();');
        await w.press(keys);
        await w.until(`return [...document.querySelectorAll('.tab')].findIndex((t) => t.classList.contains('active')) === ${at}`, what, 5000);
      };
      await press(['Alt', '1'], 0, 'Alt+1');
      await press(['Alt', '2'], 1, 'Alt+2');
      await press(['Alt', '9'], 2, 'Alt+9');
      await press(['Control', 'Tab'], 0, 'Ctrl+Tab');
      await press(['Control', 'Shift', 'Tab'], 2, 'Ctrl+Shift+Tab');
      await w.run('return window.dermaga.setSettings({ altTabs: false });');
      await w.run('App.settings.altTabs = false;');
      await w.run('Tabs.current().term.focus();');
      await w.press(['Alt', '1']);
      await sleep(500);
      assert.strictEqual(await active(), 2, 'Alt+1 switched although it is off');
    } finally {
      await w.run('App.settings.altTabs = true; return window.dermaga.setSettings({ altTabs: true });');
    }
  });

  await idle('one terminal tab in front');
  await w.run('Tabs.current().term.options.cursorBlink = false;');
  await idle('one terminal tab in front, cursor not blinking');
  await w.run('Tabs.current().term.options.cursorBlink = true;');

  await part({ w, shot }, 'About and the welcome page over the tabs', async () => {
    /* About, and the welcome page over running terminals. */
    await p.click('#btn-settings');
    await p.present('dialog[open]');
    await idle('Settings open');
    await p.button('dialog[open] button', 'About');
    await w.until("return [...document.querySelectorAll('dialog[open] img')].length === 2", 'the About page');
    await sleep(500);
    await shot(w, '31-about');
    await p.button('dialog[open] button', 'Welcome page');
    await w.until("return !!document.querySelector('#empty.over .welcome-foot') && !document.querySelector('dialog[open]')", 'the welcome page over the tabs');
    await shot(w, '32-welcome-over');
    await w.press(['Escape']);
    await w.until("return document.querySelector('#empty').hidden", 'back to the terminal');
    await count(3);
  });

}

/* Turned off, and with nothing saved at all. Leaves no tab and no server. */
async function emptyPages({ w, p, shot }) {
  await part({ w, shot }, 'welcome page off and empty', async () => {
    await w.until("return !!document.querySelector('#empty.welcome input[type=checkbox]')", 'the welcome page');
    await p.click('#empty input[type=checkbox]');
    await sleep(500);
    await w.run('Tabs.openLocal();');
    await w.until("return document.querySelectorAll('.tab').length === 1", 'a tab');
    await sleep(1000);
    await p.click('.tab button[aria-label="Close tab"]');
    await sleep(500);
    if (await w.run("return !!document.querySelector('dialog[open]')")) await p.button('dialog[open] button', 'Close tab');
    await w.until("return !document.querySelector('#empty').hidden && !document.querySelector('#empty.welcome')", 'the plain view');
    assert.strictEqual(await w.run("return document.querySelectorAll('#empty img').length"), 0);
    await shot(w, '33-welcome-off');
    await w.run('App.settings.welcome = true; return window.dermaga.setSettings({ welcome: true });');
    await w.run('return window.dermaga.listServers().then((d) => window.dermaga.removeServers(d.servers.map((s) => s.id))).then(() => Sidebar.reload());');
    await w.until("return !!document.querySelector('#empty.welcome h1') && document.querySelector('#empty h1').textContent === 'Add your first server'", 'the first-server page');
    await shot(w, '34-welcome-empty');
  });
}

module.exports = { pages, emptyPages, watchSplash, cpu };
