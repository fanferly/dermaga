// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The Settings window. Everything is saved as soon as it is changed. */
const Settings = (() => {
  const SECTIONS = ['Terminal', 'Files and editor', 'Transfers', 'Security', 'Updates', 'About'];
  const EDITORS = { 'notepad++': 'Notepad++', notepad: 'Notepad', gedit: 'gedit', 'gnome-text-editor': 'Text Editor', kate: 'Kate', mousepad: 'Mousepad', code: 'Visual Studio Code' };
  let at = 'Terminal';
  let open = false;
  let closeSettings = () => {};

  const option = (label, control, hint = null) => el('label', { class: 'option' },
    el('span', {}, el('span', { text: label }), hint ? el('small', { text: hint }) : null), control);
  function check(label, checked, run, hint) {
    const box = el('input', { type: 'checkbox', checked, 'aria-label': label });
    box.addEventListener('change', () => guard(Promise.resolve(run(box.checked))));
    return option(label, box, hint);
  }
  function choose(label, options, value, run, hint) {
    const select = el('select', { 'aria-label': label }, options.map(([v, text]) => el('option', { value: v, text })));
    select.value = value;
    select.addEventListener('change', () => guard(Promise.resolve(run(select.value))));
    return option(label, select, hint);
  }
  const heading = (text) => el('h3', { text });

  async function terminal() {
    const s = App.settings;
    const { shells } = await api.localShells().catch(() => ({ shells: [] }));
    const known = shells.some((x) => x.id === s.defaultShell);
    return [heading('Terminal'),
      choose('Text size', Array.from({ length: 20 }, (_, i) => [String(i + 9), String(i + 9)]), String(s.fontSize), (v) => App.textSize(Number(v) - App.settings.fontSize)),
      choose('Default local terminal', [['', 'Last used'], ...shells.map((x) => [x.id, x.name])], known ? s.defaultShell : '', (v) => App.save({ defaultShell: v }), 'Opened with Ctrl+Shift+T'),
      check('Show group colors on tabs', s.tabColors !== false, async (on) => { await App.save({ tabColors: on }); Tabs.render(); }),
      check('Alt+1 to Alt+9 switch tabs', s.altTabs !== false, (on) => App.save({ altTabs: on }), 'Turn off if a program in the terminal uses these keys'),
      check('Show the welcome page at startup', s.welcome !== false, async (on) => { await App.save({ welcome: on }); Tabs.renderEmpty(); })];
  }

  async function files(redraw) {
    const none = { available: [], paths: {}, default: 'auto', custom: '' };
    const info = App.has('editing') ? await api.editors().catch(() => none) : none;
    const current = info.default;
    const options = [['auto', 'Automatic'], ...info.available.map((id) => [id, EDITORS[id] || id])];
    if (current === 'custom') options.push(['custom', info.custom]);
    else if (current !== 'auto' && !info.available.includes(current)) options.push([current, EDITORS[current] || current]);
    options.push(['choose', 'Choose…']);
    const automatic = App.info.platform === 'win32' ? 'Notepad++ if installed, otherwise Notepad' : 'The first editor found';
    const where = current === 'auto' ? automatic : current === 'custom' ? info.path : info.paths?.[current] || 'Not found on this computer';
    const s = App.settings;
    return [heading('Files and editor'),
      App.has('editing') ? choose('Editor', options, current, async (v) => { await api.setDefaultEditor(v); redraw(); }, where) : '',
      check('Follow the terminal', !!s.followTerminal, async (on) => { await App.save({ followTerminal: on }); Files.followChanged(); Local.followChanged(); },
        'The file panel goes to the folder of the terminal'),
      check('Show hidden files', !!s.showHidden, async (on) => { await App.save({ showHidden: on, localShowHidden: on }); Files.arrange(); Local.arrange(); }),
      App.has('transfers') ? check('Keep file dates when copying', s.keepDates !== false, (on) => App.save({ keepDates: on })) : ''];
  }

  function transfers() {
    const s = App.settings;
    return [heading('Transfers'),
      choose('Files at the same time', ['1', '2', '3', '4'].map((n) => [n, n]), String(s.concurrency), (v) => App.save({ concurrency: Number(v) })),
      check(App.can('notices') ? 'Notify me when transfers and saves end while I am elsewhere' : 'Tell me when a long transfer ends', s.notifyTransfers !== false, (on) => App.save({ notifyTransfers: on }),
        `A ${App.info.platform === 'win32' ? 'Windows' : 'desktop'} notification, only while ${BRAND.name} is in the background`)];
  }

  async function security(redraw) {
    const [hosts, keys] = await Promise.all([api.hostKeys(), api.networkKeys()]);
    const remove = (label, run) => el('button', { type: 'button', text: 'Remove…', 'aria-label': label, onclick: () => guard(run()) });
    const forgetHost = async (h) => {
      const sure = await confirmBox('Remove this server key?', [el('p', { text: `${Panel.clean(h.server)}\n${h.fingerprint}`, class: 'facts-text' }),
        el('p', { text: 'The next connection asks you again whether to trust the key of this server.' })], 'Remove', true);
      if (sure) await api.removeHostKey(h.server, h.fingerprint);
      redraw();
    };
    const forgetKey = async (file) => {
      const sure = await confirmBox('Stop allowing this key file?', [el('p', { text: Panel.clean(file), class: 'facts-text' }),
        el('p', { text: `${BRAND.name} asks again before it reads this file from the other computer.` })], 'Remove', true);
      if (sure) await api.removeNetworkKey(file);
      redraw();
    };
    const table = el('table', { class: 'trusted', 'aria-label': 'Trusted host keys' },
      el('thead', {}, el('tr', {}, ...['Server', 'Type', 'Fingerprint', ''].map((text) => el('th', { scope: 'col', text })))),
      el('tbody', {}, hosts.map((h) => el('tr', {},
        el('th', { scope: 'row', text: Panel.clean(h.server), title: Panel.clean(h.server) }),
        el('td', { text: Panel.clean(h.type).replace(/^ssh-/, '') }),
        el('td', { class: 'print', text: h.fingerprint, title: h.fingerprint }),
        el('td', {}, remove(`Remove the key of ${Panel.clean(h.server)}…`, () => forgetHost(h)))))));
    return [heading('Trusted servers'),
      el('p', { class: 'hint', text: `You trusted the key of each server below. If a key changes, ${BRAND.name} refuses to connect.` }),
      hosts.length ? table : el('p', { class: 'hint', text: 'None yet.' }),
      heading('Key files on other computers'),
      keys.length ? el('ul', { class: 'netkeys' }, keys.map((file) => el('li', {},
        el('span', { text: Panel.clean(file), title: Panel.clean(file) }), remove(`Remove ${Panel.clean(file)}…`, () => forgetKey(file)))))
        : el('p', { class: 'hint', text: 'None allowed.' })];
  }

  const checkedWhen = (time) => {
    if (!time) return 'Not checked yet';
    const at = new Date(time);
    return at.toDateString() === new Date().toDateString() ? `Last checked today at ${at.toTimeString().slice(0, 5)}` : `Last checked ${formatDate(time)}`;
  };

  async function updates() {
    /* The time of the last check is written by the main process. */
    Object.assign(App.settings, await api.setSettings({}));
    const s = App.settings;
    const result = el('p', { class: 'hint', role: 'status' });
    const when = el('small', { text: checkedWhen(s.lastUpdateCheck) });
    const now = el('button', { type: 'button', text: 'Check now' });
    now.addEventListener('click', async () => {
      now.disabled = true;
      result.textContent = 'Checking…';
      const answer = await api.checkForUpdate().catch((e) => ({ status: 'error', error: e.message }));
      now.disabled = false;
      result.textContent = answer.status === 'current' ? 'You have the newest version.'
        : answer.status === 'available' ? `Version ${answer.update.version} is available; see "Update available" at the bottom.`
          : `Could not check: ${answer.error}`;
      Object.assign(App.settings, await api.setSettings({}));
      when.textContent = checkedWhen(App.settings.lastUpdateCheck);
    });
    return [heading('Updates'),
      check('Check for updates automatically', !!s.updateCheck, (on) => App.save({ updateCheck: on }), 'Once a day, from GitHub'),
      check('Include pre-releases', !!s.updatePrereleases, (on) => {
        result.textContent = '';
        App.forgetUpdate();
        return App.save({ updatePrereleases: on });
      }),
      el('div', { class: 'option' }, el('span', {}, el('span', { text: `You have version ${App.info.version}` }), when), now),
      result];
  }

  const whatsNew = () => modal({
    title: `What's new in ${BRAND.name} ${App.info.version}`,
    wide: true,
    cancelValue: true,
    body: [el('ul', { class: 'whats-new' }, WHATS_NEW.map((text) => el('li', { text }))),
      App.can('changelog') ? el('button', { type: 'button', class: 'link', text: 'Full details on GitHub', onclick: () => guard(api.openChangelog()) }) : null],
    buttons: [{ label: 'Close', value: true, primary: true }],
  });

  /* How long starting took, for a report about a slow start. */
  function about() {
    const table = el('table');
    let text = '';
    const copy = el('button', { type: 'button', text: 'Copy startup times', disabled: true, onclick: () => { api.writeClipboard(text); copy.textContent = 'Copied'; } });
    api.startupInfo().then((info) => {
      text = info.text;
      table.append(...info.rows.map(([label, value]) => el('tr', {}, el('td', { text: label }), el('td', { text: value }))));
      copy.disabled = false;
    }).catch((e) => toast(e.message));
    return [el('div', { class: 'about' },
      el('img', { src: '../../assets/icon.png', width: 72, height: 72, alt: '' }),
      el('div', {}, el('h3', { text: `${BRAND.name} ${App.info.version}` }), el('span', { class: 'hint', text: `by ${BRAND.maker}` }))),
    el('p', { class: 'legal', text: `${BRAND.copyright}\nFree software under ${BRAND.license}, with no warranty. You may share and change it under that license.` }),
    el('div', { class: 'about-maker' }, el('img', { src: 'logos/lumiera-logo-tagline-on-dark.svg', alt: 'Lumiera', width: 190, height: 54 }),
      el('p', { text: 'Lumiera is made from the letters of three names. Three sparks, one light.' })),
    el('div', { class: 'about-actions' }, el('button', { type: 'button', text: "What's new", onclick: whatsNew }),
      el('button', { type: 'button', text: 'Welcome page', onclick: () => { closeSettings(); Tabs.showWelcome(); } }), copy),
    el('details', { class: 'startup' }, el('summary', { text: 'Startup times' }), table)];
  }

  const RENDER = { Terminal: terminal, 'Files and editor': files, Transfers: transfers, Security: security, Updates: updates, About: about };

  function show(section) {
    if (open) return;
    open = true;
    const sections = SECTIONS.filter((name) => App.has({ Transfers: 'transfers', Updates: 'updates' }[name]));
    if (sections.includes(section)) at = section;
    const pane = el('div', { class: 'settings-pane' });
    let turn = 0;
    const draw = async () => {
      const mine = ++turn;
      const had = pane.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
      let content;
      try { content = await RENDER[at](draw); } catch (e) { content = [el('p', { class: 'form-error', text: `⚠ ${e.message}` })]; }
      if (mine !== turn) return;
      pane.replaceChildren(...content);
      if (had) [...pane.querySelectorAll('[aria-label]')].find((n) => n.getAttribute('aria-label') === had)?.focus();
    };
    const buttons = sections.map((name) => el('button', { type: 'button', text: name, 'aria-pressed': String(name === at) }));
    for (const button of buttons) {
      button.addEventListener('click', () => {
        at = button.textContent;
        for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
        draw();
      });
    }
    const nav = el('nav', { 'aria-label': 'Settings sections' }, buttons);
    const shown = modal({
      title: 'Settings',
      body: [nav, pane],
      cls: 'settings',
      focus: buttons[sections.indexOf(at)],
      cancelValue: true,
      buttons: [{ label: 'Done', value: true, primary: true }],
    });
    closeSettings = () => shown.close(true);
    draw();
    shown.promise.then(() => { open = false; });
  }

  return { show };
})();
