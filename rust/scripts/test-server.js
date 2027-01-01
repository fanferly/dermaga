// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * A small SSH server on a localhost port for the Windows drive test, where the private sshd of
 * the Linux tests cannot run. One invented account; the shell answers each line with "ran: …";
 * SFTP works on one invented folder held in memory. Nothing on this computer is run or read.
 */
const crypto = require('crypto');
const path = require('path');
const { Server, utils } = require(path.join(__dirname, '..', '..', 'node_modules', 'ssh2'));

const { STATUS_CODE } = utils.sftp;
const DIR = 0o040755;
const FILE = 0o100644;
const ENTRIES = [['projects', DIR, 4096], ['notes.txt', FILE, 120], ['report.pdf', FILE, 48213]];

const HOME = '/home/sam';

/* The folder of the server, in memory: path → {mode, data, mtime}. */
function makeTree() {
  const tree = new Map();
  const put = (p, mode, size = 0) => tree.set(p, { mode, data: Buffer.alloc(size, 'i'), mtime: 1767000000 });
  put('/', DIR);
  put('/home', DIR);
  put(HOME, DIR);
  for (const [name, mode, size] of ENTRIES) put(`${HOME}/${name}`, mode, mode === DIR ? 0 : size);
  return tree;
}

/* SFTP over the tree. "slow" holds each write back, so that a transfer can be paused. */
function files(sftp, tree, options) {
  const handles = new Map();
  let next = 0;
  const attrs = (node) => ({ mode: node.mode, size: (node.mode & 0o170000) === 0o040000 ? 4096 : node.size ?? node.data.length, uid: 1000, gid: 1000, atime: node.mtime, mtime: node.mtime });
  const now = () => Math.floor(Date.now() / 1000);
  const ok = (id) => sftp.status(id, STATUS_CODE.OK);
  const missing = (id) => sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
  const refused = (id) => sftp.status(id, STATUS_CODE.FAILURE);
  const clean = (p) => path.posix.resolve(HOME, p);
  const children = (dir) => [...tree.keys()].filter((p) => p !== '/' && path.posix.dirname(p) === dir);
  const open = (id, what) => {
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(++next);
    handles.set(next, what);
    sftp.handle(id, handle);
  };
  const held = (handle) => handles.get(handle.readUInt32BE(0));
  const change = (node, a) => {
    if (a.mode !== undefined) node.mode = (node.mode & 0o170000) | (a.mode & 0o7777);
    if (a.size !== undefined) node.data = Buffer.from(node.data.subarray(0, a.size));
    if (a.mtime !== undefined) node.mtime = a.mtime;
  };

  sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: clean(p), longname: clean(p), attrs: attrs({ mode: DIR, data: [], mtime: 1767000000 }) }]));
  const stat = (id, p) => (tree.has(clean(p)) ? sftp.attrs(id, attrs(tree.get(clean(p)))) : missing(id));
  sftp.on('STAT', stat);
  sftp.on('LSTAT', stat);
  sftp.on('FSTAT', (id, handle) => sftp.attrs(id, attrs(held(handle).node)));
  sftp.on('SETSTAT', (id, p, a) => { const node = tree.get(clean(p)); if (!node) return missing(id); change(node, a); ok(id); });
  sftp.on('FSETSTAT', (id, handle, a) => { change(held(handle).node, a); ok(id); });
  sftp.on('OPENDIR', (id, p) => (tree.has(clean(p)) ? open(id, { dir: clean(p), done: false }) : missing(id)));
  sftp.on('READDIR', (id, handle) => {
    const at = held(handle);
    if (at.done) return sftp.status(id, STATUS_CODE.EOF);
    at.done = true;
    const list = children(at.dir).map((p) => ({ filename: path.posix.basename(p), longname: path.posix.basename(p), attrs: attrs(tree.get(p)) }));
    return list.length ? sftp.name(id, list) : sftp.status(id, STATUS_CODE.EOF);
  });
  sftp.on('OPEN', (id, filename, flags, a) => {
    const p = clean(filename);
    const { OPEN_MODE } = utils.sftp;
    let node = tree.get(p);
    if (!(flags & OPEN_MODE.WRITE)) return node ? open(id, { node }) : missing(id);
    if (node && flags & OPEN_MODE.EXCL) return refused(id);
    if (!tree.has(path.posix.dirname(p))) return missing(id);
    if (!node) {
      node = { mode: 0o100000 | ((a.mode ?? 0o644) & 0o7777), data: Buffer.alloc(0), mtime: now() };
      tree.set(p, node);
    } else if (flags & OPEN_MODE.TRUNC) node.data = Buffer.alloc(0);
    return open(id, { node });
  });
  sftp.on('READ', (id, handle, offset, length) => {
    const { node } = held(handle);
    if (offset >= node.data.length) return sftp.status(id, STATUS_CODE.EOF);
    return setTimeout(() => sftp.data(id, node.data.subarray(offset, offset + length)), options.slow);
  });
  sftp.on('WRITE', (id, handle, offset, data) => {
    const { node } = held(handle);
    const end = offset + data.length;
    if (end > (node.buffer?.length ?? 0) || node.data.buffer !== node.buffer?.buffer) {
      const grown = Buffer.alloc(Math.max(end, node.data.length) * 2);
      node.data.copy(grown);
      node.buffer = grown;
      node.data = grown.subarray(0, node.data.length);
    }
    data.copy(node.buffer, offset);
    if (end > node.data.length) node.data = node.buffer.subarray(0, end);
    node.mtime = now();
    setTimeout(() => ok(id), options.slow);
  });
  sftp.on('CLOSE', (id, handle) => { handles.delete(handle.readUInt32BE(0)); ok(id); });
  sftp.on('MKDIR', (id, p) => {
    if (tree.has(clean(p))) return refused(id);
    tree.set(clean(p), { mode: DIR, data: Buffer.alloc(0), mtime: now() });
    return ok(id);
  });
  sftp.on('RMDIR', (id, p) => (children(clean(p)).length ? refused(id) : tree.delete(clean(p)) ? ok(id) : missing(id)));
  sftp.on('REMOVE', (id, p) => (tree.delete(clean(p)) ? ok(id) : missing(id)));
  sftp.on('RENAME', (id, from, to) => {
    const [a, b] = [clean(from), clean(to)];
    if (!tree.has(a)) return missing(id);
    if (tree.has(b)) return refused(id);
    for (const p of [...tree.keys()]) {
      if (p !== a && !p.startsWith(`${a}/`)) continue;
      tree.set(b + p.slice(a.length), tree.get(p));
      tree.delete(p);
    }
    return ok(id);
  });
}

function shell(stream) {
  let line = '';
  stream.write('$ ');
  stream.on('data', (data) => {
    for (const c of data.toString('utf8')) {
      if (c === '\r') {
        stream.write(`\r\nran: ${line}\r\n$ `);
        line = '';
      } else if (c >= ' ') {
        line += c;
        stream.write(c);
      }
    }
  });
}

function startServer() {
  const user = 'sam';
  const password = `Pw-${crypto.randomBytes(9).toString('base64url')}`;
  const clients = new Set();
  const tree = makeTree();
  const options = { slow: 0 };
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) return ctx.accept();
      return ctx.reject(['password']);
    });
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('pty', (ok) => ok?.());
      session.on('window-change', (ok) => ok?.());
      session.on('shell', (ok) => shell(ok()));
      /* Nothing is run; asked for the folder of the shell, it has no answer. */
      session.on('exec', (ok, no) => no?.());
      session.on('sftp', (ok) => files(ok(), tree, options));
    }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    user,
    password,
    tree,
    options,
    destroy: () => new Promise((done) => {
      for (const c of clients) c.end();
      server.close(() => done());
    }),
  })));
}

module.exports = { startServer };
