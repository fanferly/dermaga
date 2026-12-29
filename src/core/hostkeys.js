// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const crypto = require('crypto');
const { readJson, writeJson, isObject } = require('./store');

const fingerprint = (key) => 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/* The key blob starts with a length-prefixed type name. */
function keyType(key) {
  if (key.length < 4) return 'unknown';
  const len = key.readUInt32BE(0);
  return len > 0 && len < 64 && len + 4 <= key.length ? key.toString('ascii', 4, 4 + len) : 'unknown';
}

function createHostKeys(file, notify) {
  const data = readJson(file, {}, (v) => isObject(v) && Object.values(v).every((e) => isObject(e) && typeof e.fingerprint === 'string'), notify);
  const id = (host, port) => `${host.toLowerCase()}:${port}`;
  return {
    get: (host, port) => (Object.hasOwn(data, id(host, port)) ? { ...data[id(host, port)] } : null),
    set(host, port, type, fp) {
      data[id(host, port)] = { type, fingerprint: fp, addedAt: new Date().toISOString() };
      writeJson(file, data);
    },
    remove(host, port) {
      delete data[id(host, port)];
      writeJson(file, data);
    },
    list: () => Object.entries(data).map(([server, e]) => ({ server, type: String(e.type || ''), fingerprint: e.fingerprint }))
      .sort((a, b) => a.server.localeCompare(b.server)),
    /* One entry of the list, and only while it still holds that fingerprint. */
    removeEntry(server, print) {
      if (!Object.hasOwn(data, server) || data[server].fingerprint !== print) return false;
      delete data[server];
      writeJson(file, data);
      return true;
    },
  };
}

module.exports = { createHostKeys, fingerprint, keyType };
