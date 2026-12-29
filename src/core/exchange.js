// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The connections file: folders and server settings, optionally with the saved passwords
 * encrypted under a password of the file (scrypt + AES-256-GCM). The unencrypted part is
 * authenticated by the same tag, so a changed host cannot receive a stored password.
 */
const crypto = require('crypto');
const { cleanServer, cleanColor, isObject } = require('./store');

const FORMAT = 'dermaga-connections';
const VERSION = 1;
const MIN_PASSWORD = 10;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_SECRET = 4096;
const KDF = { N: 2 ** 17, r: 8, p: 1 };
/* A file may ask for other costs, but never more than this machine should spend on it. */
const LIMITS = { N: [2 ** 14, 2 ** 20], r: [1, 16], p: [1, 4], memory: 256 * 1024 * 1024 };
const SERVER_FIELDS = ['id', 'kind', 'distro', 'name', 'folderId', 'host', 'port', 'username', 'auth', 'keyPath', 'startDir', 'startInTerminal', 'legacyAlgorithms', 'note'];
const WRONG = 'Wrong file password, or the file has been changed.';
const BROKEN = 'This is not a valid Dermaga connections file.';

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 1024) {
    throw new Error(`The file password must have at least ${MIN_PASSWORD} characters.`);
  }
}

function checkKdf({ N, r, p }) {
  const within = (v, [min, max]) => Number.isInteger(v) && v >= min && v <= max;
  if (!within(N, LIMITS.N) || (N & (N - 1)) !== 0 || !within(r, LIMITS.r) || !within(p, LIMITS.p) || 128 * N * r > LIMITS.memory) {
    throw new Error('The file uses encryption settings that are not accepted.');
  }
}

const deriveKey = (password, salt, { N, r, p }) => new Promise((resolve, reject) => {
  crypto.scrypt(password, salt, 32, { N, r, p, maxmem: 128 * N * r * 2 }, (e, key) => (e ? reject(e) : resolve(key)));
});

/* secrets: {serverId: {password?, passphrase?}}, or null for a file without passwords. */
async function buildExport({ folders, servers }, secrets = null, filePassword = '') {
  if (secrets) checkPassword(filePassword);
  const file = {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    /* Keys added later: the version stays, older programs pass over them. */
    folders: folders.map((f) => ({ ...pick(f, ['id', 'name', 'parentId']), ...(cleanColor(f.color) ? { color: f.color } : {}) })),
    servers: servers.map((s) => pick(s, SERVER_FIELDS)),
  };
  if (secrets) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', await deriveKey(filePassword, salt, KDF), iv);
    cipher.setAAD(Buffer.from(JSON.stringify(file)));
    const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
    file.secrets = {
      kdf: 'scrypt', ...KDF,
      salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
    };
  }
  return JSON.stringify(file, null, 2);
}

function readEnvelope(s) {
  if (!isObject(s) || s.kdf !== 'scrypt') throw new Error(BROKEN);
  checkKdf(s);
  const bytes = (v, length) => {
    if (typeof v !== 'string') throw new Error(BROKEN);
    const out = Buffer.from(v, 'base64');
    if (length !== undefined && out.length !== length) throw new Error(BROKEN);
    return out;
  };
  return { N: s.N, r: s.r, p: s.p, salt: bytes(s.salt, 16), iv: bytes(s.iv, 12), tag: bytes(s.tag, 16), data: bytes(s.data) };
}

/*
 * Checks the whole file and every field, without deriving any key.
 * Returns {items: [{ref, folderPath, ...server}], emptyFolders: [[names]], skipped, envelope}.
 */
