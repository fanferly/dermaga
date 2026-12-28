// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Editing a file of this computer: the chosen editor opens the file itself, with no copy.
 * The file is only ever an argument of the editor; it is never opened or run by the system.
 */
const fs = require('fs');
const { looksBinary, LARGE } = require('./edit');

async function readHead(path, length) {
  const handle = await fs.promises.open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/*
 * local: from createLocal. program() resolves with the editor to use, or null.
 * ask(data) confirms a large or binary file. launch(program, file) starts the editor.
 * Resolves with true, or null when the user declined.
 */
async function openLocal({ local, dir, name, program, ask, launch, largeBytes = LARGE }) {
  const found = await local.file(dir, name);
  const editor = await program();
  if (!editor) return null;
  const head = await readHead(found.path, Math.min(found.size, 8192))
    .catch((e) => { throw new Error(`Cannot read ${name}: ${e.code === 'EACCES' || e.code === 'EPERM' ? 'Permission denied' : e.message}`); });
  const binary = looksBinary(head);
  const large = found.size > largeBytes;
  if ((binary || large) && (await ask({ name, size: found.size, binary, large })) !== true) return null;
  /* The question may have stayed open for a while. */
  await launch(editor, (await local.file(dir, name)).path);
  return true;
}

module.exports = { openLocal };
