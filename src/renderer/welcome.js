// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * What the middle of the window shows while no tab is open: the welcome page, or, when that is
 * turned off, only the next thing to do. Tabs says when; it waits for nothing.
 */
const Welcome = (() => {
  const MOST = 6;
  const USED = 'lastUsed';
  const SENTENCE = 'Dermaga is a Lumiera project: small, calm tools that light up what matters.';
  /* Shown until a tab opens whatever the setting says: asked for, or just unticked on the page. */
  let held = false;

  /* The servers connected to last, newest first. Ids only, kept by the page. */
  const lastUsed = () => {
    try {
      const list = JSON.parse(localStorage.getItem(USED) || '[]');
      return Array.isArray(list) ? list.filter((id) => typeof id === 'string') : [];
    } catch { return []; }
  };
  function used(serverId) {
    localStorage.setItem(USED, JSON.stringify([serverId, ...lastUsed().filter((id) => id !== serverId)].slice(0, 20)));
  }

  /* Favourites first, then the ones used last. */
  function chosen() {
    const all = Sidebar.servers();
    const favorites = all.filter((s) => s.favorite).sort((a, b) => a.name.localeCompare(b.name));
    const recent = lastUsed().map((id) => all.find((s) => s.id === id && !s.favorite)).filter(Boolean);
    return [...favorites, ...recent].slice(0, MOST);
  }

  const localButton = () => el('button', { type: 'button', text: 'Open a local terminal', title: 'A terminal on this computer (Ctrl+Shift+T)', onclick: () => Tabs.openLocal() });

  function firstServer() {
    const sources = App.info.platform === 'win32' ? 'PuTTY / MTPuTTY' : 'MTPuTTY';
    const importButton = el('button', { type: 'button', class: 'primary', text: `Import from ${sources}`, onclick: (e) => Sidebar.importMenu(e.currentTarget) });
    return [el('h1', { text: 'Add your first server' }), el('p', { text: 'Terminal and files share one sign-in.' }),
      el('div', { class: 'inline' }, importButton, el('button', { type: 'button', text: 'Add server', onclick: () => Sidebar.edit(null) }), localButton())];
  }

  function plain(box) {
    box.replaceChildren(...(Sidebar.count()
      ? [el('h1', { text: 'No open sessions' }), el('p', { text: 'Double-click a server in the list to connect.' }), el('div', { class: 'inline' }, localButton())]
      : firstServer()));
  }

  function serverButton(s) {
    const group = Sidebar.groupOf(s.id);
    const address = Sidebar.address(s.id);
    return el('li', {}, el('button', {
      type: 'button',
      class: 'welcome-server',
      'data-color': group?.color || '',
      title: `Connect to ${s.name}${group ? ` (${group.name})` : ''}`,
      onclick: () => Tabs.open(s.id),
    }, el('strong', { text: Panel.clean(s.name) }), el('span', { text: Panel.clean(address) })));
  }

  function actions() {
    if (!Sidebar.count()) return firstServer();
    const list = chosen();
    return [list.length ? el('ul', { class: 'welcome-servers', 'aria-label': 'Favorite and recent servers' }, list.map(serverButton))
      : el('p', { text: 'Double-click a server in the list to connect.' }),
    el('div', { class: 'inline' }, localButton())];
  }

  /* over: asked for from About while tabs are open. */
  function render(box, over) {
    const on = over || held || App.settings.welcome !== false;
    box.classList.toggle('welcome', on);
    if (!on) return plain(box);
    const startup = el('input', { type: 'checkbox', checked: App.settings.welcome !== false });
    startup.addEventListener('change', () => {
      held = true;
      guard(App.save({ welcome: startup.checked }));
    });
    const focused = box.contains(document.activeElement) ? document.activeElement.textContent : null;
    box.replaceChildren(
      el('header', { class: 'welcome-top' }, el('img', { src: 'logos/dermaga-logo-on-dark.svg', alt: 'Dermaga', width: 239, height: 48 }),
        el('p', { text: 'SSH terminals and server files in one window' })),
      el('div', { class: 'welcome-middle' }, el('div', { class: 'welcome-actions' }, actions())),
      el('footer', { class: 'welcome-foot' }, el('img', { src: 'logos/lumiera-logo-tagline-on-dark.svg', alt: 'Lumiera', width: 190, height: 54 }),
        el('p', { text: SENTENCE }),
        el('label', { class: 'check' }, startup, el('span', { text: 'Show this page at startup' }))));
    if (focused) [...box.querySelectorAll('button')].find((b) => b.textContent === focused)?.focus();
  }

  return { render, used, hold: () => { held = true; }, opened: () => { held = false; } };
})();
