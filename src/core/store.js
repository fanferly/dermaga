// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/* A damaged file is copied aside and reported, never silently overwritten. */
function readJson(file, fallback, isValid, notify) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isValid(value)) throw new Error('unexpected structure');
    return value;
  } catch {
    const backup = `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, backup);
    if (notify) notify(`${path.basename(file)} was damaged and could not be read. A copy was saved as ${path.basename(backup)} and the app started with an empty one.`);
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

const newId = () => crypto.randomBytes(9).toString('base64url');

function text(v, max, label, required) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw new Error(`${label} must be text`);
  v = v.trim();
  if (required && !v) throw new Error(`${label} is required`);
  if (v.length > max) throw new Error(`${label} is too long`);
  return v;
}

/* The colours a group can have; the window holds what they look like. */
const COLORS = ['orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
const cleanColor = (v) => (COLORS.includes(v) ? v : '');

/* A distribution name goes to wsl.exe as one argument; it must never look like an option. */
const isDistroName = (v) => typeof v === 'string' && v.length <= 100 && /^[\p{L}\p{N}_](?:[\p{L}\p{N} ._()+-]*[\p{L}\p{N}._()+-])?$/u.test(v);
/* Also used as a pattern by sshd (AllowUsers), so no wildcards. */
const isWslUser = (v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,31}\$?$/.test(v);

function cleanWsl(input) {
  const distro = text(input.distro, 100, 'Distribution', true);
  if (!isDistroName(distro)) throw new Error('Distribution name is not valid');
  const username = text(input.username, 33, 'User name');
  if (username && !isWslUser(username)) throw new Error('User name is not valid');
  return {
    kind: 'wsl',
    distro,
    name: text(input.name, 200, 'Name') || distro,
    folderId: typeof input.folderId === 'string' && input.folderId ? input.folderId : null,
    username,
    startDir: text(input.startDir, 2000, 'Start folder'),
    /* Only written when on, so records without it stay as they were. */
    ...(input.startInTerminal === true ? { startInTerminal: true } : {}),
    note: text(input.note, 2000, 'Note'),
  };
}

function cleanServer(input) {
  if (!isObject(input)) throw new Error('Invalid server');
  if (input.kind === 'wsl') return cleanWsl(input);
  if (input.kind !== undefined && input.kind !== 'ssh') throw new Error('Unknown connection type');
  const host = text(input.host, 255, 'Host', true);
  if (/[\s\x00-\x1f]/.test(host) || host.startsWith('-')) throw new Error('Host is not valid');
  const port = Number(input.port === undefined || input.port === '' ? 22 : input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535');
  const username = text(input.username, 200, 'User name');
  if (/[\x00-\x1f]/.test(username)) throw new Error('User name is not valid');
  const auth = input.auth === undefined ? 'password' : input.auth;
  if (!['password', 'key', 'ask'].includes(auth)) throw new Error('Unknown authentication type');
  const keyPath = text(input.keyPath, 1000, 'Key file');
  if (auth === 'key' && !keyPath) throw new Error('Key file is required');
  return {
    name: text(input.name, 200, 'Name') || host,
    folderId: typeof input.folderId === 'string' && input.folderId ? input.folderId : null,
    host,
    port,
    username,
    auth,
    keyPath,
    startDir: text(input.startDir, 2000, 'Start folder'),
    ...(input.startInTerminal === true ? { startInTerminal: true } : {}),
    legacyAlgorithms: input.legacyAlgorithms === true,
    note: text(input.note, 2000, 'Note'),
  };
}

/* The columns a file panel can show beside the name, in their order. */
const COLUMNS = { remote: ['size', 'type', 'mtime', 'mode', 'owner', 'group', 'link'], local: ['size', 'type', 'mtime'] };
function cleanColumns(input) {
  const out = {};
  for (const [side, ids] of Object.entries(COLUMNS)) {
    const chosen = isObject(input) && isObject(input[side]) ? input[side] : null;
    if (!chosen) continue;
    const widths = {};
    for (const id of ids) {
      const w = chosen.widths?.[id];
      if (Number.isFinite(w)) widths[id] = Math.min(600, Math.max(40, Math.round(w)));
    }
    out[side] = { ...(Array.isArray(chosen.shown) ? { shown: ids.filter((id) => chosen.shown.includes(id)) } : {}), widths };
  }
  return out;
}

/* Folders kept for quick return, per server and for this computer ("@local"). */
const MAX_BOOKMARKS = 50;
const MAX_ALL_BOOKMARKS = 200;
const MAX_RECENT = 5;
const isKeptPath = (p) => typeof p === 'string' && p !== '' && p.length <= 4096 && !p.includes('\0');
function cleanPlaces(input, max) {
  const out = {};
  if (!isObject(input)) return out;
  for (const [key, list] of Object.entries(input)) {
    if (!/^(@local|[A-Za-z0-9_-]{1,64})$/.test(key) || key === '__proto__' || !Array.isArray(list)) continue;
    const paths = [...new Set(list.filter(isKeptPath))].slice(0, max);
    if (paths.length) out[key] = paths;
  }
  return out;
}

const EDITOR_CHOICES = ['auto', 'notepad++', 'notepad', 'gedit', 'gnome-text-editor', 'kate', 'mousepad', 'code', 'custom'];
const DEFAULT_SETTINGS = { fontSize: 14, sidebarWidth: 260, panelWidth: 380, panelOpen: true, showHidden: false, followTerminal: true, lastDownloadDir: '',
  localOpen: false, localShowHidden: false, localSplit: 0.5, termHeight: 260, lastLocalDir: '', localDirs: {}, editor: 'auto', editorPath: '',
  sidebarCollapsed: false, updateCheck: true, lastUpdateCheck: 0, skippedVersion: '', lastUpdateDir: '',
  lastShell: '', pinLocal: false, updatePrereleases: true, networkKeys: [], columns: {}, keepDates: true, bookmarks: {}, recent: {},
  splitDirection: 'row', concurrency: 2, notifyTransfers: true, activityHeight: 176,
  tabColors: true, defaultShell: '', welcome: true, altTabs: true };

function createStore(dir, notify) {
  const serversFile = path.join(dir, 'servers.json');
  const settingsFile = path.join(dir, 'settings.json');
  const data = readJson(serversFile, { version: 1, folders: [], servers: [] },
    (v) => isObject(v) && Array.isArray(v.folders) && Array.isArray(v.servers) && v.folders.every(isObject) && v.servers.every(isObject), notify);
  const settings = { ...DEFAULT_SETTINGS, ...readJson(settingsFile, {}, isObject, notify) };
  if (![1, 2, 3, 4].includes(settings.concurrency)) settings.concurrency = DEFAULT_SETTINGS.concurrency;
  settings.columns = cleanColumns(settings.columns);
  settings.bookmarks = cleanPlaces(settings.bookmarks, MAX_BOOKMARKS);
  settings.recent = cleanPlaces(settings.recent, MAX_RECENT);
  const writeSettings = () => writeJson(settingsFile, settings);
  const kept = (map, key) => (Object.hasOwn(map, key) ? map[key] : []);
  /* What was kept for a server goes with it. */
  const forget = (ids) => {
    if (!ids.some((id) => Object.hasOwn(settings.bookmarks, id) || Object.hasOwn(settings.recent, id))) return;
    for (const id of ids) { delete settings.bookmarks[id]; delete settings.recent[id]; }
    writeSettings();
  };
  const save = () => writeJson(serversFile, data);
  const folderExists = (id) => data.folders.some((f) => f.id === id);
  const getServer = (id) => data.servers.find((s) => s.id === id);
  const getFolder = (id) => data.folders.find((f) => f.id === id);
  /* Where an entry is, with a parent that no longer exists counted as none. */
  const parentOf = (item, key) => (item[key] && folderExists(item[key]) ? item[key] : null);
  /* Is `id` the folder `ancestor` or somewhere inside it? */
  const inside = (id, ancestor) => {
    const seen = new Set();
    for (let f = getFolder(id); f && !seen.has(f.id); f = getFolder(f.parentId)) {
      if (f.id === ancestor) return true;
      seen.add(f.id);
    }
    return false;
  };
  /*
   * Finds or creates the folder at a path of names; returns its id. colors maps the JSON of a
   * path to a colour, which only a folder made here gets.
   */
  const folderAt = (names, colors = new Map()) => {
    let parentId = null;
    for (const [i, name] of names.entries()) {
      const label = String(name).trim().slice(0, 100) || 'Folder';
      let f = data.folders.find((x) => x.name === label && (x.parentId || null) === parentId);
      if (!f) {
        f = { id: newId(), name: label, parentId };
        const color = cleanColor(colors.get(JSON.stringify(names.slice(0, i + 1))));
        if (color) f.color = color;
        data.folders.push(f);
      }
      parentId = f.id;
    }
    return parentId;
  };

  return {
    list: () => structuredClone({ folders: data.folders, servers: data.servers }),
    getServer: (id) => { const s = getServer(id); return s ? { ...s } : null; },
    saveServer(input) {
      const clean = cleanServer(input);
      if (clean.folderId && !folderExists(clean.folderId)) clean.folderId = null;
      let server = input.id ? getServer(input.id) : null;
      if (input.id && !server) throw new Error('Server not found');
      if (server && server.kind !== clean.kind) throw new Error('The connection type cannot be changed');
      if (server) delete server.startInTerminal;
      if (server) Object.assign(server, clean);
      else { server = { id: newId(), ...clean }; data.servers.push(server); }
      save();
      return { ...server };
    },
    removeServer(id) {
      data.servers = data.servers.filter((s) => s.id !== id);
      save();
      forget([id]);
    },
    removeServers(ids) {
      const gone = new Set(ids);
      data.servers = data.servers.filter((s) => !gone.has(s.id));
      save();
      forget([...gone]);
    },
    setFavorite(id, on) {
      const s = getServer(id);
      if (!s) throw new Error('Server not found');
      if (on === true) s.favorite = true;
      else delete s.favorite;
      save();
    },
    /* A group. On an existing one, only what is given changes. */
    saveFolder({ id, name, parentId, color }) {
      if (id) {
        const f = getFolder(id);
        if (!f) throw new Error('Group not found');
        if (name !== undefined) f.name = text(name, 100, 'Group name', true);
        if (color !== undefined) f.color = cleanColor(color);
        save();
        return { ...f };
      }
      const f = { id: newId(), name: text(name, 100, 'Group name', true), parentId: parentId && folderExists(parentId) ? parentId : null };
      if (cleanColor(color)) f.color = color;
      data.folders.push(f);
      save();
      return { ...f };
    },
    /* Contents move up one level, so removing a folder never removes servers. */
    removeFolder(id) {
      const f = data.folders.find((x) => x.id === id);
      if (!f) return;
      const parent = f.parentId || null;
      data.folders = data.folders.filter((x) => x.id !== id);
      for (const x of data.folders) if (x.parentId === id) x.parentId = parent;
      for (const s of data.servers) if (s.folderId === id) s.folderId = parent;
      save();
    },
    /*
     * Moves servers and groups into a group, or out of all groups (parentId null). Nothing
     * moves unless everything can. Returns what is needed to put it back.
     */
    moveItems({ servers = [], folders = [] }, parentId = null) {
      if (parentId !== null && !folderExists(parentId)) throw new Error('Group not found');
      const groups = [...new Set(folders)].map(getFolder);
      const items = [...new Set(servers)].map(getServer);
      if (groups.some((f) => !f) || items.some((s) => !s)) throw new Error('Something to move is no longer there');
      if (groups.some((f) => parentId !== null && inside(parentId, f.id))) throw new Error('A group cannot be moved into itself');
      /* What is inside a moved group goes along with it. */
      const carried = (id) => !!id && groups.some((f) => inside(id, f.id));
      const undo = { parentId, servers: [], folders: [] };
      for (const f of groups) {
        const from = parentOf(f, 'parentId');
        if (from === parentId || carried(from)) continue;
        undo.folders.push({ id: f.id, from });
      }
      for (const s of items) {
        const from = parentOf(s, 'folderId');
        if (from === parentId || carried(from)) continue;
        undo.servers.push({ id: s.id, from });
      }
      for (const { id } of undo.folders) getFolder(id).parentId = parentId;
      for (const { id } of undo.servers) getServer(id).folderId = parentId;
      save();
      return undo;
    },
    /*
     * Puts back what moveItems moved. Whatever was deleted or moved again since, or had its
     * old group deleted, stays where it is. Returns how many entries went back.
     */
    undoMove(undo) {
      let count = 0;
      const back = (item, key, from) => {
        if (!item || parentOf(item, key) !== undo.parentId || (from !== null && !folderExists(from))) return false;
        item[key] = from;
        count++;
        return true;
      };
      /* One group may only fit after another is back, and none may end up inside itself. */
      let waiting = undo.folders;
      for (let moved = true; moved;) {
        moved = false;
        waiting = waiting.filter(({ id, from }) => {
          if (from !== null && inside(from, id)) return true;
          if (back(getFolder(id), 'parentId', from)) moved = true;
          return false;
        });
      }
      for (const { id, from } of undo.servers) back(getServer(id), 'folderId', from);
      save();
      return count;
    },
    ensureFolder(names, colors) {
      const id = folderAt(names, colors);
      save();
      return id;
    },
    /* items: [{folderPath:[names], ...server fields}] */
    importServers(items, onAdded, colors) {
      const added = [];
      for (const item of items) {
        let clean;
        try { clean = cleanServer(item); } catch { continue; }
        const server = { id: newId(), ...clean, folderId: folderAt(item.folderPath || [], colors) };
        data.servers.push(server);
        added.push(server.id);
      }
      save();
      if (onAdded) {
        let next = 0;
        for (const item of items) {
          try { cleanServer(item); } catch { continue; }
          onAdded(item, added[next++]);
        }
      }
      return added;
    },
    places: (key) => ({ bookmarks: [...kept(settings.bookmarks, key)], recent: [...kept(settings.recent, key)] }),
    addBookmark(key, folder) {
      const list = kept(settings.bookmarks, key);
      if (!isKeptPath(folder)) throw new Error('This folder cannot be bookmarked');
      if (list.includes(folder)) return;
      const all = Object.values(settings.bookmarks).reduce((sum, l) => sum + l.length, 0);
      if (list.length >= MAX_BOOKMARKS || all >= MAX_ALL_BOOKMARKS) throw new Error('There is no room for more bookmarks. Remove some first.');
      settings.bookmarks = { ...settings.bookmarks, [key]: [...list, folder] };
      writeSettings();
    },
    removeBookmark(key, folder) {
      const list = kept(settings.bookmarks, key).filter((p) => p !== folder);
      settings.bookmarks = { ...settings.bookmarks, [key]: list };
      if (!list.length) delete settings.bookmarks[key];
      writeSettings();
    },
    addRecent(key, folder) {
      const list = kept(settings.recent, key);
      if (!isKeptPath(folder) || list[0] === folder) return;
      settings.recent = { ...settings.recent, [key]: [folder, ...list.filter((p) => p !== folder)].slice(0, MAX_RECENT) };
      writeSettings();
    },
    settings: () => ({ ...settings }),
    setSettings(patch) {
      const num = (k, min, max) => {
        if (Number.isFinite(patch[k])) settings[k] = Math.min(max, Math.max(min, Math.round(patch[k])));
      };
      num('fontSize', 9, 28);
      num('sidebarWidth', 160, 480);
      num('panelWidth', 280, 900);
      num('termHeight', 0, 4000);
      num('concurrency', 1, 4);
      num('activityHeight', 100, 2000);
      if (Number.isFinite(patch.localSplit)) settings.localSplit = Math.min(0.75, Math.max(0.25, patch.localSplit));
      for (const k of ['panelOpen', 'showHidden', 'followTerminal', 'localOpen', 'localShowHidden', 'sidebarCollapsed', 'updateCheck', 'updatePrereleases', 'pinLocal', 'keepDates', 'notifyTransfers', 'tabColors', 'welcome', 'altTabs']) if (typeof patch[k] === 'boolean') settings[k] = patch[k];
      if (Number.isFinite(patch.lastUpdateCheck)) settings.lastUpdateCheck = patch.lastUpdateCheck;
      for (const k of ['lastDownloadDir', 'lastLocalDir', 'editorPath', 'skippedVersion', 'lastUpdateDir', 'lastShell']) if (typeof patch[k] === 'string') settings[k] = patch[k];
      if (typeof patch.defaultShell === 'string' && patch.defaultShell.length <= 120) settings.defaultShell = patch.defaultShell;
      if (EDITOR_CHOICES.includes(patch.editor)) settings.editor = patch.editor;
      if (patch.splitDirection === 'row' || patch.splitDirection === 'col') settings.splitDirection = patch.splitDirection;
      /* Key files on other computers that the user allowed, each by its exact path. */
      if (Array.isArray(patch.networkKeys)) settings.networkKeys = patch.networkKeys.filter((p) => typeof p === 'string').slice(-200);
      if (isObject(patch.columns)) settings.columns = cleanColumns({ ...settings.columns, ...patch.columns });
      if (isObject(patch.localDirs)) settings.localDirs = { ...patch.localDirs };
      writeJson(settingsFile, settings);
      return { ...settings };
    },
  };
}

module.exports = { COLUMNS, COLORS, cleanColor, EDITOR_CHOICES, readJson, writeJson, createStore, cleanServer, isObject, newId, isDistroName, isWslUser };
