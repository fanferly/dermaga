// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, clipboard, safeStorage, shell, session: electronSession } = require('electron');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { createStore, newId, isObject } = require('./core/store');
const { createSecrets } = require('./core/secrets');
const { createHostKeys } = require('./core/hostkeys');
const { Session } = require('./core/session');
const { TransferQueue } = require('./core/transfers');
const files = require('./core/files');
const { cdCommand, isEntryName, joinRemote } = require('./core/paths');
const importers = require('./core/importers');
const exchange = require('./core/exchange');
const { createLocal } = require('./core/localfs');
const { EditManager } = require('./core/edit');
const editors = require('./core/editors');
const { openLocal } = require('./core/localedit');
const remoteops = require('./core/remoteops');
const { sameTarget } = require('./core/edit');
const { createWsl, systemWsl } = require('./core/wsl');

const tabs = new Map();
const prompts = new Map();
const notices = [];
let nextPrompt = 1;
let win = null;
let store;
let secrets;
let hostkeys;
let pendingImport = null;
let closeConfirmed = false;
let local;
let edits;
let wsl = null;
let recovered = Promise.resolve(0);
const operations = new Map();
let nextOperation = 1;

const send = (channel, ...args) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
};
const notify = (message) => { notices.push(message); send('app:notice', message); };

/* ---------- argument checks ---------- */
function str(v, max = 4096) {
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new Error('Invalid argument');
  return v;
}
function obj(v) {
  if (!isObject(v)) throw new Error('Invalid argument');
  return v;
}
function names(v) {
  if (!Array.isArray(v) || !v.length || v.length > 20000 || !v.every(isEntryName)) throw new Error('Invalid file name');
  return v;
}
function remoteDir(v) {
  if (!str(v).startsWith('/')) throw new Error('Invalid folder');
  return v;
}
function tab(id) {
  const t = tabs.get(id);
  if (!t) throw new Error('This tab is closed');
  return t;
}
const isMain = (event) => win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isMain(event)) return { ok: false, error: 'Not allowed' };
    try {
      return { ok: true, value: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  });
}
function listen(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isMain(event)) return;
    try { fn(...args); } catch { /* a late message for a closed tab */ }
  });
}

/* ---------- prompts shown by the window ---------- */
function prompt(tabId, kind, data) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null);
    const id = nextPrompt++;
    prompts.set(id, { resolve, tabId, kind });
    return send('prompt:show', { id, tabId, kind, data });
  });
}
function cancelPrompts(tabId, kinds) {
  for (const [id, p] of prompts) {
    if (p.tabId !== tabId || (kinds && !kinds.includes(p.kind))) continue;
    prompts.delete(id);
    p.resolve(null);
    send('prompt:cancel', id);
  }
}

/* ---------- sessions ---------- */
function openTab(serverId) {
  const server = store.getServer(str(serverId, 64));
  if (!server) throw new Error('Server not found');
  const id = newId();
  const session = new Session({ server, hostkeys, secrets, wsl, prompt: (kind, data) => prompt(id, kind, data) });
  const queue = new TransferQueue(() => session.sftp());
  const t = { id, serverId: server.id, session, queue, chunks: [] };
  const flush = () => {
    if (!t.chunks.length) return;
    const data = Buffer.concat(t.chunks);
    t.chunks = [];
    send('session:data', id, data);
  };
  session.on('data', (chunk) => {
    if (!t.chunks.length) setImmediate(flush);
    t.chunks.push(chunk);
  });
  session.on('status', (status, message) => {
    flush();
    /* Sign-in questions are moot once the connection has ended. */
    if (status === 'closed' || status === 'error') cancelPrompts(id, ['username', 'password', 'passphrase', 'keyboard', 'hostkey', 'wsl-install']);
    send('session:status', id, status, message);
  });
  queue.on('update', (jobs) => send('transfer:update', id, jobs));
  tabs.set(id, t);
  return { tabId: id, server };
}

/* Edits that go with a tab: opened from it, or left without a tab and on the same account. */
const ownedBy = (t) => (e) => e.tabId === t.id || (!tabs.has(e.tabId) && !!e.meta.target && sameTarget(e.meta.target, targetOf(t)));

async function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  for (const op of operations.values()) if (op.tabId === id) op.abort.abort();
  cancelPrompts(id);
  /* Uploads of edited files need the connection, so they are settled first. */
  await edits.release(ownedBy(t));
  tabs.delete(id);
  await t.queue.stopAll();
  t.session.removeAllListeners();
  t.session.close();
}

