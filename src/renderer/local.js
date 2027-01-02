// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The "This PC" panel. Each tab keeps its own folder; main remembers it per server. */
const Local = (() => {
  let tab = null;
  let list = null;
  let row = null;
  let roots = null;
  /* The panel also works with no session open. */
  const alone = {};
  const state = () => ((tab || alone).local ||= newListState({ parent: null }));
  const isDir = isDirEntry;
  const sepOf = (path) => (path.includes('\\') ? '\\' : '/');
  const join = (dir, name) => (dir.endsWith(sepOf(dir)) ? dir + name : `${dir}${sepOf(dir)}${name}`);

  /* What Windows calls its bin and file manager. */
  const windows = () => App.info.platform === 'win32';
  const bin = () => (windows() ? 'Recycle Bin' : 'Trash');
  const reveal = () => (windows() ? 'Show in Explorer' : 'Show in file manager');
  const followState = (t) => (t.follow ||= { epoch: 0, termDir: undefined, note: '', timer: null });

  function show(next) {
    /* The other arrangement may already be in place, so what was shown before is asked. */
    if (list && $('#locallist').clientHeight) state().scroll = $('#locallist').scrollTop;
    if (next !== tab) {
      delete $('#local-path').dataset.typing;
      row?.close();
    }
    tab = next;
    if (!App.showsLocal()) return;
    if (state().loaded) list.arrange(state());
    render();
    $('#locallist').scrollTop = state().scroll;
    ensureLoaded();
  }

  async function ensureLoaded() {
    if (!App.showsLocal()) return;
    const s = state();
    /* The folder comes first: asking every drive letter can take a while on some computers. */
    if (!s.loaded && !s.loading && !s.error) await load(tab, s.path ?? null);
    if (!roots) {
      roots = await api.localRoots().catch((e) => { toast(e.message); return null; });
      renderPlaces();
    }
  }

  async function load(owner, path, { keep, typed } = {}) {
    const s = (owner || alone).local;
    const request = ++s.request;
    const shown = () => s === state() && App.showsLocal();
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
      s.restore = null;
      Reopen.changed();
      if (shown()) {
        render();
        if (!same) $('#locallist').scrollTop = 0;
      }
    } catch (e) {
      if (request !== s.request) return;
      if (s.restore && path === s.restore) {
        Object.assign(s, { restore: null, path: null });
        toast(`${Panel.clean(path)} could not be opened: ${e.message}`);
        load(owner, null);
        return;
      }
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
    if (!App.showsLocal()) return;
    const s = state();
    if (!s.loaded || s.loading) return;
    const request = ++s.request;
    const result = await api.listLocal(tab?.id || null, s.path, false).catch(() => null);
    if (!result || request !== s.request || listingKey(result.entries) === listingKey(s.entries)) return;
    s.entries = result.entries;
    list.arrange(s);
    if (s === state() && App.showsLocal()) list.render();
  }
  const refresh = () => { if (App.showsLocal()) load(tab, state().path, { keep: true }); };

  /* ---------- following the folder of a local terminal ---------- */
  function onStatus(t) {
    const f = followState(t);
    f.epoch++;
    f.termDir = undefined;
    f.note = '';
    clearTimeout(f.timer);
    if (t.status === 'connected') prime(t);
    if (t === tab) render();
  }

  function unavailable(t, reason) {
    followState(t).note = reason;
    if (t === tab) renderFollow();
  }

  /* The folder the shell starts in is only remembered; the panel moves when it changes. */
  async function prime(t) {
    const f = followState(t);
    const { epoch } = f;
    if (!App.settings.followTerminal) return;
    const result = await api.terminalCwd(t.id).catch(() => null);
    if (!result || epoch !== f.epoch) return;
    if (!result.supported) unavailable(t, result.reason);
    else if (result.path) f.termDir ??= result.path;
  }

  const canFollow = (t) => App.settings.followTerminal && t === tab && App.showsLocal() && t.status === 'connected' &&
    !followState(t).note && t.term.buffer.active.type !== 'alternate';

  function terminalEnter(t) {
    if (!canFollow(t)) return;
    const f = followState(t);
    clearTimeout(f.timer);
    f.timer = setTimeout(async () => {
      const { epoch } = f;
      const result = await api.terminalCwd(t.id).catch(() => null);
      if (!result || epoch !== f.epoch) return;
      if (!result.supported) return unavailable(t, result.reason);
      const s = state();
      if (!result.path || f.termDir === result.path) return undefined;
      const first = f.termDir === undefined;
      if (!canFollow(t) || document.querySelector('dialog') || s.loading || !s.loaded) return undefined;
      f.termDir = result.path;
      if (!first && result.path !== s.path) load(t, result.path);
      return undefined;
    }, 300);
  }

  function renderFollow() {
    const button = $('[data-local=follow]');
    const note = tab?.shell ? followState(tab).note : '';
    button.setAttribute('aria-pressed', String(!!App.settings.followTerminal));
    button.title = note ? `Cannot follow the terminal here: ${note}` : 'Follow the folder of the terminal';
  }

  function renderPlaces() {
    const select = $('#local-drive');
    select.replaceChildren(...(roots?.drives || []).map((d) => el('option', { value: d, text: d.replace(/\\$/, '') })));
    syncDrive();
  }

  async function placesMenu(button) {
    const owner = tab;
    const marks = await Panel.bookmarkItems(null, state().loaded ? state().path : null, (p) => go(p));
    if (owner !== tab) return;
    /* A button that did not fit has no place of its own. */
    const at = button.getClientRects().length ? button : $('#localpanel [data-local=more]');
    const box = at.getBoundingClientRect();
    const places = (roots?.places || []).map((p) => ({ label: p.name, run: () => go(p.path) }));
    /* Opened only when asked for: it starts the distribution. */
    const distro = tab?.shell?.kind === 'wsl' && windows() ? tab.shell.id.slice('wsl:'.length) : '';
    if (distro) places.push({ label: `Home folders of ${distro}`, run: () => go(`\\\\wsl.localhost\\${distro}\\home`, { typed: true }) });
    popupMenu(box.left, box.bottom + 4, [...places, ...(places.length ? [null] : []), ...marks], { from: at });
  }

  function moreMenu(button) {
    const spill = Panel.overflow($('#localpanel .panel-tools'));
    const local = !!tab?.shell;
    const at = button.getBoundingClientRect();
    popupMenu(at.left, at.bottom + 4, [
      ...spill, ...(spill.length ? [null] : []),
      { label: 'Hidden files', checked: !!App.settings.localShowHidden, run: () => act('hidden') },
      { label: 'Select all', key: 'Ctrl+A', disabled: !state().loaded, run: () => { list.selectAll(); $('#locallist').focus(); } },
      { label: 'Properties…', key: 'Alt+Enter', disabled: !propertyTarget(), run: () => act('properties') },
      ...(local ? [
        { label: 'Open in terminal', disabled: tab.status !== 'connected' || !state().loaded, run: () => act('cd') },
        null,
        { label: 'Collapse files', key: 'Ctrl+Shift+E', run: () => act('collapse') },
      ] : []),
    ], { from: button });
    $('#menu button')?.focus();
  }

  function syncDrive() {
    const path = state().path || '';
    const select = $('#local-drive');
    select.value = [...select.options].map((o) => o.value).find((d) => path.toUpperCase().startsWith(d.toUpperCase())) || '';
  }

  function render() {
    const s = state();
    showPath($('#local-path'), s.loaded ? s.path : '');
    row.setEnabled(true);
    Panel.head($('#localpanel .panel-head'), { name: 'This PC', sub: windows() ? 'Windows' : 'Linux', group: null, state: null, system: Systems.here() });
    for (const b of document.querySelectorAll('#localpanel [data-local]')) {
      const act = b.dataset.local;
      b.disabled = act === 'refresh' || act === 'follow' || act === 'more' ? false : !s.loaded || (act === 'up' && !s.parent);
    }
    renderFollow();
    $('[data-local=delete]').title = `Move to ${bin()} (Del)`;
    $('#local-drive').hidden = !windows();
    syncDrive();
    crumbs(s.loaded ? s.path : null);
    Panel.fitAll();
    list.render();
  }

  function crumbs(path) {
    if (!path) return Panel.crumbs($('#local-crumbs'), [], go);
    const sep = sepOf(path);
    const root = /^\\\\[^\\]+\\[^\\]+\\?|^[A-Za-z]:\\|^\//.exec(path)?.[0] || '';
    const parts = path.slice(root.length).split(sep).filter(Boolean);
    let at = root;
    const nodes = [{ label: root === '/' ? root : root.replace(/\\$/, ''), path: root }, ...parts.map((label) => ({ label, path: (at = join(at, label)) }))];
    return Panel.crumbs($('#local-crumbs'), nodes, go, sep);
  }

  const status = () => {
    const s = state();
    if (s.error) return { text: `⚠ ${s.error}`, error: true };
    if (s.loading) return { text: 'Loading…' };
    return null;
  };

  async function act(action) {
    if (action === 'collapse') return App.togglePanel();
    if (action === 'follow') {
      await App.save({ followTerminal: !App.settings.followTerminal });
      if (App.settings.followTerminal) for (const t of Tabs.all()) if (t.shell && t.status === 'connected') prime(t);
      return render();
    }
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
      case 'cd': return openInTerminal(owner, names.length === 1 && isDir(items[0]) ? join(dir, names[0]) : dir);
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
        const ok = await confirmBox(`Move ${names.length} item${names.length === 1 ? '' : 's'} to the ${bin()}?`,
          [el('ul', { class: 'names' }, shownNames.map((n) => el('li', { text: Panel.clean(n) })), names.length > shownNames.length ? el('li', { text: `… and ${names.length - shownNames.length} more` }) : null)],
          `Move to ${bin()}`, true);
        return ok ? after(api.trashLocal(dir, names)) : undefined;
      }
      case 'properties': {
        const what = propertyTarget();
        return what ? Properties.local(what) : undefined;
      }
      case 'reveal': return guard(api.revealLocal(dir, names.length === 1 ? names[0] : null));
      case 'upload': return Files.uploadFrom(dir, names);
      case 'edit': return items.length === 1 && !isDir(items[0]) ? edit(items[0], 'default') : undefined;
      default: return undefined;
    }
  }

  /* The selected item, or with nothing selected the folder that is shown. */
  function propertyTarget() {
    const s = state();
    if (!s.loaded) return null;
    const items = list.selection();
    if (items.length === 1) return { dir: s.path, name: items[0].name, entry: items[0], path: join(s.path, items[0].name) };
    if (items.length || !s.parent) return null;
    return { dir: s.parent, name: s.path.split(sepOf(s.path)).pop(), entry: null, path: s.path };
  }

  function openInTerminal(t, dir) {
    if (!t?.shell || t.status !== 'connected') return undefined;
    return guard(api.cd(t.id, dir).then(() => { t.term.focus(); terminalEnter(t); }));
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
    const local = !!tab?.shell;
    const toTerminal = (path) => (local ? [{ label: 'Open in terminal', disabled: tab.status !== 'connected', run: () => openInTerminal(tab, path) }] : []);
    const one = items.length === 1 && !isDir(items[0]);
    popupMenu(x, y, (items.length ? [
      { label: 'Open', disabled: items.length !== 1 || !isDir(items[0]), run: () => open(items[0]) },
      { label: 'Edit', key: 'F4', disabled: !one, run: () => edit(items[0], 'default') },
      { label: 'Edit with ▸', disabled: !one, run: () => Editing.editWith(x, y, (choice) => edit(items[0], choice)) },
      null,
      local ? false : { label: 'Upload to server', run: () => act('upload') },
      { label: 'Rename…', key: 'F2', disabled: items.length !== 1, run: () => act('rename') },
      { label: `Delete (${bin()})…`, key: 'Del', danger: true, run: () => act('delete') },
      null,
      ...toTerminal(items.length === 1 && isDir(items[0]) ? join(state().path, items[0].name) : state().path),
      { label: reveal(), run: () => act('reveal') },
      { label: 'Properties…', key: 'Alt+Enter', disabled: items.length !== 1, run: () => act('properties') },
    ] : [
      { label: 'New folder…', run: () => act('mkdir') },
      { label: 'Refresh', key: 'F5', run: () => act('refresh') },
      null,
      ...toTerminal(state().path),
      { label: reveal(), run: () => act('reveal') },
      { label: 'Properties…', key: 'Alt+Enter', disabled: !propertyTarget(), run: () => act('properties') },
      { label: 'Set default editor…', run: Editing.defaultEditor },
    ]).filter((item) => item !== false));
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
      columns: Columns.create({ side: 'local', panel, header: $('#local-columns'), list: $('#locallist') }),
      message: $('#local-message'),
      count: $('#localcount'),
      state,
      hidden: (e) => e.hidden,
      showHidden: () => App.settings.localShowHidden,
      status,
      showAll: () => act('hidden'),
      changed: () => App.syncTransfer(),
      open,
      menu,
      key: (e) => {
        if (e.key === 'Enter' && e.altKey) { act('properties'); return true; }
        const action = !e.shiftKey && { F2: 'rename', F4: 'edit', Delete: 'delete', F5: 'refresh', Backspace: 'up' }[e.key];
        if (action === 'edit' && (e.altKey || e.ctrlKey)) return false;
        if (action) act(action);
        return !!action;
      },
      dragData: (items) => ({ side: 'local', dir: state().path, names: items.map((e) => e.name) }),
    });
    for (const b of panel.querySelectorAll('[data-local]')) b.addEventListener('click', () => (b.dataset.local === 'more' ? moreMenu(b) : act(b.dataset.local)));
    $('#local-places').addEventListener('click', (e) => placesMenu(e.currentTarget));
    $('#local-drive').addEventListener('change', (e) => go(e.target.value));
    watchPathBox($('#local-path'));
    $('#local-path').addEventListener('keydown', (e) => {
      /* A network path counts as typed only here. */
      if (e.key === 'Enter' && e.target.value) go(e.target.value, { typed: true });
      if (e.key === 'Escape') e.target.value = state().path || '';
    });
    row = Panel.pathRow({ row: $('#local-pathrow'), list: $('#locallist') });
    new ResizeObserver(() => Panel.fit($('#localpanel .panel-tools'))).observe($('#localpanel .panel-tools'));
    document.addEventListener('dragend', () => panel.classList.remove('dropping'));
    panel.addEventListener('dragover', (e) => {
      const data = e.dataTransfer?.types.includes(Drag.type) ? Drag.data : null;
      const ok = data?.side === 'remote' && !tab?.shell && state().loaded;
      e.preventDefault();
      e.dataTransfer.dropEffect = ok ? 'copy' : 'none';
      panel.classList.toggle('dropping', !!ok);
      Panel.dragHint(ok && 'Copy', state().path, e);
    });
    panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) { panel.classList.remove('dropping'); Panel.dragHint(null); } });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      Panel.dragHint(null);
      panel.classList.remove('dropping');
      const data = e.dataTransfer?.types.includes(Drag.type) ? Drag.data : null;
      if (data?.side !== 'remote' || data.tabId !== tab?.id || !state().loaded) return;
      const i = list.rowIndex(e);
      const entry = i >= 0 ? state().view[i] : null;
      Files.downloadTo(entry && isDir(entry) ? join(state().path, entry.name) : state().path, data.names);
    });
  }

  /* Where the panel of a reopened tab starts. */
  const restore = (t, path) => { t.local = newListState({ parent: null, path, restore: path }); };

  return { init, show, onStatus, restore,
    flash: (paths) => {
      if (!App.localMode() || !state().loaded) return;
      const names = list.under(state().path, paths);
      if (names.length) list.flash(state(), names);
    },
    /* Changed in Settings. */
    followChanged: () => {
      if (App.settings.followTerminal) for (const t of Tabs.all()) if (t.shell && t.status === 'connected') prime(t);
      render();
    },
    arrange: () => { if (state().loaded) list.arrange(state()); render(); },
    terminalEnter, ensureLoaded, refresh, refreshOnFocus, editPath: () => row.edit(), selectedNames: () => list.selection().map((e) => e.name), currentPath: () => (state().loaded ? state().path : null) };
})();
