// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * bridge.js against src/preload.js: every name must be there, be of the same kind and use the
 * same channel. Run with "node --test scripts/bridge.test.js".
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* Names the Rust version adds. */
const EXTRA = ['openChangelog', 'copyFiles', 'onSystem', 'importDermaga'];
/* Not a channel: the File objects of a drop go to WebView2 itself, which alone knows their paths. */
const LOCAL = ['uploadDropped'];

const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function preload() {
  let api;
  const seen = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: {
      invoke: async (channel) => { seen.push(['call', channel]); return { ok: true }; },
      send: (channel) => seen.push(['send', channel]),
      on: (channel) => seen.push(['listen', channel]),
    },
    webUtils: { getPathForFile: () => '' },
  };
  vm.runInNewContext(read('../../src/preload.js'), { require: () => electron });
  return { api, seen };
}

function bridge() {
  const seen = [];
  const window = {
    __TAURI__: {
      core: {
        Channel: class {},
        invoke: async (command, args) => {
          if (command === 'ipc') seen.push(['call', args.channel]);
          if (command === 'ipc_send') seen.push(['send', args.channel]);
          if (command === 'subscribe') window.sink = args.sink;
        },
      },
    },
  };
  vm.runInNewContext(read('../bridge.js'), { window, addEventListener: () => {}, TextDecoder, ArrayBuffer, Uint8Array });
  return { api: window.dermaga, seen, sink: () => window.sink };
}

const LISTENED = [...read('../../src/preload.js').matchAll(/listen\('([^']+)'\)/g)].map((m) => m[1]);

/* What a function of the list does: asks, tells or listens, and on which channel. */
async function kind({ api, seen, sink }, name) {
  seen.length = 0;
  if (!name.startsWith('on')) {
    await api[name]('x');
    await settle();
    return seen[0];
  }
  if (!sink) {
    api[name](() => {});
    return seen[0];
  }
  /* The bridge listens by itself: say something on every channel and see which one arrives. */
  let sent;
  let channel = null;
  api[name](() => { channel = sent; });
  for (sent of LISTENED) sink().onmessage(sent === 'session:data' ? new Uint8Array([1, 97, 98]).buffer : { c: sent, a: [] });
  return ['listen', channel];
}

test('the bridge has every name of the preload script', () => {
  const have = Object.keys(bridge().api);
  const wanted = Object.keys(preload().api);
  assert.deepStrictEqual(wanted.filter((n) => !have.includes(n)), [], 'missing from bridge.js');
  assert.deepStrictEqual(have.filter((n) => !wanted.includes(n)), EXTRA, 'not in preload.js');
});

test('each name asks, tells or listens on the same channel', async () => {
  for (const name of Object.keys(preload().api).filter((n) => !LOCAL.includes(n))) {
    const [a, b] = [preload(), bridge()];
    assert.deepStrictEqual([...await kind(b, name)], [...await kind(a, name)], name);
  }
});

test('terminal output is split into tab id and bytes', () => {
  const { api, sink } = bridge();
  let got = null;
  api.onData((id, data) => { got = [id, [...data]]; });
  sink().onmessage(new Uint8Array([2, 97, 98, 1, 2, 3]).buffer);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(got)), ['ab', [1, 2, 3]]);
});
