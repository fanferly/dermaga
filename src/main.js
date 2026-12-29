// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* First, so that the startup times include loading everything below. */
const STARTED = Date.now();
const { app, BrowserWindow, Menu, Notification, ipcMain, dialog, clipboard, safeStorage, shell, net, session: electronSession } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
/* Keeps the compiled form of the program's scripts for the next start. */
try { require('module').enableCompileCache(path.join(app.getPath('userData'), 'compile-cache')); } catch { /* only slower */ }
const { execFile, spawn } = require('child_process');
const { createStore, cleanServer, newId, isObject, EDITOR_CHOICES } = require('./core/store');
const { createSecrets } = require('./core/secrets');
const { createHostKeys } = require('./core/hostkeys');
const updates = require('./core/updates');
const startup = require('./core/startup');
const { TransferQueue } = require('./core/transfers');
const { watchQueue, notificationText, LONG } = require('./core/notify');
const files = require('./core/files');
const bulk = require('./core/bulk');
const { cdCommand, isEntryName, isNetworkPath, joinRemote } = require('./core/paths');
const importers = require('./core/importers');
const exchange = require('./core/exchange');
const { createLocal } = require('./core/localfs');
const { EditManager } = require('./core/edit');
const editors = require('./core/editors');
const { openLocal } = require('./core/localedit');
const remoteops = require('./core/remoteops');
const { sameTarget } = require('./core/edit');
const { createWsl, systemWsl } = require('./core/wsl');
const shells = require('./core/shells');
const { LocalSession } = require('./core/localshell');
const { createTree } = require('./core/ptree');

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
let processTree = null;
let recovered = Promise.resolve(0);
const operations = new Map();
let nextOperation = 1;
/* What recent moves in the server list changed, so that each can be undone. */
const moves = new Map();
/* Folder sizes and checksums being worked out, by the id the window gave. */
const jobs = new Map();
/* The connections of the server form: one test, and one folder dialog. */
let testing = null;
let browsing = null;
/* The SSH library is large, so it is loaded after the window is on screen. */
const sessions = () => require('./core/session');
const probes = () => require('./core/probe');

