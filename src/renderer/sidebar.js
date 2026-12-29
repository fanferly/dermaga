// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Sidebar = (() => {
  let data = { folders: [], servers: [] };
  let selected = null;
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')); } catch { /* start expanded */ }

  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

  async function reload() {
    data = await api.listServers();
    render();
    Tabs.renderEmpty();
  }

  const address = (s) => (s.kind === 'wsl' ? `${s.username ? `${s.username}@` : ''}${s.distro} (WSL)` : `${s.username ? `${s.username}@` : ''}${s.host}:${s.port}`);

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

  async function duplicateServer(server) {
    const copy = await api.duplicateServer(server.id);
    await reload();
    const secrets = [copy.hasPassword && 'password', copy.hasPassphrase && 'key passphrase'].filter(Boolean);
    if (secrets.length) toast(`The saved ${secrets.join(' and ')} of "${server.name}" ${secrets.length > 1 ? 'were' : 'was'} copied to the new entry too.`, 'info');
  }

  function toggle(id) {
    if (!collapsed.delete(id)) collapsed.add(id);
    localStorage.setItem('collapsed', JSON.stringify([...collapsed]));
    render();
  }

  function row(kind, item, depth, extra) {
    const node = el('div', {
      class: `row ${kind}${selected === item.id ? ' selected' : ''}`,
      role: 'treeitem',
      tabindex: '0',
      'data-id': item.id,
      title: kind === 'server' ? `${address(item)}${item.note ? `\n${item.note}` : ''}` : item.name,
    }, extra);
    node.style.paddingLeft = `${8 + depth * 14}px`;
    const select = () => {
      selected = item.id;
      for (const n of $('#tree').children) n.classList.toggle('selected', n === node);
    };
    const open = () => (kind === 'server' ? Tabs.open(item.id) : toggle(item.id));
    node.addEventListener('click', () => { select(); if (kind === 'folder') toggle(item.id); });
    if (kind === 'server') node.addEventListener('dblclick', open);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); open(); }
      if (kind === 'server' && e.key === 'F2') edit(item);
      if (kind === 'server' && e.key === 'Delete') removeServer(item);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        (e.key === 'ArrowDown' ? node.nextElementSibling : node.previousElementSibling)?.focus();
      }
    });
    node.addEventListener('focus', select);
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      select();
      popupMenu(e.clientX, e.clientY, kind === 'server' ? [
        { label: 'Connect', run: open },
        { label: 'Edit…', key: 'F2', run: () => edit(item) },
        { label: 'Duplicate', run: () => guard(duplicateServer(item)) },
        null,
        { label: 'Delete', danger: true, run: () => removeServer(item) },
      ] : [
        { label: 'Add server here…', run: () => edit(null, item.id) },
        { label: 'New subfolder…', run: () => newFolder(item.id) },
        { label: 'Rename…', run: () => renameFolder(item) },
        null,
        { label: 'Delete folder', danger: true, run: () => removeFolder(item) },
      ]);
    });
    return node;
  }

  function render() {
    const tree = $('#tree');
    const query = $('#search').value.trim().toLowerCase();
    const matches = (s) => !query || [s.name, s.host, s.distro, s.kind, s.username, s.note].some((v) => (v || '').toLowerCase().includes(query));
    const ids = new Set(data.folders.map((f) => f.id));
    const parentOf = (v) => (v && ids.has(v) ? v : null);
    const nodes = [];
    const walk = (parent, depth, seen) => {
      let count = 0;
      for (const f of data.folders.filter((x) => parentOf(x.parentId) === parent).sort(byName)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        const open = query ? true : !collapsed.has(f.id);
        const at = nodes.length;
        const found = walk(f.id, depth + 1, seen);
        if (query && !found) continue;
        if (!open) nodes.length = at;
        nodes.splice(at, 0, row('folder', f, depth, [el('span', { class: 'twisty', text: open ? '▾' : '▸' }), el('span', { class: 'kind-icon' }, icon('folder', 14)), el('span', { class: 'label', text: f.name })]));
        nodes[at].setAttribute('aria-expanded', String(open));
        count += found;
      }
      for (const s of data.servers.filter((x) => parentOf(x.folderId) === parent && matches(x)).sort(byName)) {
        nodes.push(row('server', s, depth, [el('span', { class: 'kind-icon' }, icon(s.kind === 'wsl' ? 'square-terminal' : 'server', 14)), el('span', { class: 'label', text: s.name }),
          s.kind === 'wsl' ? el('span', { class: 'kind', text: 'WSL' }) : null]));
        count++;
      }
      return count;
    };
    walk(null, 0, new Set());
    if (!nodes.length) nodes.push(el('p', { class: 'hint', text: query ? 'No matching servers.' : 'No servers yet.' }));
    if (App.settings.pinLocal && (!query || 'this pc'.includes(query))) nodes.unshift(pinned());
    tree.replaceChildren(...nodes);
  }

  /* "This PC": opens the local terminal used last. */
  function pinned() {
    const node = el('div', { class: 'row pinned', role: 'treeitem', tabindex: '0', title: 'Local terminal on this computer' },
      el('span', { class: 'kind-icon' }, icon('square-terminal', 14)), el('span', { class: 'label', text: 'This PC' }));
    const open = () => Tabs.openLocal();
    node.style.paddingLeft = '8px';
    node.addEventListener('dblclick', open);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); open(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); node.nextElementSibling?.focus(); }
    });
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      popupMenu(e.clientX, e.clientY, [{ label: 'Open terminal', run: open }, { label: 'Unpin from the sidebar', run: () => guard(App.pinLocal(false)) }]);
    });
    return node;
  }

  function folderOptions(current) {
    const out = [el('option', { value: '', text: '(no folder)' })];
    const walk = (parent, depth, seen) => {
      for (const f of data.folders.filter((x) => (x.parentId || null) === parent).sort(byName)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(el('option', { value: f.id, text: `${'\u00a0\u00a0'.repeat(depth)}${f.name}`, selected: f.id === current }));
        walk(f.id, depth + 1, seen);
      }
    };
    walk(null, 0, new Set());
    return out;
  }

  /* A WSL connection has no address or sign-in to set. */
  async function editWsl(s) {
    const field = (label, control) => el('label', { class: 'full' }, el('span', { text: label }), control);
    const input = (value, props = {}) => el('input', { type: 'text', value: String(value ?? ''), spellcheck: 'false', ...props });
    const name = input(s.name, { placeholder: 'Same as the distribution' });
    const distro = input(s.distro);
    const username = input(s.username, { placeholder: 'Default user of the distribution' });
    const folder = el('select', {}, folderOptions(s.folderId));
    const startDir = input(s.startDir, { placeholder: 'Home folder' });
    const note = el('textarea', { rows: 2 });
    note.value = s.note || '';
    const ok = await modal({
      title: 'Edit WSL connection',
      body: [el('div', { class: 'grid' }, field('Name', name), field('Distribution', distro), field('User name', username),
        field('Folder', folder), field('Start folder for files', startDir), field('Note', note))],
      wide: true,
      cancelValue: false,
      focus: name,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }],
      submit: async () => {
        await api.saveServer({ id: s.id, kind: 'wsl', name: name.value, distro: distro.value, username: username.value,
          folderId: folder.value || null, startDir: startDir.value, note: note.value });
      },
    }).promise;
    if (ok) { selected = s.id; await reload(); }
  }

  async function edit(server, folderId) {
    if (server?.kind === 'wsl') return editWsl(server);
    const s = server || { name: '', host: '', port: 22, username: '', auth: 'password', keyPath: '', startDir: '', folderId: folderId || null, note: '' };
    await App.secretsReady;
    const canStore = App.info.secretsAvailable;
    const field = (label, control, cls = '') => el('label', { class: cls }, el('span', { text: label }), control);
    const input = (value, props = {}) => el('input', { type: 'text', value: String(value ?? ''), spellcheck: 'false', ...props });
    const name = input(s.name, { placeholder: 'Same as host' });
    const host = input(s.host);
    const port = input(s.port, { inputmode: 'numeric' });
    const username = input(s.username, { placeholder: 'Ask when connecting' });
    const folder = el('select', {}, folderOptions(s.folderId));
    const auth = el('select', {}, [['password', 'Password'], ['key', 'Private key'], ['ask', 'Always ask for password']]
      .map(([value, text]) => el('option', { value, text, selected: value === s.auth })));
    const keyPath = input(s.keyPath);
    const browse = el('button', { type: 'button', text: 'Browse…', onclick: () => guard(api.chooseKeyFile().then((p) => { if (p) keyPath.value = p; })) });
    const secretInput = (has) => input('', { type: 'password', autocomplete: 'off', placeholder: has ? 'Saved. Leave empty to keep it' : 'Optional' });
    const password = secretInput(s.hasPassword);
    const passphrase = secretInput(s.hasPassphrase);
    const forgetPassword = el('input', { type: 'checkbox' });
    const forgetPassphrase = el('input', { type: 'checkbox' });
    const check = (box, text) => el('label', { class: 'check full' }, box, el('span', { text }));
    const startDir = input(s.startDir, { placeholder: 'Home folder' });
    const legacy = el('input', { type: 'checkbox', checked: !!s.legacyAlgorithms });
    const note = el('textarea', { rows: 2 });
    note.value = s.note || '';

    const passwordRows = canStore
      ? [field('Password', secretField(password), 'full'), s.hasPassword ? check(forgetPassword, 'Forget the saved password') : null]
      : [el('p', { class: 'hint full', text: 'Secure storage is not available on this computer, so passwords are not saved. You will be asked when connecting.' })];
    const keyRows = [
      field('Key file', el('div', { class: 'inline' }, keyPath, browse), 'full'),
      canStore ? field('Key passphrase', secretField(passphrase), 'full') : null,
      s.hasPassphrase ? check(forgetPassphrase, 'Forget the saved passphrase') : null,
    ];
    const passwordBox = el('div', { class: 'grid full' }, passwordRows);
    const keyBox = el('div', { class: 'grid full' }, keyRows);
    const sync = () => { passwordBox.hidden = auth.value !== 'password'; keyBox.hidden = auth.value !== 'key'; };
    auth.addEventListener('change', sync);
    sync();

    const body = el('div', { class: 'grid' },
      field('Name', name, 'full'),
      field('Host', host, 'span3'), field('Port', port),
      field('User name', username, 'half'), field('Folder', folder, 'half'),
      field('Authentication', auth, 'full'), passwordBox, keyBox,
      field('Start folder for files', startDir, 'full'),
      check(legacy, 'Legacy algorithms (only for old servers)'),
      field('Note', note, 'full'));

    let id = null;
    const ok = await modal({
      title: server ? 'Edit server' : 'Add server',
      body: [body],
      wide: true,
      cancelValue: false,
      focus: host.value ? name : host,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }],
      submit: async () => {
        id = await api.saveServer({
          id: server?.id, name: name.value, host: host.value, port: port.value.trim(), username: username.value,
          folderId: folder.value || null, auth: auth.value, keyPath: keyPath.value, startDir: startDir.value,
          legacyAlgorithms: legacy.checked, note: note.value,
        }, {
          password: password.value, passphrase: passphrase.value,
          forgetPassword: forgetPassword.checked, forgetPassphrase: forgetPassphrase.checked,
        });
      },
    }).promise;
    if (ok) { selected = id; await reload(); }
    return undefined;
  }

  async function removeServer(server) {
    if (await confirmBox('Delete server?', [el('p', { text: server.kind === 'wsl' ? `"${server.name}" will be removed. The distribution itself is not changed.` : `"${server.name}" and its saved password will be removed.` })], 'Delete', true)) {
      guard(api.removeServer(server.id).then(reload));
    }
  }
  async function newFolder(parentId = null) {
    const name = await askText('New folder', 'Folder name', '', 'Create');
    if (name) guard(api.saveFolder({ name, parentId }).then(reload));
  }
  async function renameFolder(folder) {
    const name = await askText('Rename folder', 'Folder name', folder.name, 'Rename');
    if (name) guard(api.saveFolder({ id: folder.id, name }).then(reload));
  }
  async function removeFolder(folder) {
    const text = `"${folder.name}" will be removed. Servers and subfolders inside it move up one level; none are deleted.`;
    if (await confirmBox('Delete folder?', [el('p', { text })], 'Delete folder', true)) guard(api.removeFolder(folder.id).then(reload));
  }

  async function importFrom(source) {
    let preview;
    try {
      preview = await ({ putty: api.importPutty, mtputty: api.importMtputty, file: api.importFile, wsl: api.importWsl })[source]();
    } catch (e) { return toast(e.message); }
    if (!preview) return undefined;
    await App.secretsReady;
    if (!preview.items.length && source !== 'file') return toast(source === 'wsl' ? 'No WSL distributions to add.' : `No SSH sessions to import from ${preview.source}. Skipped: ${preview.skipped}.`, 'info');
    const boxes = preview.items.map((item) => el('input', { type: 'checkbox', checked: !item.duplicate }));
    const count = el('span', { class: 'hint' });
    const askPassword = !!preview.hasSecrets && App.info.secretsAvailable;
    const note = !preview.hasSecrets ? (source === 'wsl' ? 'WSL connections need no password.' : source === 'file' ? 'This file has no passwords.' : 'Passwords are not imported.')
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
    const hasKeys = preview.items.some((item) => (item.keyPath && !item.networkKey) || item.legacyAlgorithms);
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
      askPassword ? el('label', {}, el('span', { text: 'File password' }), secretField(filePassword)) : null],
      buttons: [{ label: 'Cancel', value: false },
        askPassword ? { label: 'Import without passwords', value: 'plain' } : null,
        { label: 'Import', value: true, primary: true }].filter(Boolean),
      /* Importing while the dialog is open keeps it there for another try after a wrong password. */
      submit: async (value) => {
        const withPasswords = askPassword && value === true;
        if (withPasswords && !filePassword.value) return 'Enter the file password, or choose Import without passwords.';
        const indexes = boxes.map((b, n) => (b.checked ? n : -1)).filter((n) => n >= 0);
        result = await api.importApply(preview.token, indexes, withPasswords ? filePassword.value : null, includeKeys.checked);
        return null;
      },
    }).promise;
    if (!result) return undefined;
    const n = result.servers;
    toast(`Imported ${n} server${n === 1 ? '' : 's'}${result.passwords ? `, ${result.passwords} with a saved password` : ''}.`, 'info');
    return reload();
  }

  async function exportConnections() {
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
    let result = null;
    await modal({
      title: 'Export connections',
      cancelValue: false,
      focus: null,
      body: [el('p', { text: 'Saves your folders and servers to a file. Private key files and trusted host keys are not included.' }),
        el('label', { class: 'check' }, include, el('span', { text: 'Include saved passwords' })),
        available ? null : el('p', { class: 'hint', text: 'Secure storage is not available on this computer, so there are no saved passwords to include.' }),
        fields],
      buttons: [{ label: 'Cancel', value: false }, { label: 'Export…', value: true, primary: true }],
      submit: async () => {
        if (include.checked && first.value.length < 10) return 'The file password must have at least 10 characters.';
        if (include.checked && first.value !== again.value) return 'The two file passwords are not the same.';
        result = await api.exportConnections(include.checked, include.checked ? first.value : '');
        return null;
      },
    }).promise;
    if (!result) return;
    const n = result.servers;
    toast(`Exported ${n} server${n === 1 ? '' : 's'}${result.passwords ? ` and ${result.passwords} saved password${result.passwords === 1 ? '' : 's'}` : ''}.`, 'info');
  }

  function importMenu(anchor) {
    const box = anchor.getBoundingClientRect();
    popupMenu(box.left, box.bottom + 4, [
      App.info.platform === 'win32' ? { label: 'From PuTTY', run: () => importFrom('putty') } : false,
      { label: 'From MTPuTTY file…', run: () => importFrom('mtputty') },
      { label: 'Dermaga file…', run: () => importFrom('file') },
      App.info.wsl ? { label: 'WSL distributions', run: () => importFrom('wsl') } : false,
      null,
      { label: 'Export connections…', run: () => guard(exportConnections()) },
    ].filter((item) => item !== false));
  }

  return { reload, render, edit, newFolder, importMenu, count: () => data.servers.length, name: (id) => data.servers.find((s) => s.id === id)?.name };
})();
