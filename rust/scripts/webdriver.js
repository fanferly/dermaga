// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The few WebDriver calls the Linux scripts need, through tauri-driver. */
const { LAYOUT } = require('./parts');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function start(application, env = process.env, port = 4444) {
  const driver = spawn(process.env.TAURI_DRIVER || 'tauri-driver', ['--port', String(port), '--native-port', String(port + 1)], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    const json = await res.json();
    if (!res.ok) throw new Error(`${path}: ${json.value?.message || res.status}`);
    return json.value;
  };
  let session;
  for (let i = 0; ; i++) {
    try {
      session = (await call('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application } } } })).sessionId;
      break;
    } catch (e) {
      if (i > 50) { driver.kill(); throw e; }
      await sleep(200);
    }
  }
  const at = `/session/${session}`;
  const run = (script, ...args) => call('POST', `${at}/execute/sync`, { script, args });
  const until = async (script, what, timeout = 30000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await run(script);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out: ${what}\n${await run(LAYOUT).catch((e) => e.message)}`);
      await sleep(50);
    }
  };
  /* Keys go to the element that has the focus, as from a keyboard. */
  const type = (text) => call('POST', `${at}/actions`, {
    actions: [{ type: 'key', id: 'kb', actions: [...text.replace(/\n/g, '\uE007')].flatMap((value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }],
  });
  /* A key with the ones held down before it: ['Alt', '1']. */
  const NAMED = { Alt: '\uE00A', Control: '\uE009', Shift: '\uE008', Tab: '\uE004', Escape: '\uE00C' };
  const press = (keys) => {
    const values = keys.map((k) => NAMED[k] || k);
    return call('POST', `${at}/actions`, {
      actions: [{ type: 'key', id: 'kb', actions: [...values.map((value) => ({ type: 'keyDown', value })), ...values.reverse().map((value) => ({ type: 'keyUp', value }))] }],
    });
  };
  /* From one point of the window to another with the button held. */
  const drag = (from, to) => call('POST', `${at}/actions`, {
    actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', duration: 0, x: from.x, y: from.y },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: 100, x: from.x + 10, y: from.y + 10 },
      { type: 'pointerMove', duration: 300, x: to.x, y: to.y },
      { type: 'pointerUp', button: 0 },
    ] }],
  });
  const resize = (width, height) => call('POST', `${at}/window/rect`, { width, height });
  const screenshot = async (file) => require('fs').writeFileSync(file, Buffer.from(await call('GET', `${at}/screenshot`), 'base64'));
  const stop = async () => {
    try { await call('DELETE', at); } finally {
      /* The next start uses the same port, so this one waits until the driver has gone. */
      const gone = new Promise((r) => driver.once('exit', r));
      driver.kill();
      await gone;
      await sleep(500);
    }
  };
  return { run, until, type, press, drag, resize, screenshot, stop };
}

/* Text of the terminal that is on screen. */
const ROWS = "return [...document.querySelectorAll('.term-pane.shown .xterm-rows > div')].map((d) => d.textContent).join('\\n')";

module.exports = { start, sleep, ROWS };