const createdAt = process.getCreationTime?.();
const marks = { process: createdAt && createdAt <= STARTED ? createdAt : null, main: STARTED };
const mark = (name) => { marks[name] ??= Date.now(); };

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
function ids(v) {
  if (!Array.isArray(v) || v.length > 20000) throw new Error('Invalid argument');
  return v.map((x) => str(x, 64));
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
    /* A question for the server form belongs to no tab. */
    return send('prompt:show', { id, tabId: tabs.has(tabId) ? tabId : null, kind, data });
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
/* Key files on other computers that the user allowed. Only this process writes the list. */
const allowedKeys = () => [].concat(store.settings().networkKeys || []);
const networkKeys = {
  has: (file) => allowedKeys().includes(file),
  add: (file) => store.setSettings({ networkKeys: [...allowedKeys().filter((p) => p !== file), file] }),
};

function openTab(serverId) {
  const server = store.getServer(str(serverId, 64));
  if (!server) throw new Error('Server not found');
  const id = newId();
  const { Session } = sessions();
  const session = new Session({ server, hostkeys, secrets, wsl, networkKeys, prompt: (kind, data) => prompt(id, kind, data) });
  const queue = new TransferQueue(() => session.sftp(), store.settings().concurrency, { keepDates: () => store.settings().keepDates !== false });
  queue.on('update', (jobs) => send('transfer:update', id, jobs));
  watchQueue(queue, (batch) => announce(batch, server.name), { long: testNotify.after ?? LONG });
  addTab({ id, serverId: server.id, session, queue });
  return { tabId: id, server };
}

/* ---------- notifications ---------- */
/* In the tests they are written down; a packaged program never looks at these variables. */
const testNotify = !app.isPackaged && process.env.DERMAGA_NOTIFY_LOG ? { log: process.env.DERMAGA_NOTIFY_LOG, after: Number(process.env.DERMAGA_NOTIFY_AFTER) || 0 } : {};
/* Kept, so that a click still arrives. */
const shown = new Set();

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/* A long batch of transfers has ended. Said only while the window is not the one in use. */
function announce(batch, serverName) {
  if (!store.settings().notifyTransfers || !win || win.isDestroyed() || win.isFocused()) return;
  const text = notificationText(batch, serverName, { markup: process.platform === 'linux' });
  if (testNotify.log) return void fs.appendFileSync(testNotify.log, `${JSON.stringify(text)}\n`);
  if (!Notification.isSupported()) return;
  const notification = new Notification({ ...text, icon: path.join(__dirname, '..', 'assets', 'icon.png') });
  shown.add(notification);
  notification.on('click', () => { showWindow(); shown.delete(notification); });
  notification.on('close', () => shown.delete(notification));
  notification.show();
}

/* ---------- the server form: test and folder dialog ---------- */
/* The connection the form describes. Only what cleanServer lets through is used. */
function formSession(key, input, secret) {
  const server = cleanServer(obj(input));
  const stored = input.id ? store.getServer(str(input.id, 64)) : null;
  if (stored && (stored.kind || 'ssh') !== (server.kind || 'ssh')) throw new Error('The connection type cannot be changed');
  const extra = secret ? obj(secret) : {};
  const given = { forgetPassword: extra.forgetPassword === true, forgetPassphrase: extra.forgetPassphrase === true };
  for (const k of ['password', 'passphrase']) if (extra[k] !== undefined) given[k] = str(extra[k]);
  return probes().probeSession({ server, given, stored, hostkeys, secrets, wsl, networkKeys, prompt: (kind, data) => prompt(key, kind, data) });
}

/* A tab that is already signed in to the account the form describes. */
function tabFor(input) {
  const server = cleanServer(obj(input));
  const id = input.id ? str(input.id, 64) : '';
  return [...tabs.values()].find((t) => !t.local && t.serverId === id && t.session.status === 'connected' &&
    probes().sameAccount(server, t.session.server) &&
    server.auth === t.session.server.auth && server.keyPath === t.session.server.keyPath);
}

function closeBrowse() {
  if (!browsing) return;
  const { key, session } = browsing;
  browsing = null;
  cancelPrompts(key);
  session?.close();
}

function stopTest() {
  if (!testing) return;
  cancelPrompts(testing.key);
  testing.cancel?.();
}

function registerProbeIpc() {
  handle('server:test', async (requestId, input, secret) => {
    const key = `test:${str(requestId, 64)}`;
    if (testing) throw new Error('A connection test is already running');
    const session = formSession(key, input, secret);
    const running = probes().testConnection(session);
    const mine = { key, cancel: running.cancel };
    testing = mine;
    try {
      return await running.done;
    } finally {
      cancelPrompts(key);
      if (testing === mine) testing = null;
    }
  });
  handle('server:test-cancel', (requestId) => {
    if (testing?.key === `test:${str(requestId, 64)}`) stopTest();
  });

  /* Folders only: names and the path they are in. Uses a connected tab when there is one. */
  const browse = async (mine, dir) => {
    const sftp = await (mine.tab ? mine.tab.session : mine.session).sftp();
    return probes().listFolders(sftp, dir);
  };
  handle('browse:open', async (requestId, input, secret, dir) => {
    const key = `browse:${str(requestId, 64)}`;
    closeBrowse();
    const open = tabFor(input);
    const mine = { key, tab: open, session: open ? null : formSession(key, input, secret) };
    browsing = mine;
    try {
      if (mine.session) await mine.session.signIn();
      const wanted = str(dir);
      try {
        return await browse(mine, wanted);
      } catch (e) {
        if (!wanted || browsing !== mine) throw e;
        return { ...(await browse(mine, '')), missing: true };
      }
    } catch (e) {
      if (browsing === mine) closeBrowse();
      throw e;
    }
  });
  handle('browse:list', (requestId, dir) => {
    if (browsing?.key !== `browse:${str(requestId, 64)}`) throw new Error('This folder list has been closed');
    return browse(browsing, remoteDir(dir));
  });
  handle('browse:close', (requestId) => {
    if (browsing?.key === `browse:${str(requestId, 64)}`) closeBrowse();
  });
}

/* A local tab has nothing to transfer. */
const noTransfers = () => {
  const none = () => { throw new Error('A local terminal has no server files.'); };
  return { busy: () => false, stopAll: async () => {}, cancel: none, retry: none, pause: none, resume: none, pauseAll: () => {}, resumeAll: () => {},
    get: () => null, setConcurrency: () => {}, clearFinished: () => {}, addUploads: none, addDownloads: none };
};

/* ---------- local terminals ---------- */
let shellList = null;

function findShells() {
  const found = shells.findShells({ wsl, runReg: reg }).then((list) => (shellList = list));
  return found;
}
const shellView = ({ id, kind, name }) => ({ id, kind, name });
/* The one chosen in Settings, or else the one used last. */
const defaultShell = (list) => {
  const { defaultShell: chosen, lastShell } = store.settings();
  return list.find((s) => s.id === chosen) || list.find((s) => s.id === lastShell) || list[0];
};

async function listShells() {
  const list = await findShells();
  return { shells: list.map(shellView), default: defaultShell(list)?.id || null };
}

/* The window sends the id of a shell this process found, never a program. */
async function openLocalTab(shellId) {
  let list = shellList;
  if (!list || (shellId !== null && !list.some((s) => s.id === str(shellId, 120)))) list = await findShells();
  const shell = shellId === null ? defaultShell(list) : list.find((s) => s.id === shellId);
  if (!shell) throw new Error('This shell is no longer there.');
  store.setSettings({ lastShell: shell.id });
  processTree ||= createTree();
  const id = newId();
  const session = new LocalSession({ shell, home: app.getPath('home'), tree: processTree });
  addTab({ id, serverId: null, local: shell, session, queue: noTransfers() });
  return { tabId: id, server: { kind: 'local', name: shell.name }, shell: shellView(shell) };
}

function addTab(t) {
  const { id, session } = t;
  t.chunks = [];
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
    if (status === 'closed' || status === 'error') cancelPrompts(id, ['username', 'password', 'passphrase', 'keyboard', 'hostkey', 'network-key', 'wsl-install']);
    send('session:status', id, status, message);
  });
  tabs.set(id, t);
}

