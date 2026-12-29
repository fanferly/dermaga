// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Connections for the server form: a test, and looking for a start folder. They go through
 * the same host key check and questions as a tab, and save nothing but a host key that the
 * user trusts.
 */
const files = require('./files');
const { Session } = require('./session');
const { startCdCommand } = require('./paths');

const MAX_FOLDERS = 5000;

/* Is the form still about the server that was saved, so that its secret may go there? */
const sameAccount = (a, b) => a.kind === b.kind && (a.kind === 'wsl'
  ? a.distro === b.distro && a.username === b.username
  : a.host === b.host && a.port === b.port && a.username === b.username);

/*
 * server: the cleaned form. given: {password, passphrase, forgetPassword, forgetPassphrase}
 * from the form. stored: the saved server being edited, or null.
 */
function probeSession({ server, given = {}, stored = null, hostkeys, secrets, wsl, networkKeys, prompt, platform }) {
  const usable = {
    password: !!stored && !given.forgetPassword && server.auth === 'password' && sameAccount(server, stored),
    passphrase: !!stored && !given.forgetPassphrase && server.auth === 'key' && server.keyPath === stored.keyPath,
  };
  const allowed = new Set();
  /* Time the user spends on a question is not time the server took. */
  let waited = 0;
  const session = new Session({
    server: { ...server, id: stored?.id || '' },
    hostkeys,
    wsl,
    platform,
    secrets: {
      get: (id, kind) => given[kind] || (usable[kind] ? secrets.get(id, kind) : null),
      set: () => false,
      available: () => false,
    },
    networkKeys: { has: (file) => networkKeys.has(file) || allowed.has(file), add: (file) => allowed.add(file) },
    prompt: async (kind, data) => {
      const from = Date.now();
      try { return await prompt(kind, data); } finally { waited += Date.now() - from; }
    },
  });
  /* A password given here is tried once; the answer is what the test is for. */
  session.askAgain = !(server.auth === 'password' && (given.password || (usable.password && secrets.get(stored.id, 'password') !== null)));
  session.noInstall = true;
  session.waited = () => waited;
  return session;
}

/* Ends `work` at once on cancel; the connection is closed behind it. */
function cancellable(session, work) {
  let cancel;
  const stopped = new Promise((resolve) => {
    cancel = () => { session.close(); resolve({ ok: false, cancelled: true, message: 'Test stopped.' }); };
  });
  return { done: Promise.race([work(), stopped]), cancel };
}

const REFUSED = { 'Authentication failed': 'The server rejected the password.', 'The server rejected this key': 'The server rejected this key.' };
const sentence = (text) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/* {done: Promise<{ok, message, cancelled?}>, cancel()} */
function testConnection(session) {
  const { startDir, startInTerminal } = session.server;
  return cancellable(session, async () => {
    const started = Date.now();
    try {
      try {
        await session.signIn();
      } catch (e) {
        if (e.cancelled) return { ok: false, cancelled: true, message: sentence(e.message) };
        return { ok: false, message: REFUSED[e.message] || sentence(e.message) };
      }
      const seconds = (Math.max(0, Date.now() - started - session.waited()) / 1000).toFixed(1);
      const signedIn = `Connected in ${seconds} s. Sign-in works`;
      if (!startDir) return { ok: true, message: `${signedIn}.` };
      let sftp;
      try { sftp = await session.sftp(); } catch {
        return { ok: true, message: `${signedIn}. File access (SFTP) is not available, so the start folder was not checked.` };
      }
      try { await files.resolveDir(sftp, startDir); } catch (e) {
        return { ok: false, message: `Sign-in works, but the start folder cannot be opened: ${sentence(e.message)}` };
      }
      if (startInTerminal) {
        try { startCdCommand(startDir); } catch (e) {
          return { ok: false, message: `Sign-in works, but the terminal cannot go to the start folder: ${sentence(e.message)}` };
        }
      }
      return { ok: true, message: `${signedIn} and the start folder exists.` };
    } finally {
      session.close();
    }
  });
}

/* The folders inside a folder, for choosing one. dir: absolute, "~", "~/x" or empty. */
async function listFolders(sftp, dir) {
  const home = await files.resolveDir(sftp, '.');
  const path = dir ? await files.resolveDir(sftp, dir) : home;
  const folders = (await files.list(sftp, path)).filter((e) => e.type === 'dir' || e.targetDir).map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return { path, home, folders: folders.slice(0, MAX_FOLDERS), more: Math.max(0, folders.length - MAX_FOLDERS) };
}

module.exports = { probeSession, testConnection, listFolders, sameAccount };
