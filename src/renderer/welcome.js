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
  const USE = 'serverUse';
  const SENTENCE = 'Dermaga is a Lumiera project: small, calm tools that light up what matters.';
  /* Shown until a tab opens whatever the setting says: asked for, or just unticked on the page. */
  let held = false;

  /*
   * How much each server is used: one more at every connection, halved every two weeks.
   * Ids and numbers only, kept by the page.
   */
  const HALF_LIFE = 14 * 86400000;
  /* From this on a server counts as used often. */
  const OFTEN = 1.5;
  const MOST_KEPT = 200;
  const score = (u, now) => u.n * 0.5 ** (Math.max(0, now - u.at) / HALF_LIFE);
  const parsed = (key) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  };
  function uses() {
    const saved = parsed(USE);
    const now = Date.now();
    /* The list of 0.2.0, newest first, is where the counting starts. */
    const list = saved ? Object.entries(saved) : (Array.isArray(parsed(USED)) ? parsed(USED) : []).map((id, i) => [id, { n: 1, at: now - i }]);
    return new Map(list.filter(([id, u]) => typeof id === 'string' && Number.isFinite(u?.n) && Number.isFinite(u?.at)));
  }
  function used(serverId) {
    const all = uses();
    const now = Date.now();
    const before = all.get(serverId);
    all.set(serverId, { n: (before ? score(before, now) : 0) + 1, at: now });
    const there = new Set(Sidebar.servers().map((s) => s.id));
    const kept = [...all].filter(([id]) => there.has(id)).sort((a, b) => b[1].at - a[1].at).slice(0, MOST_KEPT);
    localStorage.setItem(USE, JSON.stringify(Object.fromEntries(kept)));
    localStorage.removeItem(USED);
  }

  /* Favorites used often, the other favorites, others used often, then the ones used last. */
  function chosen() {
    const all = uses();
    const now = Date.now();
    const of = (s) => (all.has(s.id) ? score(all.get(s.id), now) : 0);
    const rank = (s) => (of(s) >= OFTEN ? (s.favorite ? 0 : 2) : s.favorite ? 1 : 3);
    return Sidebar.servers().filter((s) => s.favorite || all.has(s.id)).sort((a, b) => {
      const group = rank(a) - rank(b);
      if (group) return group;
      if (rank(a) === 1) return a.name.localeCompare(b.name);
      if (rank(a) === 3) return all.get(b.id).at - all.get(a.id).at;
      return of(b) - of(a);
    }).slice(0, MOST);
  }

  const localButton = () => el('button', { type: 'button', text: 'Open a local terminal', title: 'A terminal on this computer (Ctrl+Shift+T)', onclick: () => Tabs.openLocal() });

  function firstServer() {
    const sources = App.info.platform === 'win32' ? 'PuTTY / MTPuTTY' : 'MTPuTTY';
    const importButton = el('button', { type: 'button', class: 'primary', text: `Import from ${sources}`, onclick: (e) => Sidebar.importMenu(e.currentTarget) });
    return [el('h1', { text: 'Add your first server' }), el('p', { text: 'Terminal and files share one sign-in.' }),
      el('div', { class: 'inline' }, importButton, el('button', { type: 'button', text: 'Add server', onclick: () => Sidebar.edit(null) }), localButton())];
  }

  /* The tabs of last time, until one is opened. */
  function reopenButton() {
    const tabs = Reopen.offer();
    if (!tabs.length) return null;
    return el('button', {
      type: 'button',
      class: 'primary welcome-reopen',
      title: tabs.map((t) => Panel.clean(t.name)).join('\n'),
      text: `Reopen ${tabs.length} tab${tabs.length === 1 ? '' : 's'} from last time`,
      onclick: () => guard(Reopen.open()),
    });
  }

  function plain(box) {
    const reopen = reopenButton();
    box.replaceChildren(...(Sidebar.count()
      ? [el('h1', { text: 'No open sessions' }), el('p', { text: 'Double-click a server in the list to connect.' }), el('div', { class: 'inline' }, reopen, localButton())]
      : [...firstServer(), ...(reopen ? [el('div', { class: 'inline' }, reopen)] : [])]));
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
    }, Systems.badge(Systems.of(s.id)), el('strong', {}, s.favorite ? el('span', { class: 'fav-star', 'aria-hidden': 'true', text: '★ ' }) : null,
      Panel.clean(s.name), s.favorite ? el('span', { class: 'sr-only', text: ', favorite' }) : null),
    el('span', { text: Panel.clean(address) })));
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
      el('div', { class: 'welcome-middle' }, el('div', { class: 'welcome-actions' }, reopenButton(), actions())),
      el('footer', { class: 'welcome-foot' }, el('img', { src: 'logos/lumiera-logo-tagline-on-dark.svg', alt: 'Lumiera', width: 190, height: 54 }),
        el('p', { text: SENTENCE }),
        el('label', { class: 'check' }, startup, el('span', { text: 'Show this page at startup' }))));
    if (focused) [...box.querySelectorAll('button')].find((b) => b.textContent === focused)?.focus();
  }

  return { render, used, hold: () => { held = true; }, opened: () => { held = false; } };
})();