/* Programs started in local terminals are ended with them, and waited for. */
const closing = new Set();
const localTabs = () => [...tabs.values()].filter((t) => t.local);
async function localBusy() {
  return (await Promise.all(localTabs().map((t) => t.session.busy()))).some(Boolean);
}

/* Edits that go with a tab: opened from it, or left without a tab and on the same account. */
const ownedBy = (t) => (e) => e.tabId === t.id || (!tabs.has(e.tabId) && !!e.meta.target && sameTarget(e.meta.target, targetOf(t)));

async function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  for (const op of operations.values()) if (op.tabId === id) op.abort.abort();
  for (const job of jobs.values()) if (job.tabId === id) job.abort.abort();
  cancelPrompts(id);
  /* Uploads of edited files need the connection, so they are settled first. */
  await edits.release(ownedBy(t));
  tabs.delete(id);
  await t.queue.stopAll();
  t.session.removeAllListeners();
  if (!t.local) return void t.session.close();
  /* Kept until its processes are gone, so that quitting does not overtake them. */
  closing.add(t.session);
  await t.session.close();
  closing.delete(t.session);
}

/* What can be told at once; programs in local terminals are asked about with localBusy(). */
const isBusy = () => operations.size > 0 || [...tabs.values()].some((t) => t.queue.busy() || (!t.local && (t.session.status === 'connected' || t.session.status === 'connecting')));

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
  /* The window is told which key files are refused; the refusal itself is at import:apply. */
  const items = importers.markDuplicates(parsed.items, store.list().servers)
    .map((item) => (item.keyPath && isNetworkPath(item.keyPath) ? { ...item, networkKey: true } : item));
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
    wsl: !!wsl,
    platform: process.platform,
    settings: store.settings(),
    notices: notices.slice(),
  }));
  /* Asked for after the list is on screen: the first question to the system can be slow. */
  handle('secrets:available', () => secrets.available());
  listen('startup:usable', () => {
    if (marks.usable) return;
    mark('usable');
    setImmediate(sessions);
    scheduleUpdates();
  });
  handle('startup:info', startupInfo);
  handle('app:whats-new', () => shell.openExternal(updates.releaseUrl(app.getVersion())));
  handle('hostkeys:list', () => hostkeys.list());
  /* Only the very entry the window showed: the server and its fingerprint must both match. */
  handle('hostkeys:remove', (server, print) => hostkeys.removeEntry(str(server, 300), str(print, 100)));
  handle('netkeys:list', allowedKeys);
  handle('netkeys:remove', (file) => {
    const wanted = str(file, 4096);
    const all = allowedKeys();
    if (all.includes(wanted)) store.setSettings({ networkKeys: all.filter((p) => p !== wanted) });
  });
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
  handle('servers:remove', (list) => {
    const gone = ids(list);
    store.removeServers(gone);
    for (const id of gone) secrets.remove(id);
  });
  handle('server:favorite', (id, on) => store.setFavorite(str(id, 64), on === true));
  handle('items:move', (items, parentId) => {
    const undo = store.moveItems({ servers: ids(obj(items).servers), folders: ids(items.folders) }, parentId === null ? null : str(parentId, 64));
    const token = newId();
    moves.set(token, undo);
    if (moves.size > 20) moves.delete(moves.keys().next().value);
    return { token, servers: undo.servers.length, folders: undo.folders.length };
  });
  handle('items:undo', (token) => {
    const undo = moves.get(str(token, 64));
    if (!undo) throw new Error('This move can no longer be undone');
    moves.delete(token);
    return store.undoMove(undo);
  });
  handle('server:duplicate', (id) => {
    const source = store.getServer(str(id, 64));
    if (!source) throw new Error('Server not found');
    const copy = store.saveServer({ ...source, id: undefined, name: `${source.name} (copy)`.slice(0, 200) });
    secrets.copy(source.id, copy.id);
    /* The window says which saved secrets went along. */
    return { id: copy.id, ...secrets.has(copy.id) };
  });
  handle('folder:save', (f) => store.saveFolder({
    id: obj(f).id ? str(f.id, 64) : undefined,
    name: f.id && f.name === undefined ? undefined : str(f.name, 200),
    parentId: f.parentId ? str(f.parentId, 64) : null,
    color: f.color === undefined ? undefined : str(f.color, 20),
  }));
  handle('folder:remove', (id) => store.removeFolder(str(id, 64)));
  handle('settings:set', (patch) => {
    const rest = { ...obj(patch) };
    /* Folders and programs are only ever set by this process. */
    for (const k of ['lastDownloadDir', 'lastLocalDir', 'localDirs', 'editor', 'editorPath', 'lastUpdateCheck', 'skippedVersion', 'lastUpdateDir', 'lastShell', 'networkKeys']) delete rest[k];
    const before = store.settings().updatePrereleases;
    const atOnce = store.settings().concurrency;
    const settings = store.setSettings(rest);
    if (settings.concurrency !== atOnce) for (const t of tabs.values()) t.queue.setConcurrency(settings.concurrency);
    if (settings.updatePrereleases !== before) forgetUpdate();
    return settings;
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
  /*
   * filePassword: a string to restore the passwords of a Dermaga file, or null to import without.
   * includeKeys: true when the user allowed the key files and legacy settings of the source.
   */
  handle('import:apply', async (token, indexes, filePassword, includeKeys) => {
    const expired = () => !pendingImport || pendingImport.token !== token;
    if (expired() || !Array.isArray(indexes)) throw new Error('The import preview has expired');
    const pending = pendingImport;
    if (pending.busy) throw new Error('The import is already running');
    const items = [...new Set(indexes)].map((i) => pending.items[i]).filter(Boolean)
      .map((item) => importers.restrictImport(item, includeKeys === true));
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
  /* only: the ids of the servers to export, or nothing for all of them. */
  handle('export:connections', async (includePasswords, filePassword, only) => {
    const data = only === undefined || only === null ? store.list() : exchange.selectServers(store.list(), ids(only));
    if (only && !data.servers.length) throw new Error('None of the chosen servers is still there');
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
  handle('local:shells', listShells);
  handle('session:open-local', openLocalTab);
  handle('session:busy', (id) => { const t = tab(id); return t.local ? t.session.busy() : false; });
  handle('session:connect', (id, cols, rows) => {
    const t = tab(id);
    const server = t.local ? null : store.getServer(t.serverId);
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
  handle('session:cd', (id, dir) => {
    const t = tab(id);
    if (!t.local) return t.session.write(cdCommand(str(dir)));
    /* A folder of this computer, written the way the shell of this tab takes it. */
    return t.session.write(shells.quoteCd(t.local, local.check(str(dir, 32000))));
  });
  handle('session:cwd', (id) => tab(id).session.terminalCwd());

  handle('files:list', async (id, dir, options) => {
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
    const links = options !== undefined && obj(options).links === true;
    const entries = await files.list(sftp, resolved, { links });
    if (tab(id).serverId) store.addRecent(tab(id).serverId, resolved);
    return { path: resolved, entries, links };
  });
  handle('files:mkdir', async (id, dir, name) => files.mkdir(await tab(id).session.sftp(), remoteDir(dir), str(name, 255)));
  handle('files:rename', async (id, dir, from, to) => files.rename(await tab(id).session.sftp(), remoteDir(dir), str(from), str(to, 255)));

  const conflict = (t) => (name, target, info) => prompt(t.id, 'conflict', { name, path: target, info });
  const links = (t, dir) => async (data) => {
    const answer = await prompt(t.id, 'links', { dir, ...data });
    return answer === 'skip' || answer === 'follow' ? answer : null;
  };
  const upload = (t, dir, paths) => t.queue.addUploads(paths, dir, conflict(t), links(t, 'up'));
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
    await t.queue.addDownloads(dir, list, r.filePaths[0], conflict(t), links(t, 'down'));
  });
  /* Between the two panels: the window names entries of folders, never contents. */
  handle('transfer:upload-local', async (id, remote, localDir, list) => {
    await upload(tab(id), remoteDir(remote), local.paths(str(localDir), names(list)));
  });
  handle('transfer:download-local', async (id, remote, list, localDir) => {
    const t = tab(id);
    const target = local.check(str(localDir));
    if (!(await fs.promises.stat(target).catch(() => null))?.isDirectory()) throw new Error('The local folder is no longer there.');
    await t.queue.addDownloads(remoteDir(remote), names(list), target, conflict(t), links(t, 'down'));
  });

  registerBookmarkIpc();
  registerPropertiesIpc();
  registerProbeIpc();
  registerLocalIpc();
  registerUpdateIpc();
  registerEditIpc(conflict);
  listen('transfer:cancel', (id, job) => tab(id).queue.cancel(job));
  listen('transfer:retry', (id, job) => tab(id).queue.retry(job));
  listen('transfer:clear', (id) => tab(id).queue.clearFinished());
  listen('transfer:pause', (id, job) => tab(id).queue.pause(job));
  listen('transfer:resume', (id, job) => tab(id).queue.resume(job));
  listen('transfer:pause-all', (id) => tab(id).queue.pauseAll());
  listen('transfer:resume-all', (id) => tab(id).queue.resumeAll());
  /* The folder a download went to. The window names a transfer, never a path; nothing is opened or run. */
  handle('transfer:reveal', async (id, jobId) => {
    const job = tab(id).queue.get(jobId);
    if (!job || job.dir !== 'down' || !job.dst) throw new Error('Invalid argument');
    for (const target of [job.dst, path.dirname(job.dst)]) {
      if (await fs.promises.lstat(target).catch(() => null)) return shell.showItemInFolder(target);
    }
    throw new Error('The folder is no longer there.');
  });

  listen('prompt:reply', (id, answer) => {
    const p = prompts.get(id);
    if (!p) return;
    prompts.delete(id);
    p.resolve(answer === undefined ? null : answer);
  });
  handle('clipboard:read', () => clipboard.readText());
  listen('clipboard:write', (text) => { if (typeof text === 'string' && text) clipboard.writeText(text); });
}

/* ---------- bookmarks ---------- */
/* Of a server tab when one is named, otherwise of this computer. */
function registerBookmarkIpc() {
  const where = (id, folder) => {
    if (id === null) return { key: '@local', folder: folder === undefined ? undefined : local.check(str(folder, 32000)) };
    const { serverId } = tab(id);
    if (!serverId) throw new Error('Invalid argument');
    return { key: serverId, folder: folder === undefined ? undefined : remoteDir(folder) };
  };
  handle('bookmarks:get', (id) => store.places(where(id).key));
  handle('bookmarks:add', (id, folder) => {
    const at = where(id, str(folder, 32000));
    store.addBookmark(at.key, at.folder);
  });
  /* Not checked as a folder: one that is kept is only ever taken off the list. */
  handle('bookmarks:remove', (id, folder) => store.removeBookmark(where(id).key, str(folder, 32000)));
}

/* ---------- properties: size and checksum on request ---------- */
const PROGRESS_MS = 150;

/*
 * Runs work that can be stopped by the window, by closing its tab, or by quitting. Progress
 * goes to the window a few times a second. Resolves {cancelled: true} when stopped.
 */
async function job(requestId, tabId, work) {
  const id = str(requestId, 64);
  if (jobs.has(id)) throw new Error('Invalid argument');
  const abort = new AbortController();
  jobs.set(id, { tabId, abort });
  let sent = 0;
  const progress = (...data) => {
    if (Date.now() - sent < PROGRESS_MS) return;
    sent = Date.now();
    send('props:progress', id, ...data);
  };
  try {
    return await work(abort.signal, progress);
  } catch (e) {
    if (e.cancelled || abort.signal.aborted) return { cancelled: true };
    throw e;
  } finally {
    jobs.delete(id);
  }
}

function registerPropertiesIpc() {
  const target = (dir, name) => joinRemote(remoteDir(dir), str(name));
  handle('props:info', async (id, dir, name) => {
    const { session } = tab(id);
    return bulk.info(await session.sftp(), target(dir, name));
  });
  handle('props:size', (requestId, id, dir, name) => {
    const t = tab(id);
    const path = target(dir, name);
    return job(requestId, t.id, async (signal, progress) => bulk.folderSize(await t.session.sftp(), path, signal, (total) => progress(total)));
  });
  handle('props:hash', (requestId, id, dir, name) => {
    const t = tab(id);
    const path = target(dir, name);
    return job(requestId, t.id, async (signal, progress) => bulk.remoteHash({
      sftp: await t.session.sftp(),
      exec: (command, s) => t.session.exec(command, s),
      canExec: () => t.session.canExec(),
      signal,
      progress: (done, total) => progress({ done, total }),
    }, path));
  });
  handle('local:info', (dir, name) => local.info(str(dir, 32000), str(name)));
  handle('local:size', (requestId, dir, name) => {
    str(dir, 32000);
    str(name);
    return job(requestId, null, (signal, progress) => local.measure(dir, name, signal, (total) => progress(total)));
  });
  handle('local:hash', (requestId, dir, name) => {
    str(dir, 32000);
    str(name);
    return job(requestId, null, (signal, progress) => local.hash(dir, name, signal, (done, total) => progress({ done, total })));
  });
  listen('props:cancel', (requestId) => jobs.get(str(requestId, 64))?.abort.abort());
}

/* ---------- local computer ---------- */
const START_FOLDER_WAIT = 5000;
const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => { setTimeout(resolve, ms, null).unref(); })]);

function registerLocalIpc() {
  /* The folder to start in: the one last used with this server. */
  const startFolders = (serverId) => {
    const s = store.settings();
    return [serverId && s.localDirs[serverId], s.lastLocalDir, app.getPath('home')].filter(Boolean);
  };
  handle('local:roots', () => local.roots());
  handle('local:list', async (tabId, dir, typed) => {
    const owner = tabId ? tab(str(tabId, 64)) : null;
    const serverId = owner?.serverId || null;
    let listed;
    if (dir === null) {
      /* Beside a local terminal the panel starts where the shell does. */
      const candidates = owner?.local ? [app.getPath('home')] : startFolders(serverId);
      for (const [i, candidate] of candidates.entries()) {
        /* A drive that no longer answers must not leave the panel waiting; home comes last and is waited for. */
        const listing = local.list(candidate).catch(() => null);
        listed = await (i < candidates.length - 1 ? within(listing, START_FOLDER_WAIT) : listing);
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
    launch: (program, file) => editors.launch(spawn, program, file, editorEnv()),
  }));
}

/* ---------- editing and server-side copy and move ---------- */
const editorEnv = () => (process.platform === 'linux' ? shells.cleanEnv(process.env) : undefined);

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
    const own = s.editor === 'custom';
    return { available: Object.keys(found), paths: found, default: s.editor, custom: own ? path.basename(s.editorPath) : '', path: own ? s.editorPath : '' };
  });
  handle('edit:set-default', async (choice) => {
    if (choice === 'choose') {
      const program = await chooseProgram();
      if (program) store.setSettings({ editor: 'custom', editorPath: program });
    } else if (EDITOR_CHOICES.includes(choice)) store.setSettings({ editor: choice });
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
    await editors.launch(spawn, program, edits.file(opened.id), editorEnv());
    return opened;
  });
  handle('edit:list', async () => { await recovered; return { edits: edits.list(), recovered: await recovered }; });
  handle('edit:retry', (id) => { edits.retry(str(id, 64)); });
  handle('edit:stop', (id, discard) => edits.stop(str(id, 64), discard === true));
  handle('edit:show', (id) => shell.showItemInFolder(edits.file(str(id, 64))));
  handle('edit:unsaved', async (tabId) => (await edits.unsaved(ownedBy(tab(str(tabId, 64))))).length);

  /* quiet: milliseconds before work that is usually over at once is shown at all. */
  const operation = async (t, label, work, { quiet = 0 } = {}) => {
    const op = { id: nextOperation++, tabId: t.id, label, detail: '', abort: new AbortController() };
    operations.set(op.id, op);
    const view = (running) => ({ id: op.id, label: op.label, detail: op.detail, server: t.session.server.name, running, cancelling: op.abort.signal.aborted });
    let waiting = quiet > 0;
    const update = () => { if (!waiting) send('ops:update', view(true)); };
    const show = setTimeout(() => { waiting = false; update(); }, quiet);
    if (!quiet) update();
    let sent = 0;
    /* "12 of 340", a few times a second; the last one always. */
    const count = (done, total) => {
      op.detail = `${done} of ${total}`;
      if (done !== total && Date.now() - sent < 100) return;
      sent = Date.now();
      update();
    };
    try {
      const sftp = await t.session.sftp();
      return await work({
        sftp,
        signal: op.abort.signal,
        exec: (command, signal) => t.session.exec(command, signal),
        canExec: () => t.session.canExec(),
        ask: conflict(t),
        progress: (index, total, name) => { op.detail = total > 1 ? `${index + 1} of ${total}: ${name}` : name; update(); },
        count,
      });
    } finally {
      clearTimeout(show);
      operations.delete(op.id);
      send('ops:update', view(false));
    }
  };
  const QUIET = 250;
  handle('files:delete', (id, dir, list) => {
    const t = tab(id);
    remoteDir(dir);
    names(list);
    return operation(t, 'Deleting', (ctx) => bulk.removeMany(ctx.sftp, dir, list, ctx.signal, ctx.count), { quiet: QUIET });
  });
  handle('files:chmod', (id, dir, list, mode, options) => {
    const t = tab(id);
    remoteDir(dir);
    names(list);
    const { recursive, fileMode } = options === undefined ? {} : obj(options);
    const change = { mode, recursive: recursive === true, fileMode: fileMode === undefined ? mode : fileMode };
    if (![change.mode, change.fileMode].every((m) => Number.isInteger(m) && m >= 0 && m <= 0o7777)) throw new Error('Invalid permissions');
    return operation(t, 'Setting permissions', (ctx) => bulk.chmodMany(ctx.sftp, dir, list, change, ctx.signal, ctx.count), { quiet: QUIET });
  });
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

/* ---------- quitting ---------- */
let asking = false;

/* Asks when something would be lost or cut off. True to go on. */
async function mayQuit(question, confirmLabel) {
  const unsaved = (await edits.unsaved()).length;
  const programs = await localBusy();
  if (!unsaved && !isBusy() && !programs) return true;
  const transferring = [...tabs.values()].some((t) => t.queue.busy());
  const lines = [];
  if (unsaved) lines.push(`${unsaved} edited file${unsaved === 1 ? ' is' : 's are'} not uploaded. The local cop${unsaved === 1 ? 'y is' : 'ies are'} kept and offered again next time.`);
  if (transferring) lines.push('File transfers are still running and will be cancelled. All sessions will be disconnected.');
  else if (operations.size) lines.push('Work on files on the server is still running. All sessions will be disconnected.');
  else if ([...tabs.values()].some((t) => !t.local)) lines.push('Open sessions will be disconnected.');
  if (programs) lines.push('Programs are still running in local terminals. They will be ended.');
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: [confirmLabel, 'Cancel'], defaultId: 1, cancelId: 1, message: question, detail: lines.join('\n\n'),
  });
  return response === 0;
}