function parseExchange(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw new Error('The file is too large to be a connections file.');
  let file;
  try { file = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error(BROKEN); }
  if (!isObject(file) || file.format !== FORMAT) throw new Error(BROKEN);
  if (file.version !== VERSION) throw new Error('This connections file was made by a different version and cannot be read.');
  const { secrets, ...header } = file;
  const list = (v) => Array.isArray(v) && v.length <= MAX_ENTRIES && v.every(isObject);
  if (!list(file.folders) || !list(file.servers)) throw new Error(BROKEN);

  const folders = new Map();
  for (const f of file.folders) {
    if (typeof f.id !== 'string' || typeof f.name !== 'string' || !f.name.trim()) throw new Error(BROKEN);
    folders.set(f.id, f);
  }
  const pathOf = (id) => {
    const names = [];
    const seen = new Set();
    for (let f = folders.get(id); f && !seen.has(f.id) && names.length < 32; f = folders.get(f.parentId)) {
      seen.add(f.id);
      names.unshift(f.name.trim().slice(0, 100));
    }
    return names;
  };

  /* By the JSON of the path, for the groups an import has to make. */
  const colors = new Map();
  for (const [id, f] of folders) if (cleanColor(f.color)) colors.set(JSON.stringify(pathOf(id)), f.color);

  const items = [];
  const used = new Set();
  let skipped = 0;
  for (const s of file.servers) {
    let clean;
    try { clean = cleanServer(s); } catch { skipped++; continue; }
    for (let f = folders.get(s.folderId); f && !used.has(f.id); f = folders.get(f.parentId)) used.add(f.id);
    delete clean.folderId;
    items.push({ ref: typeof s.id === 'string' ? s.id : '', folderPath: pathOf(s.folderId), ...clean });
  }
  return {
    items,
    emptyFolders: [...folders.keys()].filter((id) => !used.has(id)).map(pathOf),
    skipped,
    colors,
    envelope: secrets === undefined ? null : { ...readEnvelope(secrets), aad: Buffer.from(JSON.stringify(header)) },
  };
}

/* Returns a Map of ref -> {password?, passphrase?}. */
async function decryptSecrets(envelope, filePassword) {
  checkKdf(envelope);
  if (typeof filePassword !== 'string' || filePassword.length > 1024) throw new Error(WRONG);
  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', await deriveKey(filePassword, envelope.salt, envelope), envelope.iv, { authTagLength: 16 });
    decipher.setAAD(envelope.aad);
    decipher.setAuthTag(envelope.tag);
    plain = JSON.parse(Buffer.concat([decipher.update(envelope.data), decipher.final()]).toString('utf8'));
  } catch {
    throw new Error(WRONG);
  }
  if (!isObject(plain)) throw new Error(BROKEN);
  const out = new Map();
  for (const [ref, value] of Object.entries(plain)) {
    if (!isObject(value)) throw new Error(BROKEN);
    const entry = {};
    for (const kind of ['password', 'passphrase']) {
      if (value[kind] === undefined) continue;
      if (typeof value[kind] !== 'string' || value[kind].length > MAX_SECRET || value[kind].includes('\0')) throw new Error(BROKEN);
      entry[kind] = value[kind];
    }
    out.set(ref, entry);
  }
  return out;
}

/* The chosen servers only, with the groups they are in. */
function selectServers({ folders, servers }, ids) {
  const wanted = new Set(ids);
  const chosen = servers.filter((s) => wanted.has(s.id));
  const byId = new Map(folders.map((f) => [f.id, f]));
  const keep = new Set();
  for (const s of chosen) for (let f = byId.get(s.folderId); f && !keep.has(f.id); f = byId.get(f.parentId)) keep.add(f.id);
  return { folders: folders.filter((f) => keep.has(f.id)), servers: chosen };
}

/* The only secret a server can use is the one matching its authentication type. */
const secretKind = (server) => ({ password: 'password', key: 'passphrase' })[server.auth] || null;

/* Collects what an export may carry. Main process only. */
function collectSecrets(servers, secrets) {
  if (!secrets.available()) throw new Error('Secure storage is not available, so saved passwords cannot be exported.');
  const out = {};
  for (const s of servers) {
    const kind = secretKind(s);
    const value = kind ? secrets.get(s.id, kind) : null;
    if (value) out[s.id] = { [kind]: value };
  }
  return out;
}

/*
 * Adds the chosen items as new servers; nothing existing is changed. With a file password
 * everything is decrypted before the first write, so a wrong one saves nothing.
 */
async function applyImport({ parsed, items, filePassword, store, secrets }) {
  const passwords = filePassword === null || !parsed.envelope || !secrets.available()
    ? new Map()
    : await decryptSecrets(parsed.envelope, filePassword);
  let saved = 0;
  const count = store.importServers(items, (item, id) => {
    const kind = secretKind(item);
    const value = kind && passwords.get(item.ref)?.[kind];
    if (value && secrets.set(id, kind, value)) saved++;
  }, parsed.colors).length;
  for (const folderPath of parsed.emptyFolders) store.ensureFolder(folderPath, parsed.colors);
  return { servers: count, passwords: saved };
}

module.exports = {
  buildExport, parseExchange, decryptSecrets, collectSecrets, applyImport,
  selectServers, MIN_PASSWORD, MAX_BYTES, KDF,
};
