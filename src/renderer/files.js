// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Files = (() => {
  const FOLLOW_DELAY = 300;
  let tab = null;
  let list = null;
  let columns = null;
  let row = null;

  const state = (t) => (t.files ||= newListState({ epoch: 0, termDir: undefined, followNote: '' }));
  const join = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);
  const parent = (dir) => dir.slice(0, dir.lastIndexOf('/')) || '/';
  const isDir = isDirEntry;
  const visible = () => App.settings.panelOpen;

  function show(next) {
    if (tab?.files) tab.files.scroll = $('#filelist').scrollTop;
    if (next !== tab) {
      delete $('#path').dataset.typing;
      row?.close();
    }
    tab = next;
    /* The hidden-files setting may have changed while another tab was in front. */
    if (tab?.files?.loaded) list.arrange(tab.files);
    render();
    if (tab) $('#filelist').scrollTop = state(tab).scroll;
    ensureLoaded();
  }

  function ensureLoaded() {
    if (!tab || !visible() || tab.status !== 'connected') return;
    const s = state(tab);
    if (!s.loading && !s.loaded && !s.error) load(tab, s.path);
  }

  function onStatus(t) {
    const s = state(t);
    s.epoch++;
    s.termDir = undefined;
    s.followNote = '';
    clearTimeout(s.followTimer);
    if (t.status === 'connected') { s.loaded = false; s.error = ''; s.loading = false; prime(t); }
    if (t.status === 'closed' || t.status === 'error') { s.request++; s.loading = false; }
    if (t === tab) { render(); ensureLoaded(); }
  }

  /* The first reading of a connection is only remembered; the panel stays where it is. */
  function prime(t, tries = 3) {
    const s = state(t);
    const { epoch } = s;
    setTimeout(async () => {
      if (epoch !== s.epoch || s.termDir !== undefined || s.followNote || !App.settings.followTerminal) return;
      const result = await api.terminalCwd(t.id).catch(() => null);
      if (!result || epoch !== s.epoch) return;
      if (!result.supported) unavailable(t, result.reason);
      else if (result.path) s.termDir ??= result.path;
      else if (tries > 1) prime(t, tries - 1);
    }, FOLLOW_DELAY);
  }

  function unavailable(t, reason) {
    state(t).followNote = reason;
    if (t === tab) renderFollow();
  }

  const canFollow = (t) => App.settings.followTerminal && t === tab && visible() && t.status === 'connected' &&
    !state(t).followNote && t.term.buffer.active.type !== 'alternate';

  /* Enter was sent to the terminal; give the command a moment, then look where the shell is. */
  function terminalEnter(t) {
    if (!canFollow(t)) return;
    const s = state(t);
    clearTimeout(s.followTimer);
    s.followTimer = setTimeout(() => readTerminal(t), FOLLOW_DELAY);
  }

  async function readTerminal(t) {
    if (!canFollow(t)) return;
    const s = state(t);
    const { epoch } = s;
    const result = await api.terminalCwd(t.id).catch(() => null);
    if (!result || epoch !== s.epoch) return;
    if (!result.supported) return unavailable(t, result.reason);
    if (!result.path) return;
    if (s.termDir === undefined) { s.termDir = result.path; return; }
    /* Only a change in the terminal moves the panel, so browsing by hand is left alone. */
    if (result.path === s.termDir || !canFollow(t) || document.querySelector('dialog') || s.loading || !s.loaded) return;
    s.termDir = result.path;
    if (result.path !== s.path) load(t, result.path, false, true);
  }

  async function load(t, path, keepSelection, quiet) {
    const s = state(t);
    const request = ++s.request;
    s.loading = true;
    s.error = '';
    if (t === tab) list.renderMessage();
    try {
      const result = await api.listFiles(t.id, path, { links: columns.showing('link') });
      if (request !== s.request) return;
      const same = result.path === s.path;
      s.path = result.path;
      s.entries = result.entries;
      s.links = result.links;
      s.loaded = true;
      if (!same || !keepSelection) { s.selected.clear(); s.cursor = 0; s.anchor = 0; }
      list.arrange(s);
      s.restore = null;
      Reopen.changed();
      if (t === tab) {
        render();
        if (!same) $('#filelist').scrollTop = 0;
      }
    } catch (e) {
      if (request !== s.request) return;
      /* The folder of last time: gone, so the one the server starts in. */
      if (s.restore && path === s.restore) {
        Object.assign(s, { restore: null, path: null });
        toast(`${Panel.clean(path)} could not be opened: ${e.message}`);
        load(t, null);
        return;
      }
      /* Keep the listing when a typed or clicked folder cannot be opened. */
      if (s.loaded) { if (!quiet) toast(e.message); }
      else s.error = e.message;
      if (t === tab) render();
    } finally {
      if (request === s.request) { s.loading = false; if (t === tab) list.renderMessage(); }
    }
  }

  const refresh = () => { if (tab && tab.status === 'connected') { const s = state(tab); load(tab, s.path, true); } };
  const go = (path) => { if (tab && tab.status === 'connected') load(tab, path); };

  /* Whose files these are: the server, its account and its group. */
  function headOf(t) {
    if (!t || !t.serverId) return { name: '', sub: '', group: null, state: null };
    const s = Sidebar.server(t.serverId);
    const system = Systems.forTab(t);
    const user = s?.username ? `${s.username}@` : '';
    const address = !s ? '' : s.kind === 'wsl' ? `${user}${s.distro} (WSL)` : `${user}${s.host}${s.port && s.port !== 22 ? `:${s.port}` : ''}`;
    const sub = s && s.kind !== 'wsl' && system.name ? `${address} · ${system.name}` : address;
    const state = { connected: 'Connected', connecting: 'Connecting', error: 'Connection error' }[t.status];
    return { name: t.title, sub, system, group: Sidebar.groupOf(t.serverId), state: state ? [t.status, state] : ['closed', 'Disconnected'] };
  }
  const renderHead = () => Panel.head($('#panel .panel-head'), headOf(tab));

  function render() {
    const ready = tab && state(tab).loaded;
    const s = tab ? state(tab) : null;
    $('#path').disabled = !tab || tab.status !== 'connected';
    showPath($('#path'), ready ? s.path : '');
    row.setEnabled(tab?.status === 'connected');
    renderHead();
    for (const b of document.querySelectorAll('#panel .panel-tools button')) {
      const act = b.dataset.act;
      b.disabled = act !== 'follow' && act !== 'local' && act !== 'more' && (!tab || tab.status !== 'connected' || (!ready && act !== 'refresh' && act !== 'home'));
    }
    renderFollow();
    renderPath(ready ? s.path : null);
    Panel.fitAll();
    list.render();
  }

  function renderPath(path) {
    const parts = path ? path.split('/').filter(Boolean) : [];
    Panel.crumbs($('#crumbs'), path ? [{ label: '/', path: '/' }, ...parts.map((label, i) => ({ label, path: `/${parts.slice(0, i + 1).join('/')}` }))] : [], go);
  }

  function renderFollow() {
    const button = $('[data-act=follow]');
    const note = tab ? state(tab).followNote : '';
    button.setAttribute('aria-pressed', String(!!App.settings.followTerminal));
    button.title = note ? `Cannot follow the terminal here: ${note}` : 'Follow the folder of the terminal';
  }

  function status() {
    const s = tab ? state(tab) : null;
    if (!tab) return { text: 'Open a session to browse its files.' };
    if (s.error) return { text: `⚠ ${s.error}`, error: true };
    if (s.loading) return { text: 'Loading…' };
    if (tab.status !== 'connected') return { text: tab.status === 'connecting' ? 'Connecting…' : 'Not connected.' };
    return null;
  }

  function openEntry(e) {
    if (isDir(e)) go(join(state(tab).path, e.name));
    else edit(e, 'default');
  }

  /* ---------- editing, duplicate, move ---------- */
  const editing = new Set();
  async function edit(entry, choice) {
    if (!App.has('editing') || !tab || tab.status !== 'connected' || isDir(entry)) return;
    const t = tab;
    const dir = state(t).path;
    const key = `${t.id}:${join(dir, entry.name)}`;
    if (editing.has(key)) return;
    editing.add(key);
    await guard(api.editFile(t.id, dir, entry.name, choice));
    editing.delete(key);
  }

  /* Where the copy goes: a full path for one item, a folder for several. */
  async function askPath(title, label, value, okLabel, selectName) {
    const input = el('input', { type: 'text', value, spellcheck: 'false' });
    const opened = modal({
      title,
      wide: true,
      body: [el('label', {}, el('span', { text: label }), input)],
      cancelValue: false,
      submit: () => (input.value.startsWith('/') ? null : 'Enter a full path, starting with /.'),
      buttons: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, primary: true }],
    });
    if (selectName) input.setSelectionRange(value.lastIndexOf('/') + 1, value.length);
    return (await opened.promise) ? input.value : null;
  }

  function copySuggestion(dir, e) {
    const dot = isDir(e) ? -1 : e.name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [e.name.slice(0, dot), e.name.slice(dot)] : [e.name, ''];
    return join(dir, `${stem} - copy${ext}`);
  }

  function report(verb, result) {
    const lines = [];
    if (result.cancelled) {
      lines.push(el('p', { text: `${verb} was cancelled. ${result.done} of ${result.total} item${result.total === 1 ? ' was' : 's were'} finished.` }));
      if (result.partial) lines.push(el('p', { text: 'A copy may be incomplete. Check this and delete it if you do not need it:' }), el('p', { class: 'hint', text: Panel.clean(result.partial) }));
      if (result.stillRunning) lines.push(el('p', { text: 'The server did not confirm the stop; the command may still be running.' }));
    }
    if (result.failed.length) {
      lines.push(el('p', { text: `${result.failed.length} item${result.failed.length === 1 ? '' : 's'} could not be done:` }),
        el('ul', { class: 'names' }, result.failed.map((f) => el('li', { text: Panel.clean(`${f.name}: ${f.error}`) }))));
    }
    if (result.warnings.length) lines.push(el('p', { text: 'The server also reported:' }), el('ul', { class: 'names' }, result.warnings.map((w) => el('li', { text: Panel.clean(w) }))));
    if (!lines.length) return;
    modal({
      title: result.failed.length ? `${verb} finished with problems` : result.cancelled ? `${verb} cancelled` : `${verb} finished`,
      wide: true,
      body: lines,
      cancelValue: true,
      buttons: [{ label: 'Close', value: true, primary: true }],
    });
  }

  async function serverOperation(t, dir, verb, promise) {
    const result = await promise.catch((e) => { toast(e.message); return null; });
    if (t.files.path === dir && t.status === 'connected') load(t, dir, true);
    if (result) report(verb, result);
  }

  async function duplicate(items, t = tab, dir = state(t).path) {
    const one = items.length === 1;
    const dest = await askPath(one ? `Duplicate ${Panel.clean(items[0].name)}` : `Duplicate ${items.length} items`,
      one ? 'New path on the server' : 'Folder on the server to copy into', one ? copySuggestion(dir, items[0]) : dir, 'Duplicate', one);
    if (dest) await serverOperation(t, dir, 'Duplicate', api.duplicateFiles(t.id, dir, items.map((e) => e.name), dest));
  }

  async function moveTo(items) {
    const t = tab;
    const dir = state(t).path;
    const what = items.length === 1 ? Panel.clean(items[0].name) : `${items.length} items`;
    const dest = await askPath(`Move ${what}`, 'Folder on the server to move into', dir, 'Move');
    if (dest) await serverOperation(t, dir, 'Move', api.moveFiles(t.id, dir, items.map((e) => e.name), dest));
  }

  /* Dragging onto a folder of this panel. */
  async function moveDropped(t, dir, names, folder) {
    const what = names.length === 1 ? `"${Panel.clean(names[0])}"` : `${names.length} items`;
    const ok = await confirmBox(`Move ${what}?`, [el('p', { text: 'Into the folder:' }), el('p', { class: 'hint', text: Panel.clean(folder) })], 'Move');
    if (ok) await serverOperation(t, dir, 'Move', api.moveFiles(t.id, dir, names, folder));
  }

  /* The selected item, or with nothing selected the folder that is shown. */
  function propertyTarget() {
    if (tab?.status !== 'connected' || !tab.files?.loaded) return null;
    const dir = tab.files.path;
    const items = list.selection();
    if (items.length === 1) return { dir, name: items[0].name, entry: items[0] };
    if (items.length || dir === '/') return null;
    return { dir: parent(dir), name: dir.slice(dir.lastIndexOf('/') + 1), entry: null };
  }
  function properties() {
    const what = propertyTarget();
    if (!what) return;
    const t = tab;
    const shown = state(t).path;
    Properties.remote(t.id, what, () => { if (t.status === 'connected' && state(t).path === shown) load(t, shown, true); });
  }

  /* The two panels. */
  function uploadFrom(localDir, names, remoteDir) {
    if (!tab || tab.status !== 'connected' || !tab.files?.loaded) return toast('Connect to a server first.', 'info');
    if (!names.length) return toast('Select the files or folders to upload first.', 'info');
    return guard(api.uploadLocal(tab.id, remoteDir || tab.files.path, localDir, names));
  }
  function downloadTo(localDir, names) {
    if (!tab || tab.status !== 'connected' || !tab.files?.loaded) return toast('Connect to a server first.', 'info');
    const chosen = names || list.selection().map((e) => e.name);
    if (!chosen.length) return toast('Select the files or folders to download first.', 'info');
    if (!localDir) return toast('Open a folder on this computer first.', 'info');
    return guard(api.downloadLocal(tab.id, tab.files.path, chosen, localDir));
  }

  /* Across to the left panel: down to This PC, or over to the server that stands there. */
  function across(names) {
    const other = Local.away();
    if (!other) return downloadTo(Local.currentPath(), names);
    if (!tab || tab.status !== 'connected' || !tab.files?.loaded) return toast('Connect to a server first.', 'info');
    const chosen = names || list.selection().map((e) => e.name);
    if (!chosen.length || !other.path) return toast('Select the files or folders to copy first.', 'info');
    return Between.send({ tab: tab.id, dir: tab.files.path }, { tab: other.tabId, dir: other.path }, chosen);
  }

  /* What each action needs from the program (App.info.missing). */
  const NEEDS = {
    upload: 'transfers', download: 'transfers', edit: 'editing', properties: 'properties',
    mkdir: 'fileOps', rename: 'fileOps', delete: 'fileOps', chmod: 'fileOps', duplicate: 'fileOps', move: 'fileOps',
  };
  /* The entries of a menu that the program can do, without lines that would then stand alone. */
  const offered = (entries) => entries.filter((e) => !e || App.has(e.need))
    .reduce((out, e) => (e || out.at(-1) ? [...out, e] : out), [])
    .filter((e, i, all) => e || i < all.length - 1);

  /* The "…" menu: what has no button of its own, and the buttons that did not fit. */
  async function moreMenu(button) {
    const t = tab;
    const marks = t?.serverId ? await Panel.bookmarkItems(t.id, t.files?.loaded ? t.files.path : null, go) : [];
    /* Another tab may have come to the front while the list was read. */
    if (t !== tab) return;
    const ready = tab?.status === 'connected' && !!tab.files?.loaded;
    const spill = Panel.overflow($('#panel .panel-tools'));
    const at = button.getBoundingClientRect();
    popupMenu(at.left, at.bottom + 4, offered([
      ...spill, ...(spill.length ? [null] : []),
      { label: 'Hidden files', checked: !!App.settings.showHidden, run: () => act('hidden') },
      { label: 'Bookmarks', disabled: !marks.length, submenu: marks },
      { label: 'Open in terminal', disabled: !ready, run: () => act('cd') },
      { label: 'Select all', key: 'Ctrl+A', disabled: !ready, run: () => { list.selectAll(); $('#filelist').focus(); } },
      { label: 'Properties…', key: 'Alt+Enter', need: 'properties', disabled: !propertyTarget(), run: () => act('properties') },
      null,
      { label: 'Upload files…', need: 'transfers', disabled: !ready, run: () => uploadItems()[0].run() },
      { label: 'Upload folders…', need: 'transfers', disabled: !ready, run: () => uploadItems()[1].run() },
      null,
      { label: 'Collapse files', key: 'Ctrl+Shift+E', run: () => act('collapse') },
    ]), { from: button });
    $('#menu button')?.focus();
  }

  async function act(action, anchor) {
    if (!App.has(NEEDS[action])) return undefined;
    if (action === 'more') return moreMenu(anchor);
    if (action === 'hidden') {
      await App.save({ showHidden: !App.settings.showHidden });
      if (tab?.files) list.arrange(tab.files);
      return render();
    }
    if (action === 'local') return App.toggleLocal();
    if (action === 'collapse') return App.togglePanel();
    if (action === 'follow') {
      await App.save({ followTerminal: !App.settings.followTerminal });
      if (App.settings.followTerminal) for (const t of Tabs.all()) if (t.status === 'connected') prime(t);
      return render();
    }
    if (!tab || tab.status !== 'connected') return undefined;
    const t = tab;
    const s = state(t);
    const dir = s.path;
    const items = list.selection();
    const names = items.map((e) => e.name);
    const after = (promise) => guard(promise).then(() => { if (state(t).path === dir) load(t, dir, true); });
    switch (action) {
      case 'up': return go(parent(dir));
      case 'home': return go('.');
      case 'refresh': s.error = ''; return load(t, s.path, true);
      case 'mkdir': {
        const name = await askText('New folder', 'Folder name', '', 'Create');
        return name ? after(api.makeFolder(t.id, dir, name)) : undefined;
      }
      case 'upload': {
        const box = (anchor.getClientRects().length ? anchor : $('#panel [data-act=more]')).getBoundingClientRect();
        return popupMenu(box.left, box.bottom + 4, uploadItems(), { from: anchor });
      }
      case 'download': return names.length ? guard(api.download(t.id, dir, names)) : toast('Select the files or folders to download first.', 'info');
      case 'cd': {
        const target = items.length === 1 && isDir(items[0]) && anchor === 'menu' ? join(dir, items[0].name) : dir;
        return guard(api.cd(t.id, target).then(() => { t.term.focus(); terminalEnter(t); }));
      }
      case 'copy': return api.writeClipboard(names.length ? names.map((n) => join(dir, n)).join('\n') : dir);
      case 'rename': {
        if (items.length !== 1) return undefined;
        const name = await askText('Rename', 'New name', items[0].name, 'Rename');
        return name && name !== items[0].name ? after(api.renameFile(t.id, dir, items[0].name, name)) : undefined;
      }
      case 'delete': {
        if (!names.length) return undefined;
        const shown = names.slice(0, 10);
        const body = [
          el('p', { text: items.some((e) => e.type === 'dir') ? 'Folders are deleted with everything inside them. This cannot be undone.' : 'This cannot be undone.' }),
          el('ul', { class: 'names' }, shown.map((n) => el('li', { text: Panel.clean(n) })), names.length > shown.length ? el('li', { text: `… and ${names.length - shown.length} more` }) : null),
        ];
        const ok = await confirmBox(`Delete ${names.length} item${names.length === 1 ? '' : 's'} from the server?`, body, 'Delete', true);
        return ok ? serverOperation(t, dir, 'Delete', api.deleteFiles(t.id, dir, names)) : undefined;
      }
      case 'edit': return items.length === 1 ? edit(items[0], 'default') : undefined;
      case 'duplicate': return names.length ? duplicate(items) : undefined;
      case 'move': return names.length ? moveTo(items) : undefined;
      case 'properties': return properties();
      case 'chmod': return names.length ? Properties.permissions(items).then((next) => (next === null ? undefined : serverOperation(t, dir, 'Permission change', api.chmodFiles(t.id, dir, names, next.mode, next)))) : undefined;
      default: return undefined;
    }
  }

  const uploadItems = () => {
    const id = tab.id;
    const dir = tab.files.path;
    return [
      { label: 'Upload files…', need: 'transfers', run: () => guard(api.uploadDialog(id, dir, 'files')) },
      { label: 'Upload folders…', need: 'transfers', run: () => guard(api.uploadDialog(id, dir, 'folder')) },
    ];
  };

  function menu(x, y, items) {
    if (tab?.status !== 'connected') return;
    const s = state(tab);
    const one = items.length === 1 && !isDir(items[0]);
    popupMenu(x, y, offered(items.length ? [
      { label: 'Open', disabled: items.length !== 1 || !isDir(items[0]), run: () => openEntry(items[0]) },
      { need: 'editing', label: 'Edit', key: 'F4', disabled: !one, run: () => edit(items[0], 'default') },
      { need: 'editing', label: 'Edit with ▸', disabled: !one, run: () => Editing.editWith(x, y, (choice) => edit(items[0], choice)) },
      null,
      ...(App.localMode() ? [{ label: Local.away() ? `Copy to ${Panel.clean(Local.away().title)}` : 'Download to This PC', run: () => across() }] : []),
      ...Between.entries({ tab: tab.id, dir: s.path }, items),
      { need: 'transfers', label: 'Download…', run: () => act('download') },
      ...(App.localMode() ? uploadItems() : []),
      { need: 'fileOps', label: 'Duplicate…', key: 'Shift+F5', run: () => act('duplicate') },
      { need: 'fileOps', label: 'Move to…', key: 'Shift+F6', run: () => act('move') },
      { need: 'fileOps', label: 'Rename…', key: 'F2', disabled: items.length !== 1, run: () => act('rename') },
      { need: 'fileOps', label: 'Delete…', key: 'Del', danger: true, run: () => act('delete') },
      { need: 'fileOps', label: 'Permissions…', run: () => act('chmod') },
      { need: 'properties', label: 'Properties…', key: 'Alt+Enter', disabled: items.length !== 1, run: () => act('properties') },
      null,
      { label: 'Copy path', run: () => act('copy') },
      { label: 'Open in terminal', run: () => act('cd', 'menu') },
    ] : [
      { need: 'fileOps', label: 'New folder…', run: () => act('mkdir') },
      ...uploadItems(),
      ...Between.entries({ tab: tab.id, dir: s.path }, items),
      { label: 'Refresh', key: 'F5', run: () => act('refresh') },
      null,
      { need: 'properties', label: 'Properties…', key: 'Alt+Enter', run: () => act('properties') },
      { label: 'Copy path', run: () => act('copy') },
      { label: 'Open in terminal', run: () => act('cd') },
      { need: 'editing', label: 'Set default editor…', run: Editing.defaultEditor },
    ]), undefined);
  }

  function key(e) {
    if (e.key === 'Enter' && e.altKey) { act('properties'); return true; }
    if (Between.key(e, tab?.status === 'connected' && tab.files?.loaded ? { tab: tab.id, dir: tab.files.path } : null, list.selection())) return true;
    const action = e.shiftKey ? { F5: 'duplicate', F6: 'move' }[e.key] : { F2: 'rename', F4: 'edit', Delete: 'delete', F5: 'refresh', Backspace: 'up' }[e.key];
    /* Alt+F4 closes the window; it must not open an editor on the way. */
    if (action === 'edit' && (e.altKey || e.ctrlKey)) return false;
    if (action) act(action);
    return !!action;
  }

  function init() {
    const panel = $('#panel');
    columns = Columns.create({
      side: 'remote',
      panel,
      header: $('#columns'),
      list: $('#filelist'),
      /* Where links point is read only when it is shown. */
      shown: () => {
        const s = tab?.files;
        if (s?.loaded && !s.loading && !s.links && columns.showing('link') && s.entries.some((e) => e.type === 'link')) refresh();
      },
    });
    list = createFileList({
      root: panel,
      list: $('#filelist'),
      space: $('#filespace'),
      columns,
      message: $('#panel-message'),
      count: $('#filecount'),
      state: () => tab?.files,
      hidden: (e) => e.name.startsWith('.'),
      showHidden: () => App.settings.showHidden,
      status,
      showAll: () => act('hidden'),
      changed: () => App.syncTransfer(),
      open: openEntry,
      menu,
      key,
      dragData: (items) => (App.has('fileOps') && tab?.status === 'connected' ? { side: 'remote', tabId: tab.id, dir: tab.files.path, names: items.map((e) => e.name) } : null),
    });
    for (const b of document.querySelectorAll('#panel .panel-tools button')) b.addEventListener('click', () => {
      /* Beside This PC the other folder is already chosen. */
      if (b.dataset.act === 'download' && App.localMode()) across();
      else act(b.dataset.act, b);
    });
    watchPathBox($('#path'));
    $('#path').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.value) go(e.target.value);
      if (e.key === 'Escape') e.target.value = tab?.files?.path || '';
    });
    row = Panel.pathRow({ row: $('#pathrow'), list: $('#filelist') });
    new ResizeObserver(() => Panel.fit($('#panel .panel-tools'))).observe($('#panel .panel-tools'));

    const ready = () => tab?.status === 'connected' && !!tab.files?.loaded;
    /* The folder row under the pointer, when it is one the drag can go into. */
    const folderAt = (e) => {
      const i = list.rowIndex(e);
      const entry = i >= 0 ? tab.files.view[i] : null;
      if (!entry || !isDir(entry)) return null;
      if (Drag.data?.side === 'remote' && Drag.data.tabId === tab.id && (Drag.data.dir !== tab.files.path || Drag.data.names.includes(entry.name))) return null;
      return { row: e.target.closest('.file'), path: join(tab.files.path, entry.name) };
    };
    const clear = () => {
      panel.classList.remove('dropping');
      for (const row of panel.querySelectorAll('.file.drop')) row.classList.remove('drop');
    };
    document.addEventListener('dragend', clear);
    const isFileDrag = (e) => e.dataTransfer?.types.includes('Files');
    const internal = (e) => (e.dataTransfer?.types.includes(Drag.type) ? Drag.data : null);
    const fromOther = (data) => Between.on() && data?.side === 'remote' && data.tabId !== tab.id;
    panel.addEventListener('dragover', (e) => {
      const data = internal(e);
      if (!isFileDrag(e) && !data) return;
      e.preventDefault();
      clear();
      let effect = 'none';
      if (ready() && data?.side === 'local') {
        effect = 'copy';
        const folder = folderAt(e);
        if (folder) folder.row.classList.add('drop'); else panel.classList.add('dropping');
      } else if (ready() && fromOther(data)) {
        effect = 'copy';
        const folder = folderAt(e);
        if (folder) folder.row.classList.add('drop'); else panel.classList.add('dropping');
      } else if (ready() && data?.side === 'remote') {
        const folder = data.tabId === tab.id && folderAt(e);
        if (folder) { effect = 'move'; folder.row.classList.add('drop'); }
      } else if (ready() && App.has('transfers') && App.has('drop')) {
        effect = 'copy';
        panel.classList.add('dropping');
      }
      e.dataTransfer.dropEffect = effect;
      const to = effect === 'none' ? null : folderAt(e)?.path || tab.files.path;
      Panel.dragHint(to && (effect === 'move' ? 'Move' : fromOther(data) ? Between.verb(data.names) : 'Copy'), to, e);
    });
    panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) { clear(); Panel.dragHint(null); } });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      clear();
      Panel.dragHint(null);
      if (!ready()) return;
      const data = internal(e);
      const folder = data && folderAt(e);
      if (data?.side === 'local') uploadFrom(data.dir, data.names, folder?.path);
      else if (fromOther(data)) Between.send({ tab: data.tabId, dir: data.dir }, { tab: tab.id, dir: folder?.path || tab.files.path }, data.names);
      else if (data?.side === 'remote') { if (folder && data.tabId === tab.id) moveDropped(tab, data.dir, data.names, folder.path); }
      else if (isFileDrag(e) && App.has('transfers') && App.has('drop')) guard(api.uploadDropped(tab.id, tab.files.path, [...e.dataTransfer.files]));
    });
  }

  /* Where the panel of a reopened tab starts. */
  const restore = (t, path) => Object.assign(state(t), { path, restore: path });

  return {
    init, show, onStatus, refresh, renderHead, headOf, duplicate: (id, dir, items) => duplicate(items, Tabs.get(id), dir), restore,
    flash: (tabId, paths) => {
      if (tab?.id !== tabId || !tab.files?.loaded) return;
      const names = list.under(tab.files.path, paths);
      if (names.length) list.flash(tab.files, names);
    },
    /* Changed in Settings. */
    followChanged: () => {
      if (App.settings.followTerminal) for (const t of Tabs.all()) if (t.status === 'connected') prime(t);
      render();
    },
    arrange: () => { if (tab?.files) list.arrange(tab.files); render(); }, editPath: () => row.edit(), open: (path) => { if (tab?.status === 'connected') load(tab, path); }, ensureLoaded, terminalEnter, uploadFrom, downloadTo,
    selectedNames: () => list.selection().map((e) => e.name),
    ready: () => tab?.status === 'connected' && !!tab.files?.loaded,
    current: () => (tab?.files?.loaded ? { tabId: tab.id, path: tab.files.path } : null),
  };
})();