async function shutDown() {
  await Promise.all([...tabs.keys()].map(closeTab));
  await Promise.all([...closing].map((session) => session.close()));
  await edits.release();
  edits.dispose();
  closeConfirmed = true;
}

/* ---------- updates ---------- */
/* A stand-in server for the tests; a packaged program never looks at these variables. */
const testUpdates = !app.isPackaged && /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(process.env.DERMAGA_UPDATE_TEST || '') ? process.env.DERMAGA_UPDATE_TEST : '';
const UPDATE_DELAY = 2000;
let updater = null;
let found = null;
let installing = false;
/* Counts changes of the release channel, so that an answer for the old one is not used. */
let channel = 0;

function forgetUpdate() {
  channel++;
  if (!installing) found = null;
}

/* Electron's own network stack, which follows the proxy settings of the system. */
function netFetch(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store' });
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    let answer = null;
    signal.addEventListener('abort', () => {
      request.abort();
      answer?.destroy(new Error('Cancelled'));
      reject(new Error('Cancelled'));
    }, { once: true });
    /* Not followed here: the address is checked first. */
    request.on('redirect', (status, _method, location) => {
      resolve({ status, headers: { get: (name) => (name === 'location' ? location : null) }, body: [] });
      request.abort();
    });
    request.on('response', (response) => {
      answer = response;
      /* A late abort must not become an uncaught error. */
      response.on('error', () => {});
      resolve({ status: response.statusCode, headers: { get: (name) => [].concat(response.headers[name] ?? [])[0] ?? null }, body: response });
    });
    request.on('error', () => reject(new Error('GitHub cannot be reached')));
    request.end();
  });
}

