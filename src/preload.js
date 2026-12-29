// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
const call = (channel) => (...args) => invoke(channel, ...args);
const send = (channel) => (...args) => ipcRenderer.send(channel, ...args);
const listen = (channel) => (callback) => { ipcRenderer.on(channel, (_e, ...args) => callback(...args)); };

contextBridge.exposeInMainWorld('dermaga', {
  info: call('app:info'),
  listServers: call('servers:list'),
  saveServer: call('server:save'),
  removeServer: call('server:remove'),
  duplicateServer: call('server:duplicate'),
  removeServers: call('servers:remove'),
  setFavorite: call('server:favorite'),
  moveItems: call('items:move'),
  undoMove: call('items:undo'),
  testServer: call('server:test'),
  stopServerTest: call('server:test-cancel'),
  browseOpen: call('browse:open'),
  browseList: call('browse:list'),
  browseClose: call('browse:close'),
  saveFolder: call('folder:save'),
  removeFolder: call('folder:remove'),
  setSettings: call('settings:set'),
  secretsAvailable: call('secrets:available'),
  startupUsable: send('startup:usable'),
  startupInfo: call('startup:info'),
  whatsNew: call('app:whats-new'),
  hostKeys: call('hostkeys:list'),
  removeHostKey: call('hostkeys:remove'),
  networkKeys: call('netkeys:list'),
  removeNetworkKey: call('netkeys:remove'),
  checkForUpdate: call('update:check'),
  installUpdate: call('update:install'),
  skipUpdate: call('update:skip'),
  onUpdate: listen('update:available'),
  onUpdateProgress: listen('update:progress'),
  chooseKeyFile: call('dialog:keyfile'),
  importPutty: call('import:putty'),
  importMtputty: call('import:mtputty'),
  importFile: call('import:file'),
  importWsl: call('import:wsl'),
  importApply: call('import:apply'),
  exportConnections: call('export:connections'),

  openSession: call('session:open'),
  connect: call('session:connect'),
  localShells: call('local:shells'),
  openLocalTerminal: call('session:open-local'),
  terminalBusy: call('session:busy'),
  closeSession: call('session:close'),
  input: send('session:input'),
  inputBinary: send('session:binary'),
  resize: send('session:resize'),
  ack: send('session:ack'),
  cd: call('session:cd'),
  terminalCwd: call('session:cwd'),

  listFiles: call('files:list'),
  makeFolder: call('files:mkdir'),
  renameFile: call('files:rename'),
  deleteFiles: call('files:delete'),
  chmodFiles: call('files:chmod'),

  bookmarks: call('bookmarks:get'),
  addBookmark: call('bookmarks:add'),
  removeBookmark: call('bookmarks:remove'),
  fileInfo: call('props:info'),
  folderSize: call('props:size'),
  fileHash: call('props:hash'),
  localInfo: call('local:info'),
  localSize: call('local:size'),
  localHash: call('local:hash'),
  stopJob: send('props:cancel'),
  onJobProgress: listen('props:progress'),

  uploadDialog: call('transfer:upload-dialog'),
  /* Paths come only from real dropped File objects; the page cannot name a local path. */
  uploadDropped(tabId, remoteDir, files) {
    const paths = Array.from(files, (f) => webUtils.getPathForFile(f)).filter(Boolean);
    if (!paths.length) return Promise.reject(new Error('Only files and folders from this computer can be dropped here.'));
    return invoke('transfer:upload-paths', tabId, remoteDir, paths);
  },
  download: call('transfer:download'),
  cancelTransfer: send('transfer:cancel'),
  retryTransfer: send('transfer:retry'),
  clearTransfers: send('transfer:clear'),
  pauseTransfer: send('transfer:pause'),
  resumeTransfer: send('transfer:resume'),
  pauseTransfers: send('transfer:pause-all'),
  resumeTransfers: send('transfer:resume-all'),
  revealTransfer: call('transfer:reveal'),

  uploadLocal: call('transfer:upload-local'),
  downloadLocal: call('transfer:download-local'),
  localRoots: call('local:roots'),
  listLocal: call('local:list'),
  makeLocalFolder: call('local:mkdir'),
  renameLocal: call('local:rename'),
  trashLocal: call('local:trash'),
  revealLocal: call('local:reveal'),
  editLocal: call('local:edit'),

  editors: call('edit:editors'),
  setDefaultEditor: call('edit:set-default'),
  editFile: call('edit:open'),
  listEdits: call('edit:list'),
  retryEdit: call('edit:retry'),
  stopEdit: call('edit:stop'),
  showEdit: call('edit:show'),
  unsavedEdits: call('edit:unsaved'),
  duplicateFiles: call('ops:duplicate'),
  moveFiles: call('ops:move'),
  cancelOperation: send('ops:cancel'),
  onEdits: listen('edit:update'),
  onOperation: listen('ops:update'),

  promptReply: send('prompt:reply'),
  readClipboard: call('clipboard:read'),
  writeClipboard: send('clipboard:write'),

  onStatus: listen('session:status'),
  onData: listen('session:data'),
  onTransfers: listen('transfer:update'),
  onPrompt: listen('prompt:show'),
  onPromptCancel: listen('prompt:cancel'),
  onNotice: listen('app:notice'),
});
