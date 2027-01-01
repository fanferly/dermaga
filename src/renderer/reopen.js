// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The tabs of last time, offered once on the welcome page. Kept by the page: which server or
 * shell each was, its folders and the split. Nothing of what a terminal showed.
 */
const Reopen = (() => {
  const KEY = 'lastTabs';
  const MOST = 50;
  const read = () => {
    try {
      const value = JSON.parse(localStorage.getItem(KEY) || 'null');
      return Array.isArray(value?.tabs) ? value : null;
    } catch { return null; }
  };
  /* Read before anything of this run is written. */
  let previous = read();
  let shells = [];
  /* Only a window that has had a tab writes: opening and closing the program forgets nothing. */
  let had = false;
  let timer = null;

  const nameOf = (t) => (t?.server ? Sidebar.server(t.server)?.name : shells.find((s) => s.id === t?.shell)?.name);
  /* What can still be opened, each with its place in the list of last time. */
  const offer = () => (previous?.tabs || []).slice(0, MOST).map((t, at) => ({ ...t, at, name: nameOf(t) })).filter((t) => t.name);

  function save() {
    clearTimeout(timer);
    if (had) localStorage.setItem(KEY, JSON.stringify(Tabs.snapshot()));
  }
  function changed() {
    if (!had) return;
    clearTimeout(timer);
    timer = setTimeout(save, 300);
  }
  /* A tab was opened: the offer is over. */
  function used() {
    had = true;
    previous = null;
  }
  async function open() {
    const wanted = offer();
    const last = previous;
    if (!wanted.length) return;
    previous = null;
    await Tabs.restore(wanted, last);
  }
  async function init() {
    if (!previous) return;
    shells = (await api.localShells().catch(() => null))?.shells || [];
    Tabs.renderEmpty();
  }
  addEventListener('pagehide', save);

  return { init, offer, open, changed, used };
})();