function getUpdater() {
  updater ||= updates.createUpdater({
    fetch: netFetch,
    version: app.getVersion(),
    ...(testUpdates ? { api: `${testUpdates}/releases`, downloads: `${testUpdates}/download`, allowed: (url) => String(url).startsWith(`${testUpdates}/`) } : {}),
  });
  return updater;
}

/* Only the Windows installer can be run by the app; elsewhere the release page is opened. */
const installed = () => (process.platform === 'win32' || !!testUpdates) &&
  updates.isInstalled((testUpdates && process.env.DERMAGA_UPDATE_EXE) || process.execPath);
const updateView = () => (found ? { version: found.version, notes: found.notes, installable: !!(found.setup && found.sums && installed()) } : null);

async function checkForUpdate(manual) {
  store.setSettings({ lastUpdateCheck: Date.now() });
  const asked = channel;
  try {
    const release = await getUpdater().check({ prereleases: store.settings().updatePrereleases });
    if (asked !== channel) return checkForUpdate(manual);
    if (!installing) found = release;
  } catch (e) {
    /* Without the button nothing is said: offline is a normal state. */
    return { status: 'error', error: e.message };
  }
  const view = updateView();
  /* The bar is left alone while it is downloading. */
  if (view && !installing && (manual || view.version !== store.settings().skippedVersion)) send('update:available', view);
  return { status: view ? 'available' : 'current', update: view };
}

