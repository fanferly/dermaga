// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * One transfer, timed, by the Electron app's own session and queue, unchanged. Run with
 * ELECTRON_RUN_AS_NODE=1 so that the crypto is the one of the app:
 *   electron bench-electron.js <port> <user> <key> <known hosts file> up|down <local file> <remote file>
 */
const path = require('path');
const { Session } = require('../../src/core/session');
const { TransferQueue } = require('../../src/core/transfers');
const { createHostKeys } = require('../../src/core/hostkeys');

async function main() {
  const [port, username, keyPath, known, direction, local, remote] = process.argv.slice(2);
  const session = new Session({
    server: { id: 'bench', name: 'bench', host: '127.0.0.1', port: Number(port), username, auth: 'key', keyPath },
    prompt: async () => true,
    hostkeys: createHostKeys(known, () => {}),
    secrets: { get: () => null, available: () => false },
  });
  await session.signIn();
  const sftp = await session.sftp();
  const queue = new TransferQueue(async () => sftp);
  const start = process.hrtime.bigint();
  if (direction === 'up') {
    if (path.posix.basename(remote) !== path.basename(local)) throw new Error('the names must match');
    await queue.addUploads([local], path.posix.dirname(remote));
  } else {
    if (path.posix.basename(remote) !== path.basename(local)) throw new Error('the names must match');
    await queue.addDownloads(path.posix.dirname(remote), [path.posix.basename(remote)], path.dirname(local));
  }
  while (queue.busy()) await new Promise((r) => setTimeout(r, 5));
  const seconds = Number(process.hrtime.bigint() - start) / 1e9;
  const job = queue.list()[0];
  if (job.state !== 'done') throw new Error(`${job.state}: ${job.error}`);
  console.log(seconds.toFixed(3));
  session.close();
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
