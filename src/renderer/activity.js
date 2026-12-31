// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The strip at the bottom and the panel it opens: transfers, edited files and messages. The
 * panel never opens by itself. Where This PC and the server stand below the terminal it takes
 * room from them; otherwise it lies over the window, so that a terminal is never resized.
 */
const Activity = (() => {
  const TABS = ['transfers', 'editing', 'messages'];
  const MAX_MESSAGES = 200;
  const HEIGHT = { min: 100, default: 176, share: 0.35 };
  /* What both file panels need to stay usable beside a docked panel. */
  const PANELS_LEFT = 150;
  let at = 'transfers';
  let messages = [];
  let unread = [];
  let docked = 0;

  const isOpen = () => !$('#activity').hidden;
  const tallest = () => Math.max(HEIGHT.min, Math.round(innerHeight * HEIGHT.share));
  const height = () => Math.min(tallest(), Math.max(HEIGHT.min, App.settings.activityHeight));

  /*
   * Called by the layout: decides whether the panel takes room, given the height of the
   * terminal that must stay as it is. Returns the room it takes.
   */
  function place(canDock, terminal) {
    const panel = $('#activity');
    const h = height();
    panel.style.height = `${h}px`;
    const full = document.body.clientHeight - $('#strip').offsetHeight;
    const dock = isOpen() && canDock && full - h - terminal >= PANELS_LEFT;
    panel.classList.toggle('float', !dock);
    docked = dock ? h : 0;
    const bar = $('#activity-split');
    bar.setAttribute('aria-valuenow', String(h));
    bar.setAttribute('aria-valuemin', String(HEIGHT.min));
    bar.setAttribute('aria-valuemax', String(tallest()));
    return docked;
  }

  function paint() {
    for (const name of TABS) {
      const tab = $(`#activity-${name}`);
      tab.setAttribute('aria-selected', String(name === at));
      tab.tabIndex = name === at ? 0 : -1;
      $(`#strip-${name}`).setAttribute('aria-expanded', String(isOpen() && name === at));
    }
    $('#transfer-pane').hidden = at !== 'transfers';
    $('#transfer-actions').hidden = at !== 'transfers';
    $('#editing-pane').hidden = at !== 'editing';
    $('#messages').hidden = at !== 'messages';
    $('#message-clear').hidden = at !== 'messages';
    if (isOpen() && at === 'messages') unread = [];
    renderMessages();
    counts();
  }

  function show(name = at) {
    at = name;
    $('#activity').hidden = false;
    paint();
    App.relayout();
    if (at === 'messages') $('#message-list').scrollTop = 0;
    Transfers.shown();
  }
  function close() {
    if (!isOpen()) return;
    const inside = $('#activity').contains(document.activeElement);
    $('#activity').hidden = true;
    paint();
    App.relayout();
    if (inside) $(`#strip-${at}`).focus();
  }
  const toggle = (name) => (isOpen() && at === name ? close() : show(name));

  /* The numbers on the tabs and what the strip says about messages. */
  function counts() {
    const number = { transfers: Transfers.count(), editing: Editing.count(), messages: messages.length };
    for (const name of TABS) {
      const label = name[0].toUpperCase() + name.slice(1);
      $(`#activity-${name}`).textContent = number[name] ? `${label} ${number[name]}` : label;
    }
    const button = $('#strip-messages');
    const failed = unread.length;
    button.hidden = !messages.length;
    const word = unread.every((m) => m.transfer) ? 'failed' : `error${failed === 1 ? '' : 's'}`;
    $('.text', button).textContent = failed ? `${failed} ${word}` : 'Messages';
    button.classList.toggle('bad', !!failed);
  }

  /* Only on screen while it is looked at, so that a message is nowhere else a second time. */
  function renderMessages() {
    if (!isOpen() || at !== 'messages') return $('#message-list').replaceChildren();
    const time = (ms) => new Date(ms).toTimeString().slice(0, 5);
    $('#message-list').replaceChildren(...(messages.length ? messages.map((m) => el('div', { class: `message ${m.kind}` },
      el('span', { class: 'text', text: `${m.kind === 'error' ? '⚠ ' : ''}${m.text}` }),
      el('span', { class: 'when', text: m.source ? `${time(m.time)} · ${m.source}` : time(m.time) })))
      : [el('p', { class: 'hint', text: 'No messages.' })]));
  }

  /* Kept in memory only, the newest first. */
  function message(text, kind = 'info', { source = '', transfer = false } = {}) {
    const entry = { text: Panel.clean(text), kind, source, transfer, time: Date.now() };
    messages = [entry, ...messages].slice(0, MAX_MESSAGES);
    if (kind === 'error' && !(isOpen() && at === 'messages')) unread = [entry, ...unread].slice(0, MAX_MESSAGES);
    renderMessages();
    counts();
  }

  /* What the strip says about the tab in front. */
  function status() {
    const tab = Tabs.current();
    const words = { connecting: 'connecting', connected: tab?.shell ? 'running' : 'connected', closed: tab?.shell ? 'ended' : 'disconnected', error: 'error' };
    $('#strip-connection').textContent = tab ? `${Panel.clean(tab.title)} ${words[tab.status]}` : '';
  }

  function init() {
    /* Kinds of work the program cannot do yet have no tab. */
    for (const name of [...TABS]) if (!App.has({ transfers: 'transfers', editing: 'editing' }[name])) TABS.splice(TABS.indexOf(name), 1);
    if (!TABS.includes(at)) at = TABS[0];
    for (const name of TABS) {
      $(`#strip-${name}`).addEventListener('click', () => toggle(name));
      $(`#activity-${name}`).addEventListener('click', () => show(name));
      $(`#activity-${name}`).addEventListener('keydown', (e) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const next = TABS[(TABS.indexOf(name) + step + TABS.length) % TABS.length];
        show(next);
        $(`#activity-${next}`).focus();
      });
    }
    $('#activity-close').addEventListener('click', close);
    $('#activity').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    $('#message-clear').addEventListener('click', () => {
      messages = [];
      unread = [];
      renderMessages();
      counts();
    });
    const set = async (activityHeight) => {
      await App.save({ activityHeight: Math.min(tallest(), Math.max(HEIGHT.min, Math.round(activityHeight))) });
      App.relayout();
    };
    const bar = $('#activity-split');
    App.splitter(bar, {
      axis: 'row',
      start: () => ({
        move: (e) => { App.settings.activityHeight = Math.min(tallest(), Math.max(HEIGHT.min, Math.round($('#strip').getBoundingClientRect().top - e.clientY))); },
        end: () => App.save({ activityHeight: App.settings.activityHeight }),
      }),
      keys: { ArrowUp: (times) => set(height() + 10 * times), ArrowDown: (times) => set(height() - 10 * times) },
      reset: () => set(HEIGHT.default),
    });
    bar.title = 'Height of the activity panel: drag, or use the arrow keys; double-click for the default';
    onToast = (text, kind) => message(text, kind);
    paint();
  }

  return { init, place, show, close, toggle, message, status, counts, docked: () => docked };
})();