function checkIfDue() {
  const s = store.settings();
  if (s.updateCheck && updates.due(s.lastUpdateCheck, Date.now())) checkForUpdate(false);
}

/* Once the window is in use, and then hourly in case the program stays open for days. */
function scheduleUpdates() {
  removeOldDownload();
  /* Only a released program looks by itself, not one run from the source. */
  if (!(app.isPackaged && (process.platform === 'win32' || process.platform === 'linux')) && !testUpdates) return;
  setTimeout(checkIfDue, UPDATE_DELAY).unref();
  setInterval(checkIfDue, 60 * 60 * 1000).unref();
}

/* The installer of the last update, once it is no longer running. */
function removeOldDownload() {
  const dir = store.settings().lastUpdateDir;
  if (!dir || path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith(updates.PREFIX)) return;
  fs.promises.rm(dir, { recursive: true, force: true }).then(() => store.setSettings({ lastUpdateDir: '' }), () => {});
}

/* In the tests the installer is only written down. */
function installerSpawn(file, args, options) {
  if (!testUpdates) return spawn(file, args, options);
  fs.writeFileSync(process.env.DERMAGA_UPDATE_LOG, JSON.stringify({ file, args, sha256: require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
  const child = new (require('events').EventEmitter)();
  child.unref = () => {};
  process.nextTick(() => child.emit('spawn'));
  return child;
}

/* Downloads and checks first, so that nothing is closed for a download that fails. */
async function installUpdate() {
  if (!found) throw new Error('No update was found');
  if (installing) return 'busy';
  /* Kept, so that a change of channel meanwhile does not pull it away. */
  const release = found;
  if (!updateView().installable) {
    await shell.openExternal(updates.releaseUrl(found.version));
    return 'opened';
  }
  installing = true;
  let download = null;
  let closing = false;
  try {
    let shown = -1;
    download = await getUpdater().download(release, {
      created: (dir) => store.setSettings({ lastUpdateDir: dir }),
      progress: (done, total) => {
        const percent = Math.floor((done / total) * 100);
        if (percent !== shown) send('update:progress', (shown = percent));
      },
    });
    if (!win || asking) return 'cancelled';
    asking = true;
    try {
      if (!(await mayQuit(`Quit ${app.getName()} and install ${release.version}?`, 'Quit and install'))) return 'cancelled';
      closing = true;
      await shutDown();
    } finally {
      asking = false;
    }
    /* Again, right before it runs: it has waited in a folder while a question was open. */
    if (!(await getUpdater().verify(download))) throw new Error('The installer changed after it was checked, so it was not started');
    await updates.launchInstaller(installerSpawn, download.file);
    download = null;
    app.quit();
    return 'installing';
  } catch (e) {
    if (!closing) throw e;
    /* The sessions are already closed, so say why before the program ends. */
    dialog.showErrorBox('The update was not installed', e.message);
    app.quit();
    return 'failed';
  } finally {
    installing = false;
    await getUpdater().discard(download);
  }
}

function registerUpdateIpc() {
  handle('update:check', () => checkForUpdate(true));
  handle('update:install', installUpdate);
  handle('update:skip', () => { if (found) store.setSettings({ skippedVersion: found.version }); });
}

/* ---------- startup times ---------- */
function startupInfo() {
  const real = (dir) => { try { return fs.realpathSync.native(dir); } catch { return dir; } };
  const folder = (name) => { try { return real(app.getPath(name)); } catch { return ''; } };
  let gpu = {};
  try { gpu = app.getGPUFeatureStatus(); } catch { /* not known yet */ }
  return startup.report({
    marks,
    version: app.getVersion(),
    system: `${os.type()} ${os.release()} ${process.arch}`,
    gpu,
    location: startup.runsFrom(real(process.execPath), { temp: folder('temp'), downloads: folder('downloads') }),
  });
}

/* ---------- window ---------- */
/* Shown at once in its background colour; the page follows. */
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 560,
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
  mark('created');
  if (win.isVisible()) mark('shown');
  else win.once('show', () => mark('shown'));
  win.webContents.once('did-finish-load', () => mark('loaded'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  /* A crashed page loses its tabs, so drop the connections too. */
  win.webContents.on('render-process-gone', () => {
    for (const id of [...tabs.keys()]) closeTab(id);
    stopTest();
    closeBrowse();
    for (const work of jobs.values()) work.abort.abort();
  });
  win.on('close', (e) => {
    if (closeConfirmed || (!isBusy() && !edits.list().length && !closing.size && !localTabs().some((t) => t.session.hasProcesses()))) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    (async () => {
      if (!(await mayQuit(`Quit ${app.getName()}?`, 'Quit'))) return;
      await shutDown();
      win.close();
    })().finally(() => { asking = false; });
  });
  win.on('closed', () => { win = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.lumiera.dermaga');
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    mark('ready');
    Menu.setApplicationMenu(null);
    /* The spell checker would download dictionaries from the internet. */
    electronSession.defaultSession.setSpellCheckerEnabled(false);
    if (process.platform !== 'darwin') electronSession.defaultSession.setSpellCheckerLanguages([]);
    electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    /* The window comes first: reading the settings can wait on a slow or network disk. */
    createWindow();
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    /* The Linux "basic_text" backend is not real encryption, so treat it as unavailable. */
    const cipher = {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable() &&
        !(process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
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
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  });
  app.on('window-all-closed', () => app.quit());
  /* Whatever way the program ends, no shell of a local terminal stays behind. */
  app.on('will-quit', () => {
    for (const session of [...localTabs().map((t) => t.session), ...closing]) session.endNow();
  });
}
