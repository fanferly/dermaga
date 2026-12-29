// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Pure parsers. Passwords found in any source are never read. */
const { isNetworkPath } = require('./paths');

function decodeSessionName(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
}

function splitUserHost(host, username) {
  const at = host.lastIndexOf('@');
  if (at < 0) return { host, username };
  return { host: host.slice(at + 1), username: username || host.slice(0, at) };
}

/* Output of: reg query HKCU\Software\SimonTatham\PuTTY\Sessions /s */
function parseRegQuery(text) {
  const sessions = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const key = /^HKEY_[^\r\n]*?\\PuTTY\\Sessions\\([^\\]+)\s*$/i.exec(line);
    if (key) {
      current = { name: decodeSessionName(key[1]), values: {} };
      sessions.push(current);
      continue;
    }
    if (/^HKEY_/.test(line)) { current = null; continue; }
    const value = /^\s{2,}(HostName|PortNumber|UserName|PublicKeyFile|Protocol)\s+REG_[A-Z_]+(?:\s{4}(.*))?$/.exec(line);
    if (value && current) current.values[value[1]] = (value[2] || '').trim();
  }
  const items = [];
  const byName = new Map();
  let skipped = 0;
  for (const { name, values } of sessions) {
    const protocol = (values.Protocol || 'ssh').toLowerCase();
    const { host, username } = splitUserHost(values.HostName || '', values.UserName || '');
    if (!host || protocol !== 'ssh') { skipped++; continue; }
    const port = parseInt(values.PortNumber || '22', /^0x/i.test(values.PortNumber || '') ? 16 : 10);
    const keyPath = values.PublicKeyFile || '';
    const item = { name, host, port: port > 0 && port < 65536 ? port : 22, username, auth: keyPath ? 'key' : 'password', keyPath, folderPath: [] };
    items.push(item);
    byName.set(name, item);
  }
  return { items, skipped, byName };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e];
  const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : m;
});

/* Small tolerant XML reader: unknown or unbalanced markup is ignored. */
function parseXml(source) {
  const root = { tag: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const token = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<[?!][^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?<]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  let m;
  while ((m = token.exec(source))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) {
      const i = stack.map((n) => n.tag).lastIndexOf(m[2]);
      if (i > 0) stack.length = i;
    } else if (m[3]) {
      const node = { tag: m[3], attrs: {}, children: [], text: '' };
      for (const a of m[4].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]] = decodeXml(a[2] ?? a[3]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += decodeXml(m[6]);
  }
  return root;
}

function field(node, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(node.attrs)) if (k.toLowerCase() === lower) return v.trim();
  const child = node.children.find((c) => c.tag.toLowerCase() === lower);
  return child ? child.text.trim() : '';
}

/* PuttyConType 4 is SSH. CLParams is only checked for the -ssh switch and is never kept. */
function isSsh(node) {
  const type = field(node, 'PuttyConType');
  return type === '' || type === '4' || /(^|\s)-ssh(\s|$)/.test(field(node, 'CLParams'));
}

function parseMtputty(source, puttySessions = new Map()) {
  const items = [];
  let skipped = 0;
  let nodes = 0;
  const stack = [{ node: parseXml(String(source).replace(/^\uFEFF/, '')), folderPath: [] }];
  while (stack.length) {
    const { node, folderPath } = stack.pop();
    let childPath = folderPath;
    if (node.tag.toLowerCase() === 'node') {
      nodes++;
      const display = field(node, 'DisplayName');
      const type = field(node, 'Type');
      let server = field(node, 'ServerName');
      let session = field(node, 'SavedSession');
      /* "Default Settings" is PuTTY's template, not a reference to a session. */
      if (session === 'Default Settings') session = '';
      const hasChildren = node.children.some((c) => c.tag.toLowerCase() === 'node');
      const isFolder = type === '0' || (type !== '1' && (hasChildren || (!server && !session)));
      if (isFolder) {
        childPath = folderPath.length < 8 ? [...folderPath, display || 'Folder'] : folderPath;
      } else if (!isSsh(node)) {
        skipped++;
      } else {
        const linked = puttySessions.get(session);
        let username = field(node, 'UserName');
        let port = parseInt(field(node, 'Port'), 10) || 0;
        let keyPath = '';
        if (!server && linked) {
          server = linked.host;
          username = username || linked.username;
          port = port || linked.port;
          keyPath = linked.keyPath;
        }
        const split = splitUserHost(server, username);
        const host = split.host.trim();
        if (!host || /\s/.test(host)) skipped++;
        else {
          items.push({
            name: display || host,
            host,
            port: port > 0 && port < 65536 ? port : 22,
            username: split.username.trim(),
            auth: keyPath ? 'key' : 'password',
            keyPath,
            folderPath,
          });
        }
      }
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      if (node.children[i].children.length || node.children[i].tag.toLowerCase() === 'node') stack.push({ node: node.children[i], folderPath: childPath });
    }
  }
  return { items, skipped, nodes };
}

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le', 2);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return Buffer.from(buffer.subarray(2, buffer.length & ~1)).swap16().toString('utf16le');
  const head = buffer.toString('latin1', 0, 200);
  if (/encoding\s*=\s*["'](windows-125\d|iso-8859-1)["']/i.test(head)) return buffer.toString('latin1');
  return buffer.toString('utf8');
}

/* Unticked in the preview when host, port and user name already exist. */
function markDuplicates(items, existing) {
  /* A WSL connection is the same one by distribution and user; an unknown user matches any. */
  const key = (s) => (s.kind === 'wsl' ? `wsl\n${s.distro.toLowerCase()}\n${s.username}` : `${s.host.toLowerCase()}\n${s.port}\n${s.username}`);
  const anyUser = (s) => `wsl\n${s.distro.toLowerCase()}`;
  const seen = new Set();
  const add = (s) => { seen.add(key(s)); if (s.kind === 'wsl') seen.add(anyUser(s)); };
  existing.forEach(add);
  return items.map((item) => {
    const duplicate = seen.has(item.kind === 'wsl' && !item.username ? anyUser(item) : key(item));
    add(item);
    return { ...item, duplicate };
  });
}

/*
 * What of an imported server may be saved. Key files and legacy algorithms only when the user
 * allowed them; a key file on another computer never.
 */
function restrictImport(item, allowKeys, platform = process.platform) {
  if (item.kind === 'wsl') return item;
  const out = { ...item };
  if (allowKeys !== true || (out.keyPath && isNetworkPath(out.keyPath, platform))) {
    out.keyPath = '';
    if (out.auth === 'key') out.auth = 'ask';
  }
  if (allowKeys !== true) out.legacyAlgorithms = false;
  return out;
}

module.exports = { restrictImport, parseRegQuery, parseMtputty, parseXml, markDuplicates, decodeText, decodeSessionName };
