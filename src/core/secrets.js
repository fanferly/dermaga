// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const { readJson, writeJson, isObject } = require('./store');

/*
 * cipher: { isEncryptionAvailable, encryptString, decryptString } (Electron safeStorage in the app).
 * Without encryption nothing is stored; there is no plain text fallback.
 */
function createSecrets(file, cipher, notify) {
  const data = Object.assign(Object.create(null), readJson(file, {}, (v) => isObject(v) && Object.values(v).every(isObject), notify));
  const KINDS = ['password', 'passphrase'];
  const available = () => { try { return !!cipher.isEncryptionAvailable(); } catch { return false; } };
  const save = () => writeJson(file, data);

  return {
    available,
    has: (id) => ({
      /* Encryption is only asked about when something is stored: the first question can be slow. */
      hasPassword: !!data[id]?.password && available(),
      hasPassphrase: !!data[id]?.passphrase && available(),
    }),
    /* Main process only. Values never go back to the window. */
    get(id, kind) {
      const stored = data[id]?.[kind];
      if (!stored || !available()) return null;
      try { return cipher.decryptString(Buffer.from(stored, 'base64')); } catch { return null; }
    },
    set(id, kind, value) {
      if (!KINDS.includes(kind)) throw new Error('Unknown secret type');
      if (!value) return this.remove(id, kind);
      if (!available()) return false;
      data[id] = { ...data[id], [kind]: cipher.encryptString(value).toString('base64') };
      save();
      return true;
    },
    remove(id, kind) {
      if (!data[id]) return false;
      if (kind) delete data[id][kind];
      if (!kind || Object.keys(data[id]).length === 0) delete data[id];
      save();
      return true;
    },
    copy(from, to) {
      if (!data[from]) return;
      data[to] = { ...data[from] };
      save();
    },
  };
}

module.exports = { createSecrets };
