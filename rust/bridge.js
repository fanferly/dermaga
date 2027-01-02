// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * window.dermaga for the Rust version: the same names, arguments and answers as src/preload.js,
 * so that the page of the Electron app runs unchanged. scripts/bridge.test.js compares the two.
 */
(() => {
  const { invoke, Channel } = window.__TAURI__.core;
  const listeners = new Map();
  const hear = (channel, args) => { for (const callback of listeners.get(channel) || []) callback(...args); };

  /* One channel for everything the program says, so that the order is kept. */
  const sink = new Channel();
  sink.onmessage = (message) => {
    if (message instanceof ArrayBuffer) {
      /* Terminal output: the length of the tab id, the id, the bytes. */
      const bytes = new Uint8Array(message);
      const end = 1 + bytes[0];
      return hear('session:data', [new TextDecoder().decode(bytes.subarray(1, end)), bytes.subarray(end)]);
    }
    return hear(message.c, message.a);
  };
  const ready = invoke('subscribe', { sink });

  /* Drops that wait for their outcome. */
  const drops = new Map();
  let lastDrop = 0;
  listeners.set('drop:done', [(id, error) => {
    const waiting = drops.get(id);
    drops.delete(id);
    if (!waiting) return;
    if (error) waiting.reject(new Error(error));
    else waiting.resolve();
  }]);

  const call = (channel) => (...args) => ready
    .then(() => invoke('ipc', { channel, args }))
    .catch((e) => { throw new Error(String(e)); });
  /* Nothing comes back; the calls arrive in the order they were made. */
  const send = (channel) => (...args) => { ready.then(() => invoke('ipc_send', { channel, args })).catch(() => {}); };
  const listen = (channel) => (callback) => {
    if (!listeners.has(channel)) listeners.set(channel, []);
    listeners.get(channel).push(callback);
  };

  window.dermaga = Object.freeze({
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
    hostKeys: call('hostkeys:list'),
    removeHostKey: call('hostkeys:remove'),
    networkKeys: call('netkeys:list'),
    removeNetworkKey: call('netkeys:remove'),
    openChangelog: call('about:changelog'),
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
    /*
     * The File objects of a real drop go to the program, which asks the system for their paths:
     * the page cannot name a file of this computer.
     */
    uploadDropped: (tabId, remoteDir, files) => new Promise((resolve, reject) => {
      const webview = window.chrome?.webview;
      if (!webview?.postMessageWithAdditionalObjects) return reject(new Error('Not available in this version yet'));
      const id = ++lastDrop;
      drops.set(id, { resolve, reject });
      try {
        webview.postMessageWithAdditionalObjects({ dermagaDrop: { id, tabId, dir: remoteDir } }, Array.from(files));
      } catch {
        /* WebView2 refuses a file the page made itself before anything is sent. */
        drops.delete(id);
        reject(new Error('Only files and folders from this computer can be dropped here.'));
      }
    }),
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
    copyFiles: call('transfer:copy'),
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
    onSystem: listen('session:system'),
    onData: listen('session:data'),
    onTransfers: listen('transfer:update'),
    onPrompt: listen('prompt:show'),
    onPromptCancel: listen('prompt:cancel'),
    onNotice: listen('app:notice'),

    /* Only in this version: the connections of the Electron version on this computer. */
    importDermaga: call('import:dermaga'),
  });

  /* Like the Electron window, which has no menu of its own: no browser menu, reload or print. */
  addEventListener('contextmenu', (e) => e.preventDefault());
  addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if (['f3', 'f5', 'f7'].includes(key) || (e.ctrlKey && !e.altKey && ['r', 'p', 'f', 'g', 'j', 'u'].includes(key))) e.preventDefault();
  });
})();
