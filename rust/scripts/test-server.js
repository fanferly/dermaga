// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * A small SSH server on a localhost port for the Windows drive test, where the private sshd of
 * the Linux tests cannot run. One invented account; the shell answers each line with "ran: …";
 * SFTP shows one invented folder. Nothing on this computer is run or read.
 */
const crypto = require('crypto');
const path = require('path');
const { Server, utils } = require(path.join(__dirname, '..', '..', 'node_modules', 'ssh2'));

const { STATUS_CODE } = utils.sftp;
const DIR = 0o040755;
const FILE = 0o100644;
const ENTRIES = [['projects', DIR, 4096], ['notes.txt', FILE, 120], ['report.pdf', FILE, 48213]];
const attrs = (mode, size) => ({ mode, size, uid: 1000, gid: 1000, atime: 1767000000, mtime: 1767000000 });

function files(sftp) {
  const read = new Set();
  sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: p === '.' ? '/home/sam' : p, longname: p, attrs: attrs(DIR, 4096) }]));
  const stat = (id, p) => {
    const known = ENTRIES.find(([name]) => p === `/home/sam/${name}`);
    if (known) return sftp.attrs(id, attrs(known[1], known[2]));
    return p === '/home/sam' ? sftp.attrs(id, attrs(DIR, 4096)) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
  };
  sftp.on('STAT', stat);
  sftp.on('LSTAT', stat);
  sftp.on('OPENDIR', (id) => sftp.handle(id, crypto.randomBytes(4)));
  sftp.on('READDIR', (id, handle) => {
    const key = handle.toString('hex');
    if (read.has(key)) return sftp.status(id, STATUS_CODE.EOF);
    read.add(key);
    return sftp.name(id, ENTRIES.map(([filename, mode, size]) => ({ filename, longname: filename, attrs: attrs(mode, size) })));
  });
  sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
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
      session.on('sftp', (ok) => files(ok()));
    }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    user,
    password,
    destroy: () => new Promise((done) => {
      for (const c of clients) c.end();
      server.close(() => done());
    }),
  })));
}

module.exports = { startServer };
