// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The "This PC" panel. Each tab keeps its own folder; main remembers it per server. */
const Local = (() => {
  let tab = null;
  let list = null;
  let roots = null;
  /* The panel also works with no session open. */
  const alone = {};
  const state = () => ((tab || alone).local ||= newListState({ parent: null }));
  const isDir = isDirEntry;
  const sepOf = (path) => (path.includes('\\') ? '\\' : '/');
  const join = (dir, name) => (dir.endsWith(sepOf(dir)) ? dir + name : `${dir}${sepOf(dir)}${name}`);

  function show(next) {
    if (list && App.localMode()) state().scroll = $('#locallist').scrollTop;
    if (next !== tab) delete $('#local-path').dataset.typing;
    tab = next;
    if (!App.localMode()) return;
    if (state().loaded) list.arrange(state());
    render();
    $('#locallist').scrollTop = state().scroll;
    ensureLoaded();
  }

  async function ensureLoaded() {
    if (!App.localMode()) return;
    const s = state();
    /* The folder comes first: asking every drive letter can take a while on some computers. */
    if (!s.loaded && !s.loading && !s.error) await load(tab, null);
    if (!roots) {
      roots = await api.localRoots().catch((e) => { toast(e.message); return null; });
      renderPlaces();
    }
  }

  async function load(owner, path, { keep, typed } = {}) {
    const s = (owner || alone).local;
    const request = ++s.request;
    const shown = () => s === state() && App.localMode();
    s.loading = true;
    s.error = '';
    if (shown()) list.renderMessage();
    try {
      const result = await api.listLocal(owner?.id || null, path, !!typed);
      if (request !== s.request) return;
      const same = result.path === s.path;
      Object.assign(s, { path: result.path, parent: result.parent, entries: result.entries, loaded: true });
      if (!same || !keep) { s.selected.clear(); s.cursor = 0; s.anchor = 0; }
      list.arrange(s);
      if (shown()) {
        render();
        if (!same) $('#locallist').scrollTop = 0;
      }
    } catch (e) {
      if (request !== s.request) return;
      if (s.loaded) toast(e.message);
      else s.error = e.message;
      if (shown()) render();
    } finally {
      if (request === s.request) { s.loading = false; if (shown()) list.renderMessage(); }
    }
  }

  const go = (path, options) => { state(); load(tab, path, options); };

  const listingKey = (entries) => entries.map((e) => [e.name, e.type, e.size, e.mtime, !!e.targetDir, !!e.broken, e.hidden].join('\0')).sort().join('\n');

  /*
   * The window is active again, for example after saving in an editor. Only the rows are
   * redrawn, and only when something changed: selection, scroll and a half-typed path stay.
   */
  async function refreshOnFocus() {
    if (!App.localMode()) return;
    const s = state();
    if (!s.loaded || s.loading) return;
    const request = ++s.request;
    const result = await api.listLocal(tab?.id || null, s.path, false).catch(() => null);
    if (!result || request !== s.request || listingKey(result.entries) === listingKey(s.entries)) return;
    s.entries = result.entries;
    list.arrange(s);
    if (s === state() && App.localMode()) list.render();
  }
  const refresh = () => { if (App.localMode()) load(tab, state().path, { keep: true }); };

  function renderPlaces() {
    const select = $('#local-drive');
    select.replaceChildren(...(roots?.drives || []).map((d) => el('option', { value: d, text: d.replace(/\\$/, '') })));
    syncDrive();
  }

  function placesMenu(button) {
    const box = button.getBoundingClientRect();
    popupMenu(box.left, box.bottom + 4, (roots?.places || []).map((p) => ({ label: p.name, run: () => go(p.path) })));
  }

  function syncDrive() {
    const path = state().path || '';
    const select = $('#local-drive');
    select.value = [...select.options].map((o) => o.value).find((d) => path.toUpperCase().startsWith(d.toUpperCase())) || '';
  }

  function render() {
    const s = state();
    showPath($('#local-path'), s.loaded ? s.path : '');
    for (const b of document.querySelectorAll('#localpanel [data-local]')) {
      const act = b.dataset.local;
      b.disabled = act === 'hidden' || act === 'refresh' ? false : !s.loaded || (act === 'up' && !s.parent);
    }
    $('[data-local=hidden]').setAttribute('aria-pressed', String(!!App.settings.localShowHidden));
    syncDrive();
    crumbs(s.loaded ? s.path : null);
    list.render();
  }

  function crumbs(path) {
    if (!path) return renderCrumbs($('#local-crumbs'), [], go);
    const sep = sepOf(path);
    const root = /^\\\\[^\\]+\\[^\\]+\\?|^[A-Za-z]:\\|^\//.exec(path)?.[0] || '';
    const parts = path.slice(root.length).split(sep).filter(Boolean);
    let at = root;
    const nodes = [{ label: root, path: root }, ...parts.map((label) => ({ label, path: (at = join(at, label)) }))];
    return renderCrumbs($('#local-crumbs'), nodes, go);
  }

  const status = () => {
    const s = state();
    if (s.error) return { text: `⚠ ${s.error}`, error: true };
    if (s.loading) return { text: 'Loading…' };
    return null;
  };

  async function act(action) {
    if (action === 'hidden') {
      await App.save({ localShowHidden: !App.settings.localShowHidden });
      if (state().loaded) list.arrange(state());
      return render();
    }
    const s = state();
    if (action === 'refresh') { s.error = ''; return load(tab, s.path, { keep: true }); }
    if (!s.loaded) return undefined;
    const dir = s.path;
    const owner = tab;
    const items = list.selection();
    const names = items.map((e) => e.name);
    const after = (promise) => guard(promise).then(() => { if (s.path === dir) load(owner, dir, { keep: true }); });
    switch (action) {
      case 'up': return s.parent ? go(s.parent) : undefined;
      case 'mkdir': {
        const name = await askText('New folder on this PC', 'Folder name', '', 'Create');
        return name ? after(api.makeLocalFolder(dir, name)) : undefined;
      }
      case 'rename': {
        if (items.length !== 1) return toast('Select one item to rename.', 'info');
        const name = await askText('Rename', 'New name', items[0].name, 'Rename');
        return name && name !== items[0].name ? after(api.renameLocal(dir, items[0].name, name)) : undefined;
      }
      case 'delete': {
        if (!names.length) return toast('Select the files or folders to delete first.', 'info');
        const shownNames = names.slice(0, 10);
        const ok = await confirmBox(`Move ${names.length} item${names.length === 1 ? '' : 's'} to the Recycle Bin?`,
          [el('ul', { class: 'names' }, shownNames.map((n) => el('li', { text: n })), names.length > shownNames.length ? el('li', { text: `… and ${names.length - shownNames.length} more` }) : null)],
          'Move to Recycle Bin', true);
        return ok ? after(api.trashLocal(dir, names)) : undefined;
      }
      case 'reveal': return guard(api.revealLocal(dir, names.length === 1 ? names[0] : null));
      case 'upload': return Files.uploadFrom(dir, names);
      case 'edit': return items.length === 1 && !isDir(items[0]) ? edit(items[0], 'default') : undefined;
      default: return undefined;
    }
  }

  const editing = new Set();
  async function edit(entry, choice) {
    if (isDir(entry)) return;
    const dir = state().path;
    const key = join(dir, entry.name);
    if (editing.has(key)) return;
    editing.add(key);
    await guard(api.editLocal(dir, entry.name, choice));
    editing.delete(key);
  }

  function menu(x, y, items) {
    const one = items.length === 1 && !isDir(items[0]);
    popupMenu(x, y, items.length ? [
      { label: 'Open', disabled: items.length !== 1 || !isDir(items[0]), run: () => open(items[0]) },
      { label: 'Edit', key: 'F4', disabled: !one, run: () => edit(items[0], 'default') },
      { label: 'Edit with ▸', disabled: !one, run: () => Editing.editWith(x, y, (choice) => edit(items[0], choice)) },
      null,
      { label: 'Upload to server', run: () => act('upload') },
      { label: 'Rename…', key: 'F2', disabled: items.length !== 1, run: () => act('rename') },
      { label: 'Delete (Recycle Bin)…', key: 'Del', danger: true, run: () => act('delete') },
      null,
      { label: 'Show in Explorer', run: () => act('reveal') },
    ] : [
      { label: 'New folder…', run: () => act('mkdir') },
      { label: 'Refresh', key: 'F5', run: () => act('refresh') },
      null,
      { label: 'Show in Explorer', run: () => act('reveal') },
      { label: 'Set default editor…', run: Editing.defaultEditor },
    ]);
  }

  /* A double click enters a folder and edits a file; it never runs or transfers one. */
  function open(e) {
    if (isDir(e)) go(join(state().path, e.name));
    else edit(e, 'default');
  }

  function init() {
    const panel = $('#localpanel');
    list = createFileList({
      root: panel,
      list: $('#locallist'),
      space: $('#localspace'),
      columns: $('#local-columns'),
      message: $('#local-message'),
      count: $('#localcount'),
      state,
      hidden: (e) => e.hidden,
      showHidden: () => App.settings.localShowHidden,
      status,
      showAll: () => act('hidden'),
      changed: () => App.syncTransfer(),
      cells: [
        { cls: 'size', text: (e) => (isDir(e) ? '' : formatSize(e.size)) },
        { cls: 'date', text: (e) => formatDate(e.mtime) },
      ],
      open,
      menu,
      key: (e) => {
        const action = !e.shiftKey && { F2: 'rename', F4: 'edit', Delete: 'delete', F5: 'refresh', Backspace: 'up' }[e.key];
        if (action === 'edit' && (e.altKey || e.ctrlKey)) return false;
        if (action) act(action);
        return !!action;
      },
      dragData: (items) => ({ side: 'local', dir: state().path, names: items.map((e) => e.name) }),
    });
    for (const b of panel.querySelectorAll('[data-local]')) b.addEventListener('click', () => act(b.dataset.local));
    $('#local-places').addEventListener('click', (e) => placesMenu(e.currentTarget));
    $('#local-drive').addEventListener('change', (e) => go(e.target.value));
    watchPathBox($('#local-path'));
    $('#local-path').addEventListener('keydown', (e) => {
      /* A network path counts as typed only here. */
      if (e.key === 'Enter' && e.target.value) go(e.target.value, { typed: true });
      if (e.key === 'Escape') e.target.value = state().path || '';
    });
    panel.addEventListener('dragover', (e) => {
      const data = e.dataTransfer?.types.includes(Drag.type) ? Drag.data : null;
      const ok = data?.side === 'remote' && state().loaded;
      e.preventDefault();
      e.dataTransfer.dropEffect = ok ? 'copy' : 'none';
      panel.classList.toggle('dropping', !!ok);
    });
    panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('dropping'); });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      panel.classList.remove('dropping');
      const data = e.dataTransfer?.types.includes(Drag.type) ? Drag.data : null;
      if (data?.side !== 'remote' || data.tabId !== tab?.id || !state().loaded) return;
      const i = list.rowIndex(e);
      const entry = i >= 0 ? state().view[i] : null;
      Files.downloadTo(entry && isDir(entry) ? join(state().path, entry.name) : state().path, data.names);
    });
  }

  return { init, show, ensureLoaded, refresh, refreshOnFocus, selectedNames: () => list.selection().map((e) => e.name), currentPath: () => (state().loaded ? state().path : null) };
})();
