// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The server list: a tree of groups and servers with favorites on top, selection of several
 * servers, dragging into groups, and the menus. Groups are "folders" in the saved data.
 */
const Sidebar = (() => {
  let data = { folders: [], servers: [] };
  /* Chosen servers, or one chosen group; cursor and anchor are row keys. */
  const chosen = new Set();
  let chosenGroup = null;
  let cursor = null;
  let anchor = null;
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')); } catch { /* start expanded */ }
  const COLORS = ['orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
  /* Deeper groups are drawn at this depth, so that names keep some room. */
  const MAX_INDENT = 6;
  const STEP = 17;
  const SPRING_MS = 700;

  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const tree = () => $('#tree');
  const folder = (id) => data.folders.find((f) => f.id === id);
  const server = (id) => data.servers.find((s) => s.id === id);
  const parentOf = (v) => (v && folder(v) ? v : null);
  const childGroups = (parent) => data.folders.filter((f) => parentOf(f.parentId) === parent).sort(byName);
  const query = () => $('#search').value.trim().toLowerCase();
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  /* The group and the groups around it, nearest first. */
  function chain(id) {
    const out = [];
    for (let f = folder(id); f && !out.includes(f); f = folder(f.parentId)) out.push(f);
    return out;
  }
  const insideAny = (id, groups) => chain(id).some((f) => groups.includes(f.id));

  async function reload() {
    data = await api.listServers();
    for (const id of chosen) if (!server(id)) chosen.delete(id);
    if (chosenGroup && !folder(chosenGroup)) chosenGroup = null;
    render();
    Tabs.renderEmpty();
    Tabs.render();
    Files.renderHead();
  }

  const address = (s) => (s.kind === 'wsl' ? `${s.username ? `${s.username}@` : ''}${s.distro} (WSL)` : `${s.username ? `${s.username}@` : ''}${s.host}:${s.port}`);

  function toggle(id, open = collapsed.has(id)) {
    if (open) collapsed.delete(id);
    else collapsed.add(id);
    localStorage.setItem('collapsed', JSON.stringify([...collapsed]));
    render();
  }

  /* ---------- rows ---------- */
  const rows = () => [...tree().querySelectorAll('.row')];
  const rowOf = (key) => rows().find((n) => n.dataset.key === key);
  const serverKey = (node) => node.classList.contains('server');

  /* A coloured line at the left for each group the row is inside of. */
  function guides(node, groups, margin) {
    groups.slice(0, MAX_INDENT + 1).forEach((g, depth) => {
      const line = el('span', { class: 'guide', 'aria-hidden': 'true', 'data-color': g.color || '', 'data-group': g.id });
      line.style.left = `${15 + depth * STEP - margin}px`;
      node.append(line);
    });
  }

  function groupRow(f, depth, open, count) {
    const margin = 4 + Math.min(depth, MAX_INDENT) * STEP;
    const more = el('button', { type: 'button', class: 'tool quiet group-menu', tabindex: '-1', 'aria-label': `Menu of group ${f.name}`, title: 'Group menu (Shift+F10)', 'aria-haspopup': 'menu' }, icon('ellipsis'));
    const node = el('div', {
      class: 'row folder', role: 'treeitem', tabindex: '-1', 'data-key': f.id, 'data-id': f.id, 'data-color': f.color || '',
      'aria-level': String(depth + 1), 'aria-expanded': String(open), title: f.color ? `${f.name} (${f.color} group)` : f.name,
    },
    el('span', { class: 'twisty', 'aria-hidden': 'true' }, icon('chevron-right')),
    el('span', { class: 'kind-icon', 'aria-hidden': 'true' }, icon('folder')),
    el('span', { class: 'label', text: f.name }),
    el('span', { class: 'count', text: String(count), title: plural(count, 'server') }),
    more);
    node.style.marginLeft = `${margin}px`;
    guides(node, chain(f.parentId).reverse(), margin);
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      select(node);
      const box = more.getBoundingClientRect();
      openMenu(node, box.left, box.bottom + 2, more);
    });
    return node;
  }

  function serverRow(s, depth, favorite = false) {
    const groups = favorite ? [] : chain(s.folderId).reverse();
    const margin = groups.length ? 32 + (Math.min(depth, MAX_INDENT + 1) - 1) * STEP : 6;
    const path = chain(s.folderId).map((f) => f.name).reverse().join(' / ');
    const node = el('div', {
      class: `row server${favorite ? ' fav' : ''}`, role: 'treeitem', tabindex: '-1', 'data-key': favorite ? `fav:${s.id}` : s.id, 'data-id': s.id,
      'aria-level': String(favorite ? 1 : depth + 1), title: `${address(s)}${path ? `\nGroup: ${path}` : ''}${s.note ? `\n${s.note}` : ''}`,
    },
    el('span', { class: 'kind-icon', 'aria-hidden': 'true' }, icon(s.kind === 'wsl' ? 'square-terminal' : 'server')),
    el('span', { class: 'label', text: s.name }),
    s.kind === 'wsl' ? el('span', { class: 'kind', text: 'WSL' }) : null,
    el('span', { class: 'connected-dot', role: 'img', 'aria-label': 'connected', title: 'Connected', hidden: true }));
    node.style.marginLeft = `${margin}px`;
    guides(node, groups, margin);
    return node;
  }

  const heading = (text, cls = '') => el('div', { class: `tree-heading ${cls}`, role: 'presentation', text });

  function render() {
    const box = tree();
    const q = query();
    const names = (s) => [s.name, s.host, s.distro, s.kind, s.username, s.note, ...chain(s.folderId).map((f) => f.name)];
    const matches = (s) => !q || names(s).some((v) => (v || '').toLowerCase().includes(q));
    const found = new Set(data.servers.filter(matches).map((s) => s.id));
    const seen = new Set();
    const nodes = [];
    /* Returns the number of servers inside, those of closed and nested groups too. */
    const walk = (parent, depth, visible) => {
      let count = 0;
      for (const f of childGroups(parent)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        const open = q ? true : !collapsed.has(f.id);
        const at = nodes.length;
        const inner = walk(f.id, depth + 1, visible && open);
        count += inner;
        if (!visible || (q && !inner)) continue;
        nodes.splice(at, 0, groupRow(f, depth, open, inner));
        /* The line of this group ends a little above the next one. */
        if (nodes.length > at + 1) nodes.at(-1).querySelector(`.guide[data-group="${f.id}"]`)?.classList.add('end');
      }
      for (const s of data.servers.filter((x) => parentOf(x.folderId) === parent && found.has(x.id)).sort(byName)) {
        count++;
        if (visible && parent !== null) nodes.push(serverRow(s, depth));
      }
      return count;
    };
    walk(null, 0, true);
    const loose = data.servers.filter((s) => !parentOf(s.folderId) && found.has(s.id)).sort(byName);
    const favorites = q ? [] : data.servers.filter((s) => s.favorite).sort(byName);
    const out = [];
    if (favorites.length) out.push(heading('Favorites'), ...favorites.map((s) => serverRow(s, 0, true)), el('hr', { class: 'tree-rule' }));
    out.push(...nodes);
    const apart = nodes.length > 0 || favorites.length > 0;
    if (apart && (loose.length || data.folders.length)) {
      const title = [el('hr', { class: 'tree-rule' }), heading(data.folders.length ? 'Without a group' : 'All servers', 'loose')];
      /* With nothing below it, the heading is only there to drop onto. */
      if (!loose.length) for (const n of title) n.classList.add('drop-only');
      out.push(...title);
    }
    out.push(...loose.map((s) => serverRow(s, 0)));
    if (!data.servers.length && !data.folders.length) out.push(el('p', { class: 'hint', text: 'No servers yet.' }));
    else if (q && !found.size) out.push(el('p', { class: 'hint', text: 'No matching servers.' }));
    if (App.settings.pinLocal && (!q || 'this pc'.includes(q))) out.unshift(pinned());

    const hadFocus = box.contains(document.activeElement);
    const top = box.scrollTop;
    box.replaceChildren(...out);
    box.scrollTop = top;
    if (!rowOf(cursor)) cursor = null;
    paint();
    if (hadFocus) box.querySelector('.row[tabindex="0"]')?.focus({ preventScroll: true });
    markConnected();

    $('#search-count').textContent = q ? `${found.size} of ${data.servers.length}` : '';
    $('#search-count').hidden = !q;
    $('#search-clear').hidden = !$('#search').value;
    $('#search-hint').hidden = !!$('#search').value;
  }

  /* "This PC": opens the local terminal used last. */
  function pinned() {
    const node = el('div', { class: 'row pinned', role: 'treeitem', tabindex: '-1', 'data-key': 'pc', 'aria-level': '1', title: 'Local terminal on this computer' },
      el('span', { class: 'kind-icon', 'aria-hidden': 'true' }, icon('square-terminal')), el('span', { class: 'label', text: 'This PC' }));
    node.style.marginLeft = '6px';
    return node;
  }

  /* Which servers have a connected tab. */
  function markConnected() {
    const on = new Set(Tabs.all().filter((t) => t.status === 'connected').map((t) => t.serverId));
    for (const node of tree().querySelectorAll('.row.server')) node.querySelector('.connected-dot').hidden = !on.has(node.dataset.id);
  }

  /* ---------- selection ---------- */
  function paint() {
    const list = rows();
    for (const node of list) {
      const selected = serverKey(node) ? chosen.has(node.dataset.id) : node.dataset.key === (chosenGroup || (cursor === 'pc' ? 'pc' : ''));
      node.classList.toggle('selected', selected);
      node.setAttribute('aria-selected', String(selected));
    }
    const at = list.find((n) => n.dataset.key === cursor) || list.find((n) => n.classList.contains('selected')) || list[0];
    for (const node of list) node.tabIndex = node === at ? 0 : -1;
  }

  function select(node) {
    chosen.clear();
    chosenGroup = null;
    if (serverKey(node)) chosen.add(node.dataset.id);
    else if (node.dataset.id) chosenGroup = node.dataset.id;
    cursor = anchor = node.dataset.key;
    paint();
  }
  function toggleChosen(node) {
    if (!serverKey(node)) return select(node);
    chosenGroup = null;
    if (!chosen.delete(node.dataset.id)) chosen.add(node.dataset.id);
    cursor = anchor = node.dataset.key;
    return paint();
  }
  /* The servers from the anchor to this row, as they stand in the list. */
  function extendTo(node) {
    const list = rows();
    let from = list.findIndex((n) => n.dataset.key === anchor);
    const to = list.indexOf(node);
    if (from < 0) from = to;
    chosen.clear();
    chosenGroup = null;
    for (const n of list.slice(Math.min(from, to), Math.max(from, to) + 1)) if (serverKey(n)) chosen.add(n.dataset.id);
    cursor = node.dataset.key;
    paint();
  }

  const chosenServers = () => data.servers.filter((s) => chosen.has(s.id));

  /* ---------- actions ---------- */
  const connect = (id) => Tabs.open(id);

  async function connectAll(list) {
    if (list.length > 5 && !(await confirmBox(`Connect to ${list.length} servers?`, [el('p', { text: 'A tab is opened for each of them.' })], 'Connect all'))) return;
    for (const s of list) await Tabs.open(s.id);
  }

  async function duplicateServer(s) {
    const copy = await api.duplicateServer(s.id);
    await reload();
    const secrets = [copy.hasPassword && 'password', copy.hasPassphrase && 'key passphrase'].filter(Boolean);
    if (secrets.length) toast(`The saved ${secrets.join(' and ')} of "${s.name}" ${secrets.length > 1 ? 'were' : 'was'} copied to the new entry too.`, 'info');
  }

  const describe = (items) => [items.servers.length && plural(items.servers.length, 'server'), items.folders.length && plural(items.folders.length, 'group')]
    .filter(Boolean).join(' and ');

  /* parentId null takes the entries out of their groups. */
  async function move(items, parentId) {
    const done = await api.moveItems(items, parentId);
    if (!done.servers && !done.folders) return;
    if (parentId) collapsed.delete(parentId);
    await reload();
    const moved = describe({ servers: { length: done.servers }, folders: { length: done.folders } });
    toast(`Moved ${moved} ${parentId ? `to ${folder(parentId)?.name}` : 'out of the groups'}.`, 'info', {
      label: 'Undo',
      run: () => guard(api.undoMove(done.token).then(reload)),
    });
  }

  async function removeServers(list) {
    if (!list.length) return;
    if (list.length === 1) {
      const [s] = list;
      const text = s.kind === 'wsl' ? `"${s.name}" will be removed. The distribution itself is not changed.` : `"${s.name}" and its saved password will be removed.`;
      if (await confirmBox('Delete server?', [el('p', { text })], 'Delete', true)) guard(api.removeServer(s.id).then(reload));
      return;
    }
    const body = [el('p', { text: 'These servers and their saved passwords will be removed:' }),
      el('ul', { class: 'names' }, list.slice(0, 10).map((s) => el('li', { text: s.name }))),
      list.length > 10 ? el('p', { class: 'hint', text: `…and ${list.length - 10} more.` }) : null];
    if (await confirmBox(`Delete ${list.length} servers?`, body, 'Delete', true)) guard(api.removeServers(list.map((s) => s.id)).then(reload));
  }

  async function newGroup(parentId = null) {
    const name = await askText('New group', 'Group name', '', 'Create');
    if (!name) return null;
    const made = await api.saveFolder({ name, parentId }).catch((e) => { toast(e.message); return null; });
    if (made) {
      if (parentId) collapsed.delete(parentId);
      await reload();
    }
    return made;
  }
  async function renameGroup(f) {
    const name = await askText('Rename group', 'Group name', f.name, 'Rename');
    if (name) guard(api.saveFolder({ id: f.id, name }).then(reload));
  }
  async function removeGroup(f) {
    const text = `"${f.name}" will be removed. Servers and groups inside it move up one level; none are deleted.`;
    if (await confirmBox('Delete group?', [el('p', { text })], 'Delete group', true)) guard(api.removeFolder(f.id).then(reload));
  }

  /* ---------- menus ---------- */
  function groupIcon(f) {
    return el('span', { class: 'kind-icon group-icon', 'data-color': f.color || '' }, icon('folder'));
  }

  /* Every group as a menu entry, indented as in the tree. */
  function groupEntries(run, without = []) {
    const out = [];
    const walk = (parent, depth, seen) => {
      for (const f of childGroups(parent)) {
        if (seen.has(f.id) || without.includes(f.id)) continue;
        seen.add(f.id);
        out.push({ label: f.name, icon: groupIcon(f), indent: Math.min(depth, MAX_INDENT), run: () => run(f.id) });
        walk(f.id, depth + 1, seen);
      }
    };
    walk(null, 0, new Set());
    return out;
  }

  function moveMenu(items) {
    const to = (parentId) => guard(move(items, parentId));
    const entries = groupEntries(to, items.folders);
    return [...entries, ...(entries.length ? [null] : []),
      { label: 'New group…', run: () => newGroup().then((made) => made && to(made.id)) },
      { label: 'No group', run: () => to(null) }];
  }

  function swatches(f) {
    const pick = (color) => { closeMenu(); guard(api.saveFolder({ id: f.id, color }).then(reload)); };
    return el('div', { class: 'swatches', role: 'group', 'aria-label': 'Color' }, [...COLORS, ''].map((color) => {
      const name = color ? color[0].toUpperCase() + color.slice(1) : 'No color';
      return el('button', { type: 'button', class: 'swatch', role: 'menuitemradio', 'aria-checked': String((f.color || '') === color), 'aria-label': name, title: name, onclick: () => pick(color) },
        el('span', { 'data-color': color }));
    }));
  }

  function menuFor(node) {
    if (node.dataset.key === 'pc') {
      return [{ label: 'Open terminal', run: () => Tabs.openLocal() }, { label: 'Unpin from the sidebar', run: () => guard(App.pinLocal(false)) }];
    }
    if (node.classList.contains('folder')) {
      const f = folder(node.dataset.id);
      return [
        { label: 'Rename…', key: 'F2', run: () => renameGroup(f) },
        { label: 'New group inside', run: () => newGroup(f.id) },
        { label: 'Add server here…', run: () => edit(null, f.id) },
        { label: 'Move to group', submenu: moveMenu({ servers: [], folders: [f.id] }) },
        null,
        { heading: 'Color' },
        { node: swatches(f) },
        null,
        { label: 'Delete group', key: 'Del', danger: true, run: () => removeGroup(f) },
      ];
    }
    const list = chosenServers();
    const ids = { servers: list.map((s) => s.id), folders: [] };
    if (list.length > 1) {
      return [
        { heading: `${list.length} servers selected` },
        { label: 'Connect all', run: () => guard(connectAll(list)) },
        { label: 'Move to group', submenu: moveMenu(ids) },
        { label: 'Export selected…', run: () => guard(exportConnections(ids.servers)) },
        null,
        { label: 'Delete…', key: 'Del', danger: true, run: () => removeServers(list) },
      ];
    }
    const s = server(node.dataset.id);
    return [
      { label: 'Connect', run: () => connect(s.id) },
      { label: 'Edit…', key: 'F2', run: () => edit(s) },
      { label: 'Duplicate', run: () => guard(duplicateServer(s)) },
      { label: s.favorite ? 'Remove from favorites' : 'Add to favorites', run: () => guard(api.setFavorite(s.id, !s.favorite).then(reload)) },
      { label: 'Move to group', submenu: moveMenu(ids) },
      { label: 'Export selected…', run: () => guard(exportConnections(ids.servers)) },
      null,
      { label: 'Delete', key: 'Del', danger: true, run: () => removeServers([s]) },
    ];
  }

  function openMenu(node, x, y, from) {
    popupMenu(x, y, menuFor(node), { from });
  }

  /* ---------- mouse and keyboard ---------- */
  let dragged = false;

  function onClick(e) {
    const node = e.target.closest('.row');
    if (!node || dragged) return;
    if (e.shiftKey && serverKey(node)) return extendTo(node);
    if (e.ctrlKey || e.metaKey) return toggleChosen(node);
    select(node);
    node.focus({ preventScroll: true });
    if (node.classList.contains('folder') && !query()) toggle(node.dataset.id);
    return undefined;
  }

  function onDoubleClick(e) {
    const node = e.target.closest('.row');
    if (!node || e.ctrlKey || e.shiftKey || e.metaKey || e.target.closest('button')) return;
    if (serverKey(node)) connect(node.dataset.id);
    else if (node.dataset.key === 'pc') Tabs.openLocal();
  }

  function onContextMenu(e) {
    const node = e.target.closest('.row');
    if (!node) return;
    e.preventDefault();
    /* A right click inside the selection acts on all of it. */
    if (!(serverKey(node) && chosen.has(node.dataset.id))) select(node);
    else { cursor = node.dataset.key; paint(); }
    openMenu(node, e.clientX, e.clientY);
  }

  function onKey(e) {
    const node = e.target.closest('.row');
    if (!node || e.altKey) return;
    const list = rows();
    const at = list.indexOf(node);
    const group = node.classList.contains('folder');
    const ctrl = e.ctrlKey || e.metaKey;
    const go = (to) => {
      if (!to) return;
      if (e.shiftKey) extendTo(to);
      else if (ctrl) { cursor = to.dataset.key; paint(); }
      else select(to);
      to.focus();
    };
    const key = e.shiftKey && e.key === 'F10' ? 'ContextMenu' : e.key;
    const handlers = {
      ArrowDown: () => go(list[at + 1]),
      ArrowUp: () => go(list[at - 1]),
      Home: () => go(list[0]),
      End: () => go(list.at(-1)),
      ArrowRight: () => {
        if (!group) return;
        if (node.getAttribute('aria-expanded') === 'false') toggle(node.dataset.id, true);
        else if (Number(list[at + 1]?.getAttribute('aria-level')) > Number(node.getAttribute('aria-level'))) go(list[at + 1]);
      },
      ArrowLeft: () => {
        if (group && node.getAttribute('aria-expanded') === 'true' && !query()) return toggle(node.dataset.id, false);
        const level = Number(node.getAttribute('aria-level'));
        return go(list.slice(0, at).reverse().find((n) => Number(n.getAttribute('aria-level')) < level && n.classList.contains('folder')));
      },
      Enter: () => {
        if (node.dataset.key === 'pc') Tabs.openLocal();
        else if (group) { if (!query()) toggle(node.dataset.id); }
        else if (chosen.size > 1 && chosen.has(node.dataset.id)) guard(connectAll(chosenServers()));
        else connect(node.dataset.id);
      },
      ' ': () => toggleChosen(node),
      F2: () => {
        if (group) renameGroup(folder(node.dataset.id));
        else if (node.dataset.id) edit(server(node.dataset.id));
      },
      Delete: () => {
        if (group) removeGroup(folder(node.dataset.id));
        else if (node.dataset.id) removeServers(chosen.has(node.dataset.id) ? chosenServers() : [server(node.dataset.id)]);
      },
      ContextMenu: () => {
        if (!(serverKey(node) && chosen.has(node.dataset.id))) select(node);
        const box = node.getBoundingClientRect();
        openMenu(node, box.left + 24, box.bottom);
        $('#menu [role^=menuitem]')?.focus();
      },
      Escape: () => select(node),
    };
    if (!handlers[key]) return;
    e.preventDefault();
    handlers[key]();
  }

  /* ---------- dragging ---------- */
  let drag = null;

  function onPointerDown(e) {
    const node = e.target.closest('.row');
    dragged = false;
    if (e.button !== 0 || !node || e.target.closest('button') || node.dataset.key === 'pc') return;
    drag = { node, x: e.clientX, y: e.clientY, started: false };
    for (const [type, fn] of DRAG_EVENTS) addEventListener(type, fn, true);
  }

  function startDrag() {
    const id = drag.node.dataset.id;
    if (drag.node.classList.contains('folder')) drag.items = { servers: [], folders: [id] };
    else {
      if (!chosen.has(id)) select(drag.node);
      drag.items = { servers: [...chosen], folders: [] };
    }
    drag.started = true;
    dragged = true;
    drag.label = el('div', { id: 'drag-label', role: 'status' });
    document.body.append(drag.label);
    tree().classList.add('dragging-over');
    document.body.classList.add('dragging-items');
    drag.scroll = setInterval(() => {
      const box = tree().getBoundingClientRect();
      const by = drag.lastY < box.top + 24 ? -10 : drag.lastY > box.bottom - 24 ? 10 : 0;
      if (by && drag.lastX < box.right) tree().scrollTop += by;
    }, 40);
  }

  /* The group under the pointer: an id, null for "out of the groups", undefined for no target. */
  function targetAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !tree().contains(hit)) return undefined;
    const node = hit.closest('.row');
    if (!node) return null;
    if (node.classList.contains('fav') || node.dataset.key === 'pc') return undefined;
    return node.classList.contains('folder') ? node.dataset.id : parentOf(server(node.dataset.id)?.folderId);
  }

  /* Whether dropping there would do anything, and is allowed. */
  function accepts(target) {
    if (target === undefined) return false;
    const { servers, folders } = drag.items;
    if (target && insideAny(target, folders)) return false;
    return servers.some((id) => parentOf(server(id)?.folderId) !== target) || folders.some((id) => parentOf(folder(id)?.parentId) !== target);
  }

  function showDrag() {
    const target = targetAt(drag.lastX, drag.lastY);
    const ok = accepts(target);
    drag.target = ok ? target : undefined;
    const what = describe(drag.items);
    drag.label.textContent = ok ? (target ? `${what} to ${folder(target).name}` : `${what} out of the groups`)
      : target && insideAny(target, drag.items.folders) ? 'A group cannot go into itself' : what;
    drag.label.classList.toggle('over', ok);
    drag.label.style.left = `${Math.min(drag.lastX + 12, innerWidth - drag.label.offsetWidth - 4)}px`;
    drag.label.style.top = `${Math.min(drag.lastY + 10, innerHeight - drag.label.offsetHeight - 4)}px`;
    for (const node of rows()) {
      const id = node.dataset.id;
      node.classList.toggle('dragging', serverKey(node) ? drag.items.servers.includes(id) : drag.items.folders.includes(id));
      node.classList.toggle('drop', ok && !!target && node.classList.contains('folder') && id === target);
    }
    tree().classList.toggle('drop-root', ok && target === null);
    /* A closed group opens when the pointer stays on it. */
    const closed = target && collapsed.has(target) && !insideAny(target, drag.items.folders) &&
      document.elementFromPoint(drag.lastX, drag.lastY)?.closest('.row')?.dataset.key === target ? target : null;
    if (closed !== drag.spring) {
      clearTimeout(drag.timer);
      drag.spring = closed;
      if (closed) drag.timer = setTimeout(() => { if (drag?.spring === closed) { toggle(closed, true); showDrag(); } }, SPRING_MS);
    }
  }

  function endDrag(drop) {
    if (!drag) return;
    const { started, items, target } = drag;
    clearInterval(drag.scroll);
    clearTimeout(drag.timer);
    drag.label?.remove();
    drag = null;
    for (const [type, fn] of DRAG_EVENTS) removeEventListener(type, fn, true);
    tree().classList.remove('dragging-over', 'drop-root');
    document.body.classList.remove('dragging-items');
    for (const node of rows()) node.classList.remove('dragging', 'drop');
    /* The click that follows the release is not a click on the row. */
    if (started) setTimeout(() => { dragged = false; });
    if (started && drop && target !== undefined) guard(move(items, target));
  }

  const DRAG_EVENTS = [
    ['pointermove', (e) => {
      if (!drag.started && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      if (!(e.buttons & 1)) return endDrag(false);
      if (!drag.started) startDrag();
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      return showDrag();
    }],
    ['pointerup', () => endDrag(true)],
    ['pointercancel', () => endDrag(false)],
    ['blur', (e) => { if (e.target === window) endDrag(false); }],
    ['keydown', (e) => {
      if (e.key !== 'Escape' || !drag.started) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag(false);
      dragged = true;
      addEventListener('pointerup', () => setTimeout(() => { dragged = false; }), { once: true, capture: true });
    }],
  ];

  function init() {
    const box = tree();
    box.addEventListener('click', onClick);
    box.addEventListener('dblclick', onDoubleClick);
    box.addEventListener('contextmenu', onContextMenu);
    box.addEventListener('keydown', onKey);
    box.addEventListener('pointerdown', onPointerDown);
    const search = $('#search');
    $('.search-box').prepend(icon('search'));
    $('#search-clear').append(icon('x', 14));
    const clear = () => { search.value = ''; render(); };
    search.addEventListener('input', render);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); if (search.value) clear(); else search.blur(); }
      if (e.key !== 'ArrowDown') return;
      e.preventDefault();
      const first = box.querySelector('.row.server') || box.querySelector('.row');
      if (first) { select(first); first.focus(); }
    });
    $('#search-clear').addEventListener('click', () => { clear(); search.focus(); });
  }

  /* ---------- import and export ---------- */
  const SIGN_IN = { password: 'Password', key: 'Key file', ask: 'Ask each time' };
  /* What a row of the import preview would bring along besides its address. */
  function importDetails(item) {
    const detail = (text, title, cls) => el('span', { class: cls, text, title });
    const out = [];
    if (item.kind !== 'wsl') out.push(detail(`Sign-in: ${SIGN_IN[item.auth]}`));
    if (item.networkKey) out.push(detail('Network key file: not imported', item.keyPath, 'warn'));
    else if (item.keyPath) out.push(detail(`Key file: ${item.keyPath.split(/[\\/]/).filter(Boolean).pop() || item.keyPath}`, item.keyPath));
    if (item.legacyAlgorithms) out.push(detail('Legacy algorithms'));
    if (item.startDir) out.push(detail(`Start folder: ${item.startDir}`, item.startDir));
    return el('span', { class: 'details' }, out);
  }

  /* The connections of the other version of this program on the same computer, read only. */
  function dermagaPasswords({ passwords, readable }) {
    const box = el('input', { type: 'checkbox', checked: passwords, disabled: !passwords });
    const hint = passwords ? 'Saved passwords and passphrases are read from Dermaga in this Windows account and saved again here.'
      : !readable ? 'Passwords are not carried over on this system. Each connection asks for its password once.'
        : 'Secure storage is not available on this computer, so passwords are not imported.';
    return { box, nodes: [el('label', { class: 'check' }, box, el('span', { text: 'Passwords' })), el('p', { class: 'hint', text: hint })] };
  }

  /* Said once, at the first start with an empty list. */
  async function offerImport() {
    const yes = await confirmBox('Import from Dermaga?', [el('p', {
      text: 'Dermaga is used on this computer. Its servers, groups and trusted keys can be copied here. Nothing in Dermaga is changed.',
    })], 'Show what would be imported');
    if (yes) await importFrom('dermaga');
  }

  async function importFrom(source) {
    let preview;
    try {
      preview = await ({ putty: api.importPutty, mtputty: api.importMtputty, file: api.importFile, wsl: api.importWsl, dermaga: api.importDermaga })[source]();
    } catch (e) { return toast(e.message); }
    if (!preview) return undefined;
    await App.secretsReady;
    if (!preview.items.length && source !== 'file') return toast(source === 'wsl' ? 'No WSL distributions to add.' : `No SSH sessions to import from ${preview.source}. Skipped: ${preview.skipped}.`, 'info');
    const boxes = preview.items.map((item) => el('input', { type: 'checkbox', checked: !item.duplicate }));
    const count = el('span', { class: 'hint' });
    const askPassword = !!preview.hasSecrets && App.info.secretsAvailable;
    const from = preview.fromDermaga ? dermagaPasswords(preview.fromDermaga) : null;
    const note = from ? 'Dermaga itself is not changed.' : !preview.hasSecrets ? (source === 'wsl' ? 'WSL connections need no password.' : source === 'file' ? 'This file has no passwords.' : 'Passwords are not imported.')
      : askPassword ? 'This file contains passwords.' : 'This file contains passwords, but secure storage is not available, so they are not imported.';
    const sync = () => { count.textContent = `${boxes.filter((b) => b.checked).length} of ${boxes.length} selected. Skipped: ${preview.skipped}. ${note}`; };
    const all = (value) => { for (const b of boxes) b.checked = value; sync(); };
    const list = el('div', { class: 'import-list', onchange: sync }, preview.items.map((item, i) => el('label', { class: 'import-row' },
      boxes[i],
      el('span', { class: 'label', title: [...item.folderPath, item.name].join(' / '), text: [...item.folderPath, item.name].join(' / ') }),
      el('span', { class: 'target', title: address(item), text: address(item) }),
      el('span', { class: 'tag', text: item.duplicate ? 'Already saved' : '' }),
      importDetails(item))));
    /* Only a suggestion for this window; the main process applies the choice. */
    const hasKeys = !from && preview.items.some((item) => (item.keyPath && !item.networkKey) || item.legacyAlgorithms);
    const includeKeys = el('input', { type: 'checkbox', checked: hasKeys && preview.source === 'PuTTY' });
    sync();
    const filePassword = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
    let result = null;
    await modal({
      title: `Import from ${preview.source}`,
      wide: true,
      cancelValue: false,
      body: [el('div', { class: 'inline' }, el('button', { type: 'button', text: 'Select all', onclick: () => all(true) }),
        el('button', { type: 'button', text: 'Select none', onclick: () => all(false) }), count), list,
      hasKeys ? el('label', { class: 'check' }, includeKeys, el('span', { text: 'Also import key files and legacy settings' })) : null,
      hasKeys ? el('p', { class: 'hint', text: 'Without this, servers that sign in with a key file will ask for a password instead.' }) : null,
      askPassword ? el('label', {}, el('span', { text: 'File password' }), secretField(filePassword)) : null,
      from ? from.nodes : null].flat(),
      buttons: [{ label: 'Cancel', value: false },
        askPassword ? { label: 'Import without passwords', value: 'plain' } : null,
        { label: 'Import', value: true, primary: true }].filter(Boolean),
      /* Importing while the dialog is open keeps it there for another try after a wrong password. */
      submit: async (value) => {
        const withPasswords = askPassword && value === true;
        if (withPasswords && !filePassword.value) return 'Enter the file password, or choose Import without passwords.';
        const indexes = boxes.map((b, n) => (b.checked ? n : -1)).filter((n) => n >= 0);
        result = from ? await api.importApply(preview.token, indexes, from.box.checked ? '' : null, true)
          : await api.importApply(preview.token, indexes, withPasswords ? filePassword.value : null, includeKeys.checked);
        return null;
      },
    }).promise;
    if (!result) return undefined;
    const n = result.servers;
    toast(`Imported ${n} server${n === 1 ? '' : 's'}${result.passwords ? `, ${result.passwords} with a saved password` : ''}.`, 'info');
    if (result.existing) toast(`${result.existing} already here and left as ${result.existing === 1 ? 'it is' : 'they are'}.`, 'info');
    if (result.unreadable) toast(`${result.unreadable} saved password${result.unreadable === 1 ? '' : 's'} could not be read. The server${result.unreadable === 1 ? ' asks' : 's ask'} for it when you connect.`);
    if (result.differing?.length) toast(`Dermaga has another key for ${result.differing.join(', ')}. The key trusted here stays.`);
    if (from) {
      /* The look comes over with the first import. */
      App.settings = await api.setSettings({});
      App.relayout();
    }
    return reload();
  }

  /*
   * "All servers" or "Selected servers", and for the latter a list with a tick per server and
   * per group. The list is only there while it is wanted.
   */
  function serverPicker(only, changed) {
    const ticked = new Set(only || []);
    const list = el('div', { class: 'export-list', role: 'group', 'aria-label': 'Servers to export', hidden: true });
    const radio = (text, value) => {
      const input = el('input', { type: 'radio', name: 'export-what', value, checked: value === (only ? 'some' : 'all') });
      return { input, label: el('label', { class: 'check' }, input, el('span', { text })) };
    };
    const all = radio('All servers', 'all');
    const some = radio('Selected servers', 'some');
    const tick = (name, depth, cls) => {
      const box = el('input', { type: 'checkbox' });
      const row = el('label', { class: `check ${cls}` }, box, el('span', { text: name, title: name }));
      row.style.paddingLeft = `${depth * 18}px`;
      return { box, row };
    };
    function fill() {
      const groups = [];
      const rows = [];
      const boxes = new Map();
      const sync = () => {
        for (const [id, box] of boxes) box.checked = ticked.has(id);
        for (const { box, ids } of groups) {
          const n = ids.filter((id) => ticked.has(id)).length;
          box.checked = !!n && n === ids.length;
          box.indeterminate = n > 0 && n < ids.length;
        }
        changed();
      };
      const add = (s, depth) => {
        const { box, row } = tick(s.name, depth, 'export-server');
        boxes.set(s.id, box);
        box.addEventListener('change', () => { if (box.checked) ticked.add(s.id); else ticked.delete(s.id); sync(); });
        rows.push(row);
        return s.id;
      };
      const inside = (id, seen = new Set()) => [
        ...data.servers.filter((s) => parentOf(s.folderId) === id).map((s) => s.id),
        ...childGroups(id).filter((f) => !seen.has(f.id) && seen.add(f.id)).flatMap((f) => inside(f.id, seen)),
      ];
      const tree = (parent, depth, seen) => {
        for (const f of childGroups(parent)) {
          if (seen.has(f.id) || !inside(f.id).length) continue;
          seen.add(f.id);
          const { box, row } = tick(f.name, depth, 'export-group');
          const ids = inside(f.id);
          box.addEventListener('change', () => { for (const id of ids) if (box.checked) ticked.add(id); else ticked.delete(id); sync(); });
          groups.push({ box, ids });
          rows.push(row);
          for (const s of data.servers.filter((x) => parentOf(x.folderId) === f.id).sort(byName)) add(s, depth + 1);
          tree(f.id, depth + 1, seen);
        }
      };
      tree(null, 0, new Set());
      const loose = data.servers.filter((s) => !parentOf(s.folderId)).sort(byName);
      if (loose.length && groups.length) rows.push(el('p', { class: 'hint', text: 'Without a group' }));
      for (const s of loose) add(s, 0);
      list.replaceChildren(...rows);
      sync();
    }
    const update = () => {
      list.hidden = !some.input.checked;
      if (some.input.checked) fill();
      else list.replaceChildren();
      changed();
    };
    for (const { input } of [all, some]) input.addEventListener('change', update);
    if (only) queueMicrotask(update);
    return {
      node: el('div', { class: 'export-what' }, all.label, some.label, list),
      all: () => all.input.checked,
      ids: () => data.servers.filter((s) => ticked.has(s.id)).map((s) => s.id),
    };
  }

  /* only: the ids of the servers ticked to begin with; without it everything is exported. */
  async function exportConnections(only = null) {
    await App.secretsReady;
    const available = App.info.secretsAvailable;
    const include = el('input', { type: 'checkbox', disabled: !available });
    const secret = () => el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
    const first = secret();
    const again = secret();
    const labelled = (text, input) => el('label', {}, el('span', { text }), secretField(input));
    const fields = el('div', { class: 'modal-body', hidden: true },
      labelled('File password (at least 10 characters)', first), labelled('Repeat the file password', again),
      el('p', { class: 'hint', text: 'The file password cannot be recovered. Without it the passwords in the file cannot be read.' }));
    include.addEventListener('change', () => { fields.hidden = !include.checked; if (include.checked) first.focus(); });
    /* What was said about the choice goes away once the choice changes. */
    const picker = serverPicker(only, () => {
      say();
      const error = picker.node.closest('form')?.querySelector('.form-error');
      if (error) error.hidden = true;
    });
    const about = el('p');
    const say = () => {
      const n = picker.ids().length;
      const what = picker.all() ? 'your groups and servers'
        : !n ? 'the servers you tick and their groups' : `the ${n === 1 ? 'selected server and its groups' : `${n} selected servers and their groups`}`;
      about.textContent = `Saves ${what} to a file. Private key files and trusted host keys are not included.`;
    };
    say();
    let result = null;
    await modal({
      title: only ? 'Export selected' : 'Export connections',
      cancelValue: false,
      focus: null,
      body: [about, picker.node,
        el('label', { class: 'check' }, include, el('span', { text: 'Include saved passwords' })),
        available ? null : el('p', { class: 'hint', text: 'Secure storage is not available on this computer, so there are no saved passwords to include.' }),
        fields],
      buttons: [{ label: 'Cancel', value: false }, { label: 'Export…', value: true, primary: true }],
      submit: async () => {
        if (!picker.all() && !picker.ids().length) return 'Tick at least one server.';
        if (include.checked && first.value.length < 10) return 'The file password must have at least 10 characters.';
        if (include.checked && first.value !== again.value) return 'The two file passwords are not the same.';
        result = await api.exportConnections(include.checked, include.checked ? first.value : '', picker.all() ? null : picker.ids());
        return null;
      },
    }).promise;
    if (!result) return;
    const n = result.servers;
    toast(`Exported ${n} server${n === 1 ? '' : 's'}${result.passwords ? ` and ${result.passwords} saved password${result.passwords === 1 ? '' : 's'}` : ''}.`, 'info');
  }

  function importMenu(from) {
    const box = from.getBoundingClientRect();
    popupMenu(box.left, box.bottom + 4, [
      App.info.platform === 'win32' ? { label: 'From PuTTY', run: () => importFrom('putty') } : false,
      { label: 'From MTPuTTY file…', run: () => importFrom('mtputty') },
      { label: 'Dermaga file…', run: () => importFrom('file') },
      App.info.oldDermaga ? { label: 'From Dermaga on this computer', run: () => importFrom('dermaga') } : false,
      App.info.wsl ? { label: 'WSL distributions', run: () => importFrom('wsl') } : false,
      null,
      { label: 'Export connections…', run: () => guard(exportConnections()) },
    ].filter((item) => item !== false), { from });
  }

  /* The groups as options of a select, indented as in the tree. */
  function groupOptions(current) {
    const out = [el('option', { value: '', text: 'No group' })];
    const walk = (parent, depth, seen) => {
      for (const f of childGroups(parent)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(el('option', { value: f.id, text: `${'\u00a0\u00a0'.repeat(depth)}${f.name}`, selected: f.id === current }));
        walk(f.id, depth + 1, seen);
      }
    };
    walk(null, 0, new Set());
    return out;
  }

  const edit = async (s, folderId) => {
    const saved = await ServerForm.edit(s, folderId, groupOptions);
    if (!saved) return;
    chosen.clear();
    chosen.add(saved);
    chosenGroup = null;
    cursor = anchor = saved;
    await reload();
  };

  /* What the rail says about a server: its group and that group's colour. */
  const groupOf = (id) => {
    const f = folder(server(id)?.folderId);
    return f ? { name: f.name, color: f.color || '' } : null;
  };

  return {
    init, reload, render, edit, newGroup, importMenu, offerImport, markConnected, groupOf,
    server: (id) => server(id),
    count: () => data.servers.length,
    servers: () => data.servers,
    name: (id) => server(id)?.name,
    address: (id) => { const s = server(id); return s ? address(s) : ''; },
  };
})();
