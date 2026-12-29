// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The dialog that adds or edits a server, with its connection test and the choice of the
 * start folder on the server. Nothing here saves anything until Save is pressed.
 */
const ServerForm = (() => {
  let requests = 0;
  const newRequest = () => `form-${++requests}`;

  const field = (label, control, cls = 'c12') => el('label', { class: cls }, el('span', { text: label }), control);
  const input = (value, props = {}) => el('input', { type: 'text', value: String(value ?? ''), spellcheck: 'false', ...props });
  const check = (box, text, cls = '') => el('label', { class: `check ${cls}` }, box, el('span', { text }));

  /* A folder under the home folder is written with "~", so it also fits another account. */
  const withTilde = (path, home) => (path === home ? '~' : home !== '/' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);

  /* Lists folders on the server. Resolves with the chosen one, or null. */
  async function browse(values, start) {
    const request = newRequest();
    let current = null;
    let home = '';
    let asked = 0;
    let closed = false;
    const where = el('code', { class: 'browse-path', text: 'Connecting…' });
    const list = el('div', { class: 'browse-list', role: 'listbox', 'aria-label': 'Folders' });
    const note = el('p', { class: 'hint browse-note', role: 'status' });
    const up = el('button', { type: 'button', class: 'tool', 'aria-label': 'Up', title: 'Up one folder (Backspace)', disabled: true }, icon('arrow-up'));
    const toHome = el('button', { type: 'button', class: 'tool', 'aria-label': 'Home', title: 'Home folder', disabled: true }, icon('house'));
    const body = el('div', { class: 'browse' }, el('div', { class: 'inline' }, up, toHome, where), list, note);

    const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
    const child = (path, name) => `${path === '/' ? '' : path}/${name}`;
    let use;

    function show(listed) {
      current = listed.path;
      home = listed.home;
      where.textContent = current;
      where.title = current;
      up.disabled = current === '/';
      toHome.disabled = false;
      use.disabled = false;
      const items = listed.folders.map((name) => el('button', { type: 'button', role: 'option', tabindex: '-1', title: name, onclick: () => go(child(current, name)) },
        icon('folder'), el('span', { class: 'label', text: name })));
      if (items[0]) items[0].tabIndex = 0;
      list.replaceChildren(...items);
      note.textContent = listed.missing ? 'The start folder was not found, so this is your home folder.'
        : listed.more ? `${listed.more} more folders are not shown.` : items.length ? '' : 'No folders in here.';
      (items[0] || use).focus();
    }

    async function go(path) {
      const turn = ++asked;
      note.textContent = 'Reading…';
      try {
        const listed = await api.browseList(request, path);
        if (turn === asked && !closed) show(listed);
      } catch (e) {
        if (turn === asked && !closed) note.textContent = `⚠ ${e.message}`;
      }
    }

    up.addEventListener('click', () => go(parent(current)));
    toHome.addEventListener('click', () => go(home));
    list.addEventListener('keydown', (e) => {
      const items = [...list.children];
      const at = items.indexOf(document.activeElement);
      const to = { ArrowDown: items[at + 1], ArrowUp: items[at - 1], Home: items[0], End: items.at(-1) }[e.key];
      if (e.key === 'Backspace' && !up.disabled) { e.preventDefault(); go(parent(current)); }
      if (!to) return;
      e.preventDefault();
      for (const item of items) item.tabIndex = item === to ? 0 : -1;
      to.focus();
    });

    const box = modal({
      title: 'Choose the start folder',
      cls: 'browse-dialog',
      body: [body],
      cancelValue: false,
      focus: null,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Use this folder', value: true, primary: true }],
    });
    use = [...document.querySelectorAll('dialog.browse-dialog button[type=submit]')].at(-1);
    use.disabled = true;

    api.browseOpen(request, values.server, values.secret, start).then((listed) => { if (!closed) show(listed); }, (e) => {
      if (closed) return;
      where.textContent = 'Not connected';
      note.textContent = `⚠ ${e.message}`;
      note.classList.add('form-error');
    });
    const ok = await box.promise;
    closed = true;
    api.browseClose(request).catch(() => {});
    return ok && current ? withTilde(current, home) : null;
  }

  /* The "Test connection" button and the line that tells the result. */
  function tester(values) {
    let running = null;
    const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
    const text = el('span', { class: 'text' });
    const stop = el('button', { type: 'button', class: 'stop', text: 'Stop test', hidden: true });
    const line = el('div', { class: 'test-status', role: 'status' }, dot, text, stop);
    const button = el('button', { type: 'button', text: 'Test connection' });
    const set = (state, message) => {
      line.dataset.state = state;
      text.textContent = message;
      text.title = message;
    };
    const busy = (on) => {
      button.disabled = on;
      button.textContent = on ? 'Testing…' : 'Test connection';
      stop.hidden = !on;
    };
    const idle = () => set('idle', 'Not tested yet');
    const halt = () => {
      if (!running) return;
      api.stopServerTest(running).catch(() => {});
      running = null;
      busy(false);
    };
    button.addEventListener('click', async () => {
      const { server, secret, name } = values();
      const request = newRequest();
      running = request;
      busy(true);
      set('busy', `Connecting to ${name}…`);
      let result;
      try { result = await api.testServer(request, server, secret); } catch (e) { result = { ok: false, message: e.message }; }
      if (running !== request) return;
      running = null;
      busy(false);
      set(result.ok ? 'ok' : result.cancelled ? 'idle' : 'bad', result.message);
      button.focus();
    });
    stop.addEventListener('click', () => { halt(); set('idle', 'Test stopped.'); button.focus(); });
    idle();
    return { button, line, halt, changed: () => { if (!running && line.dataset.state !== 'idle') idle(); } };
  }

  /* Resolves with the id of the saved server, or null. */
  async function edit(server, folderId, groupOptions) {
    const wsl = server?.kind === 'wsl';
    const s = server || { name: '', host: '', port: 22, username: '', auth: 'password', keyPath: '', startDir: '', folderId: folderId || null, note: '' };
    await App.secretsReady;
    const canStore = App.info.secretsAvailable;
    const name = input(s.name, { placeholder: wsl ? 'Same as the distribution' : 'Same as host' });
    const folder = el('select', {}, groupOptions(s.folderId));
    const startDir = input(s.startDir, { placeholder: 'Home folder' });
    const inTerminal = el('input', { type: 'checkbox', checked: !!s.startInTerminal });
    const note = el('textarea', { rows: 2 });
    note.value = s.note || '';

    let fields;
    let values;
    if (wsl) {
      /* A WSL connection has no address or sign-in to set. */
      const distro = input(s.distro);
      const username = input(s.username, { placeholder: 'Default user of the distribution' });
      fields = [field('Distribution', distro, 'c6'), field('User name', username, 'c6')];
      values = () => ({ name: distro.value, server: { kind: 'wsl', distro: distro.value, username: username.value }, secret: {} });
    } else {
      const host = input(s.host);
      const port = input(s.port, { inputmode: 'numeric' });
      const username = input(s.username, { placeholder: 'Ask when connecting' });
      const auth = el('select', {}, [['password', 'Password'], ['key', 'Private key'], ['ask', 'Ask every time']]
        .map(([value, text]) => el('option', { value, text, selected: value === s.auth })));
      const keyPath = input(s.keyPath);
      const choose = el('button', { type: 'button', text: 'Browse…', 'aria-label': 'Browse for the key file', onclick: () => guard(api.chooseKeyFile().then((p) => {
        if (!p) return;
        keyPath.value = p;
        keyPath.dispatchEvent(new Event('input', { bubbles: true }));
      })) });
      const secretInput = (has) => input('', { type: 'password', autocomplete: 'off', placeholder: has ? 'Saved. Leave empty to keep it' : 'Optional' });
      const password = secretInput(s.hasPassword);
      const passphrase = secretInput(s.hasPassphrase);
      const forgetPassword = el('input', { type: 'checkbox' });
      const forgetPassphrase = el('input', { type: 'checkbox' });
      const legacy = el('input', { type: 'checkbox', checked: !!s.legacyAlgorithms });
      const passwordBox = el('div', { class: 'fgrid c12' }, canStore
        ? [field('Password', secretField(password)), s.hasPassword ? check(forgetPassword, 'Forget the saved password', 'c12') : null]
        : [el('p', { class: 'hint c12', text: 'Secure storage is not available on this computer, so passwords are not saved. You will be asked when connecting.' })]);
      const keyBox = el('div', { class: 'fgrid c12' },
        field('Key file', el('div', { class: 'inline' }, keyPath, choose)),
        canStore ? field('Key passphrase', secretField(passphrase)) : null,
        s.hasPassphrase ? check(forgetPassphrase, 'Forget the saved passphrase', 'c12') : null);
      const sync = () => { passwordBox.hidden = auth.value !== 'password'; keyBox.hidden = auth.value !== 'key'; };
      auth.addEventListener('change', sync);
      sync();
      fields = [field('Host', host, 'c9'), field('Port', port, 'c3'), field('User name', username, 'c6'), field('Sign in with', auth, 'c6'), passwordBox, keyBox];
      values = () => ({
        name: host.value.trim() || 'the server',
        server: { host: host.value, port: port.value.trim(), username: username.value, auth: auth.value, keyPath: keyPath.value, legacyAlgorithms: legacy.checked },
        secret: {
          password: auth.value === 'password' ? password.value : '', passphrase: auth.value === 'key' ? passphrase.value : '',
          forgetPassword: forgetPassword.checked, forgetPassphrase: forgetPassphrase.checked,
        },
      });
      fields.legacy = check(legacy, 'Allow old, weaker encryption (only when an old server refuses to connect)');
    }

    /* Everything the form says, with the parts for a test and a folder list. */
    const all = () => {
      const v = values();
      v.server = { ...v.server, id: server?.id, name: name.value, folderId: folder.value || null, startDir: startDir.value, startInTerminal: inTerminal.checked, note: note.value };
      return v;
    };
    const test = tester(all);
    const browseButton = el('button', { type: 'button', text: 'Browse server…', onclick: async () => {
      test.halt();
      const chosen = await browse(all(), startDir.value.trim());
      if (chosen === null) return;
      startDir.value = chosen;
      startDir.dispatchEvent(new Event('input', { bubbles: true }));
    } });

    const body = el('div', { class: 'server-fields' },
      el('div', { class: 'fgrid' }, field('Name', name, 'c7'), field('Group', folder, 'c5'), fields),
      el('div', { class: 'start-folder' },
        el('div', { class: 'start-row' }, field('Start folder', startDir), browseButton),
        el('p', { class: 'hint', text: '~ is your home folder on the server. Empty means the home folder.' }),
        check(inTerminal, 'Open the terminal in this folder too'),
        fields.legacy || null),
      field('Note', note, ''),
      test.line);
    body.addEventListener('input', test.changed);
    body.addEventListener('change', test.changed);

    let id = null;
    const ok = await modal({
      title: server ? (wsl ? 'Edit WSL connection' : 'Edit server') : 'Add server',
      body: [body],
      cls: 'server-form',
      cancelValue: false,
      focus: wsl || s.host ? name : body.querySelector('label.c9 input'),
      extra: test.button,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }],
      submit: async () => {
        test.halt();
        const v = all();
        id = await api.saveServer(wsl ? { ...v.server, id: server.id } : v.server, v.secret);
      },
    }).promise;
    test.halt();
    return ok ? id : null;
  }

  return { edit };
})();