const isBusy = () => operations.size > 0 || [...tabs.values()].some((t) => t.queue.busy() || t.session.status === 'connected' || t.session.status === 'connecting');

/* ---------- import ---------- */
/* reg.exe by its full path; a missing key gives ''. */
function reg(args) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  return new Promise((resolve, reject) => {
    execFile(exe, args, { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (!err) return resolve(stdout.toString('utf8'));
      if (err.code === 1) return resolve('');
      return reject(err);
    });
  });
}

function regQuery() {
  if (process.platform !== 'win32') return Promise.reject(new Error('PuTTY sessions can only be read on Windows.'));
  return reg(['query', 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions', '/s'])
    .catch(() => { throw new Error('Could not read the PuTTY sessions from the registry.'); });
}

function preview(source, parsed) {
  const items = importers.markDuplicates(parsed.items, store.list().servers);
  pendingImport = { token: newId(), items };
  return { token: pendingImport.token, source, skipped: parsed.skipped, items };
}

function serverList() {
  const data = store.list();
  data.servers = data.servers.map((s) => ({ ...s, ...secrets.has(s.id) }));
  return data;
}

/* ---------- IPC ---------- */
function registerIpc() {
  handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    secretsAvailable: secrets.available(),
    wsl: !!wsl,
    settings: store.settings(),
    notices: notices.slice(),
  }));
  handle('servers:list', serverList);
  handle('server:save', (input, secret) => {
    obj(input);
    const extra = secret ? obj(secret) : {};
    for (const k of ['password', 'passphrase']) if (extra[k] !== undefined) str(extra[k]);
    const saved = store.saveServer({ ...input, id: input.id ? str(input.id, 64) : undefined });
    if (saved.auth !== 'password' || extra.forgetPassword === true) secrets.remove(saved.id, 'password');
    else if (extra.password) secrets.set(saved.id, 'password', extra.password);
    if (saved.auth !== 'key' || extra.forgetPassphrase === true) secrets.remove(saved.id, 'passphrase');
    else if (extra.passphrase) secrets.set(saved.id, 'passphrase', extra.passphrase);
    return saved.id;
  });
  handle('server:remove', (id) => {
    store.removeServer(str(id, 64));
    secrets.remove(id);
  });
  handle('server:duplicate', (id) => {
    const source = store.getServer(str(id, 64));
    if (!source) throw new Error('Server not found');
    const copy = store.saveServer({ ...source, id: undefined, name: `${source.name} (copy)`.slice(0, 200) });
    secrets.copy(source.id, copy.id);
    return copy.id;
  });
  handle('folder:save', (f) => store.saveFolder({
    id: obj(f).id ? str(f.id, 64) : undefined,
    name: str(f.name, 200),
    parentId: f.parentId ? str(f.parentId, 64) : null,
  }));
  handle('folder:remove', (id) => store.removeFolder(str(id, 64)));
  handle('settings:set', (patch) => {
    const rest = { ...obj(patch) };
    /* Folders and programs are only ever set by this process. */
    for (const k of ['lastDownloadDir', 'lastLocalDir', 'localDirs', 'editor', 'editorPath']) delete rest[k];
    return store.setSettings(rest);
  });
  handle('dialog:keyfile', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Select private key file', properties: ['openFile', 'showHiddenFiles'] });
    return r.canceled ? null : r.filePaths[0];
  });

  handle('import:putty', async () => preview('PuTTY', importers.parseRegQuery(await regQuery())));
  handle('import:wsl', async () => {
    if (!wsl) throw new Error('WSL connections only work on Windows.');
    const { distros, skipped } = await wsl.list();
    /* Reading the default user starts the distribution; a failure leaves it to the first connection. */
    const items = await Promise.all(distros.map(async (distro) => ({
      kind: 'wsl', distro, name: distro, folderPath: [], username: await wsl.defaultUser(distro).catch(() => ''),
    })));
    return preview('WSL', { items, skipped });
  });
  handle('import:mtputty', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select the MTPuTTY configuration or export file',
      defaultPath: path.join(process.env.APPDATA || app.getPath('home'), 'TTYPlus', 'mtputty.xml'),
      filters: [{ name: 'MTPuTTY XML', extensions: ['xml'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (r.canceled) return null;
    const stat = await fs.promises.stat(r.filePaths[0]);
    if (stat.size > 20 * 1024 * 1024) throw new Error('The file is too large to be an MTPuTTY configuration.');
    const text = importers.decodeText(await fs.promises.readFile(r.filePaths[0]));
    const putty = process.platform === 'win32' ? importers.parseRegQuery(await regQuery().catch(() => '')).byName : new Map();
    const parsed = importers.parseMtputty(text, putty);
    if (!parsed.nodes) throw new Error('No MTPuTTY entries were found in this file.');
    return preview('MTPuTTY', parsed);
  });
  handle('import:file', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select a Dermaga connections file',
      filters: [{ name: 'Dermaga connections', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (r.canceled) return null;
    const stat = await fs.promises.stat(r.filePaths[0]);
    if (!stat.isFile() || stat.size > exchange.MAX_BYTES) throw new Error('The file is too large to be a connections file.');
    const parsed = exchange.parseExchange(await fs.promises.readFile(r.filePaths[0], 'utf8'));
    const shown = preview('Dermaga file', parsed);
    pendingImport.parsed = parsed;
    return { ...shown, hasSecrets: !!parsed.envelope };
  });
  /* filePassword: a string to restore the passwords of a Dermaga file, or null to import without. */
  handle('import:apply', async (token, indexes, filePassword) => {
    const expired = () => !pendingImport || pendingImport.token !== token;
    if (expired() || !Array.isArray(indexes)) throw new Error('The import preview has expired');
    const pending = pendingImport;
    if (pending.busy) throw new Error('The import is already running');
    const items = [...new Set(indexes)].map((i) => pending.items[i]).filter(Boolean);
    if (!pending.parsed) {
      pendingImport = null;
      return { servers: store.importServers(items).length, passwords: 0 };
    }
    pending.busy = true;
    try {
      const result = await exchange.applyImport({
        parsed: pending.parsed, items, filePassword: typeof filePassword === 'string' ? str(filePassword, 1024) : null, store, secrets,
      });
      pendingImport = null;
      return result;
    } finally {
      pending.busy = false;
    }
  });
  /* The window only says whether to include passwords; they are read and encrypted here. */
  handle('export:connections', async (includePasswords, filePassword) => {
    const data = store.list();
    const passwords = includePasswords === true ? exchange.collectSecrets(data.servers, secrets) : null;
    const text = await exchange.buildExport(data, passwords, passwords ? str(filePassword, 1024) : '');
    const r = await dialog.showSaveDialog(win, {
      title: 'Export connections',
      defaultPath: path.join(app.getPath('documents'), 'dermaga-connections.json'),
      filters: [{ name: 'Dermaga connections', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const temporary = `${r.filePath}.${newId()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(temporary, r.filePath);
    } catch (e) {
      await fs.promises.rm(temporary, { force: true });
      throw new Error(`Could not write the file (${e.code || e.message})`);
    }
    return { servers: data.servers.length, passwords: passwords ? Object.keys(passwords).length : 0 };
  });

  handle('session:open', openTab);
  handle('session:connect', (id, cols, rows) => {
    const t = tab(id);
    const server = store.getServer(t.serverId);
    if (server) t.session.server = server;
    if (Number.isInteger(cols) && Number.isInteger(rows)) t.session.resize(cols, rows);
    t.session.connect();
  });
  handle('session:close', closeTab);
  listen('session:input', (id, data) => {
    if (typeof data === 'string' && data.length <= 8 * 1024 * 1024) tab(id).session.write(data);
  });
  listen('session:binary', (id, data) => {
    if (typeof data === 'string' && data.length <= 4096) tab(id).session.write(Buffer.from(data, 'latin1'));
  });
  listen('session:resize', (id, cols, rows) => {
    if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= 2000 && rows <= 2000) tab(id).session.resize(cols, rows);
  });
  listen('session:ack', (id, bytes) => { if (Number.isInteger(bytes) && bytes > 0) tab(id).session.ack(bytes); });
  handle('session:cd', (id, dir) => tab(id).session.write(cdCommand(str(dir))));
  handle('session:cwd', (id) => tab(id).session.terminalCwd());

  handle('files:list', async (id, dir) => {
    const { session } = tab(id);
    const sftp = await session.sftp();
    const wanted = dir === null ? session.server.startDir : str(dir);
    let resolved;
    try {
      resolved = await files.resolveDir(sftp, wanted);
    } catch (e) {
      if (dir !== null) throw e;
      resolved = await files.resolveDir(sftp, '.');
    }
    return { path: resolved, entries: await files.list(sftp, resolved) };
  });
  handle('files:mkdir', async (id, dir, name) => files.mkdir(await tab(id).session.sftp(), remoteDir(dir), str(name, 255)));
  handle('files:rename', async (id, dir, from, to) => files.rename(await tab(id).session.sftp(), remoteDir(dir), str(from), str(to, 255)));
  handle('files:delete', async (id, dir, list) => files.remove(await tab(id).session.sftp(), remoteDir(dir), names(list)));
  handle('files:chmod', async (id, dir, list, mode) => files.chmod(await tab(id).session.sftp(), remoteDir(dir), names(list), mode));

  const conflict = (t) => (name, target, info) => prompt(t.id, 'conflict', { name, path: target, info });
  const upload = (t, dir, paths) => t.queue.addUploads(paths, dir, conflict(t));
  handle('transfer:upload-dialog', async (id, dir, kind) => {
    const t = tab(id);
    remoteDir(dir);
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'folder' ? 'Upload folders' : 'Upload files',
      properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'multiSelections', 'showHiddenFiles'],
    });
    if (!r.canceled) await upload(t, dir, r.filePaths);
  });
  handle('transfer:upload-paths', async (id, dir, paths) => {
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string' && path.isAbsolute(p))) throw new Error('Invalid argument');
    await upload(tab(id), remoteDir(dir), paths);
  });
  handle('transfer:download', async (id, dir, list) => {
    const t = tab(id);
    remoteDir(dir);
    names(list);
    const r = await dialog.showOpenDialog(win, {
      title: 'Download to folder',
      defaultPath: store.settings().lastDownloadDir || app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled) return;
    store.setSettings({ lastDownloadDir: r.filePaths[0] });
    await t.queue.addDownloads(dir, list, r.filePaths[0], conflict(t));
  });
  /* Between the two panels: the window names entries of folders, never contents. */
  handle('transfer:upload-local', async (id, remote, localDir, list) => {
    await upload(tab(id), remoteDir(remote), local.paths(str(localDir), names(list)));
  });
  handle('transfer:download-local', async (id, remote, list, localDir) => {
    const t = tab(id);
    const target = local.check(str(localDir));
    if (!(await fs.promises.stat(target).catch(() => null))?.isDirectory()) throw new Error('The local folder is no longer there.');
    await t.queue.addDownloads(remoteDir(remote), names(list), target, conflict(t));
  });

  registerLocalIpc();
  registerEditIpc(conflict);
  listen('transfer:cancel', (id, job) => tab(id).queue.cancel(job));
  listen('transfer:retry', (id, job) => tab(id).queue.retry(job));
  listen('transfer:clear', (id) => tab(id).queue.clearFinished());

  listen('prompt:reply', (id, answer) => {
    const p = prompts.get(id);
    if (!p) return;
    prompts.delete(id);
    p.resolve(answer === undefined ? null : answer);
  });
  handle('clipboard:read', () => clipboard.readText());
  listen('clipboard:write', (text) => { if (typeof text === 'string' && text) clipboard.writeText(text); });
}

/* ---------- local computer ---------- */
function registerLocalIpc() {
  /* The folder to start in: the one last used with this server. */
  const startFolders = (serverId) => {
    const s = store.settings();
    return [serverId && s.localDirs[serverId], s.lastLocalDir, app.getPath('home')].filter(Boolean);
  };
  handle('local:roots', () => local.roots());
  handle('local:list', async (tabId, dir, typed) => {
    const serverId = tabId ? tab(str(tabId, 64)).serverId : null;
    let listed;
    if (dir === null) {
      for (const candidate of startFolders(serverId)) {
        listed = await local.list(candidate).catch(() => null);
        if (listed) break;
      }
      if (!listed) throw new Error('Cannot open the home folder');
    } else listed = await local.list(str(dir, 32000), { typed: typed === true });
    const localDirs = store.settings().localDirs;
    store.setSettings({ lastLocalDir: listed.path, ...(serverId ? { localDirs: { ...localDirs, [serverId]: listed.path } } : {}) });
    return listed;
  });
  handle('local:mkdir', (dir, name) => local.mkdir(str(dir, 32000), str(name, 255)));
  handle('local:rename', (dir, from, to) => local.rename(str(dir, 32000), str(from), str(to, 255)));
  handle('local:trash', (dir, list) => local.trash(str(dir, 32000), names(list)));
  handle('local:reveal', (dir, name) => local.reveal(str(dir, 32000), name === null ? null : str(name)));
  /* The editor gets the file itself; shell.openPath is never used, so nothing is run. */
  handle('local:edit', (dir, name, choice) => openLocal({
    local,
    dir: str(dir, 32000),
    name: str(name),
    program: () => pickProgram(choice),
    ask: (data) => prompt(null, 'edit-open', data),
    launch: (program, file) => editors.launch(spawn, program, file),
  }));
}

/* ---------- editing and server-side copy and move ---------- */
const targetOf = (t) => {
  const { kind, distro, host, port } = t.session.server;
  const where = kind === 'wsl' ? { kind, distro } : { host, port };
  return { serverId: t.serverId, ...where, username: t.session.username };
};

/* The tab that opened the file, or any connected tab to the very same account. */
function connectEdit(target, tabId) {
  const matches = (t) => t && t.session.status === 'connected' && sameTarget(targetOf(t), target);
  const t = matches(tabs.get(tabId)) ? tabs.get(tabId) : [...tabs.values()].find(matches);
  if (!t) return Promise.reject(new Error('Not connected. Connect to the server, then press Retry.'));
  return t.session.sftp();
}

async function chooseProgram() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose an editor',
    defaultPath: process.env.ProgramFiles || undefined,
    filters: process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : [],
    properties: ['openFile'],
  });
  return r.canceled ? null : editors.checkProgram(r.filePaths[0]);
}

const findEditors = () => editors.findEditors({ runReg: reg });

/* choice: 'default', 'notepad++', 'notepad' or 'choose'. The window never names a program. */
async function pickProgram(choice) {
  let program = choice === 'choose' ? await chooseProgram() : editors.pick(str(choice, 20), await findEditors(), store.settings());
  if (!program && choice === 'default') program = await chooseProgram();
  return program ? editors.checkProgram(program) : null;
}

function registerEditIpc(conflict) {
  handle('edit:editors', async () => {
    const found = await findEditors();
    const s = store.settings();
    return { available: Object.keys(found), default: s.editor, custom: s.editor === 'custom' ? path.basename(s.editorPath) : '' };
  });
  handle('edit:set-default', async (choice) => {
    if (choice === 'choose') {
      const program = await chooseProgram();
      if (program) store.setSettings({ editor: 'custom', editorPath: program });
    } else if (['auto', 'notepad++', 'notepad', 'custom'].includes(choice)) store.setSettings({ editor: choice });
    else throw new Error('Invalid argument');
  });
  handle('edit:open', async (id, dir, name, choice) => {
    const t = tab(id);
    const remotePath = joinRemote(remoteDir(dir), str(name));
    const program = await pickProgram(choice);
    if (!program) return null;
    await t.session.sftp();
    /* Leftovers are sorted out first, so a file is never given a second copy. */
    await recovered;
    const opened = await edits.open({ tabId: id, target: targetOf(t), serverName: t.session.server.name, remotePath });
    if (!opened) return null;
    await editors.launch(spawn, program, edits.file(opened.id));
    return opened;
  });
  handle('edit:list', async () => { await recovered; return { edits: edits.list(), recovered: await recovered }; });
  handle('edit:retry', (id) => { edits.retry(str(id, 64)); });
  handle('edit:stop', (id, discard) => edits.stop(str(id, 64), discard === true));
  handle('edit:show', (id) => shell.showItemInFolder(edits.file(str(id, 64))));
  handle('edit:unsaved', async (tabId) => (await edits.unsaved(ownedBy(tab(str(tabId, 64))))).length);

  const operation = async (t, label, work) => {
    const op = { id: nextOperation++, tabId: t.id, label, detail: '', abort: new AbortController() };
    operations.set(op.id, op);
    const view = (running) => ({ id: op.id, label: op.label, detail: op.detail, server: t.session.server.name, running, cancelling: op.abort.signal.aborted });
    const update = () => send('ops:update', view(true));
    update();
    try {
      const sftp = await t.session.sftp();
      return await work({
        sftp,
        signal: op.abort.signal,
        exec: (command, signal) => t.session.exec(command, signal),
        canExec: () => t.session.canExec(),
        ask: conflict(t),
        progress: (index, total, name) => { op.detail = total > 1 ? `${index + 1} of ${total}: ${name}` : name; update(); },
      });
    } finally {
      operations.delete(op.id);
      send('ops:update', view(false));
    }
  };
  handle('ops:duplicate', (id, dir, list, dest) => {
    const t = tab(id);
    remoteDir(dir);
    names(list);
    str(dest);
    return operation(t, 'Duplicating', (ctx) => remoteops.duplicate(ctx, dir, list, dest));
  });
  handle('ops:move', (id, dir, list, dest) => {
    const t = tab(id);
    remoteDir(dir);
    names(list);
    str(dest);
    const blocked = (source) => {
      if (edits.editing(targetOf(t), source)) throw new Error('It is being edited. Press "Stop editing" first.');
    };
    return operation(t, 'Moving', (ctx) => remoteops.move({ ...ctx, blocked }, dir, list, dest));
  });
  listen('ops:cancel', (id) => {
    const op = operations.get(id);
    if (!op) return;
    op.abort.abort();
    cancelPrompts(op.tabId, ['conflict']);
  });
}

/* ---------- window ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: app.getName(),
    backgroundColor: '#0E0F12',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  /* A crashed page loses its tabs, so drop the connections too. */
  win.webContents.on('render-process-gone', () => { for (const id of [...tabs.keys()]) closeTab(id); });
  let asking = false;
  win.on('close', (e) => {
    if (closeConfirmed || (!isBusy() && !edits.list().length)) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    (async () => {
      const unsaved = (await edits.unsaved()).length;
      if (unsaved || isBusy()) {
        const transferring = [...tabs.values()].some((t) => t.queue.busy());
        const lines = [];
        if (unsaved) lines.push(`${unsaved} edited file${unsaved === 1 ? ' is' : 's are'} not uploaded. The local cop${unsaved === 1 ? 'y is' : 'ies are'} kept and offered again next time.`);
        if (transferring) lines.push('File transfers are still running and will be cancelled. All sessions will be disconnected.');
        else if (operations.size) lines.push('Files are still being copied or moved on the server. All sessions will be disconnected.');
        else if (tabs.size) lines.push('Open sessions will be disconnected.');
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning', buttons: ['Quit', 'Cancel'], defaultId: 1, cancelId: 1, message: `Quit ${app.getName()}?`, detail: lines.join('\n\n'),
        });
        if (response !== 0) return;
      }
      await Promise.all([...tabs.keys()].map(closeTab));
      await edits.release();
      edits.dispose();
      closeConfirmed = true;
      win.close();
    })().finally(() => { asking = false; });
  });
  win.on('closed', () => { win = null; });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.lumiera.dermaga');
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    /* The spell checker would download dictionaries from the internet. */
    electronSession.defaultSession.setSpellCheckerEnabled(false);
    if (process.platform !== 'darwin') electronSession.defaultSession.setSpellCheckerLanguages([]);
    electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    /* The Linux "basic_text" backend is not real encryption, so treat it as unavailable. */
    const cipher = {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable() &&
        !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
      encryptString: (s) => safeStorage.encryptString(s),
      decryptString: (b) => safeStorage.decryptString(b),
    };
    store = createStore(dir, notify);
    secrets = createSecrets(path.join(dir, 'secrets.json'), cipher, notify);
    hostkeys = createHostKeys(path.join(dir, 'known_hosts.json'), notify);
    /* Anywhere but Windows there is no WSL; the tests put a stand-in here. */
    const wslExe = process.platform === 'win32' ? systemWsl() : !app.isPackaged && process.env.DERMAGA_WSL;
    if (wslExe) wsl = createWsl({ exe: wslExe });
    local = createLocal({
      trash: (p) => shell.trashItem(p),
      reveal: (p) => shell.showItemInFolder(p),
      places: () => ['desktop', 'documents', 'downloads'].flatMap((id) => {
        try { return [{ name: id[0].toUpperCase() + id.slice(1), path: app.getPath(id) }]; } catch { return []; }
      }),
    });
    edits = new EditManager({
      root: path.join(dir, 'edit'),
      connect: connectEdit,
      ask: (tabId, kind, data) => prompt(tabs.has(tabId) ? tabId : null, kind, data),
      trash: (p) => shell.trashItem(p),
    });
    edits.on('change', (list) => send('edit:update', list));
    recovered = edits.recover().catch((e) => { notify(`Could not check for unfinished edits: ${e.message}`); return 0; });
    registerIpc();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
