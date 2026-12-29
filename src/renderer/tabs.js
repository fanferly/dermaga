// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Tabs = (() => {
  const tabs = new Map();
  const order = [];
  let active = null;
  const STATUS = { connecting: ['◌', 'Connecting'], connected: ['●', 'Connected'], closed: ['○', 'Disconnected'], error: ['!', 'Error'] };
  const RESET_MODES = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[!p';
  const THEME = {
    background: '#0E0F12', foreground: '#F4F5F7', cursor: '#38B6E0', cursorAccent: '#14161A', selectionBackground: '#2c6478',
    black: '#2a2e37', red: '#EE4A73', green: '#5fd38a', yellow: '#e8c468', blue: '#5b9dff', magenta: '#c58af9', cyan: '#38B6E0', white: '#d5d8de',
    brightBlack: '#6b7280', brightRed: '#ff7a9a', brightGreen: '#85e8a9', brightYellow: '#ffdd8a', brightBlue: '#88b8ff', brightMagenta: '#dcb0ff', brightCyan: '#74d4f4', brightWhite: '#ffffff',
  };

  const current = () => tabs.get(active) || null;
  const graphemes = (text) => Array.from(new Intl.Segmenter().segment(text), (g) => g.segment);
  const letters = (text) => graphemes(text).filter((g) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(g));

  /*
   * Two characters that tell the names apart: the first two, or for names that share them,
   * the two from where they differ (app41 and app61 give 41 and 61). Names that still give
   * the same are numbered. Returns [{text, number}].
   */
  function railMarks(names) {
    const short = (name) => letters(name).slice(0, 2).join('').toUpperCase() || graphemes(name)[0] || '?';
    const marks = names.map(short);
    const groups = new Map();
    marks.forEach((mark, i) => groups.set(mark, [...(groups.get(mark) || []), i]));
    for (const same of groups.values()) {
      const distinct = [...new Set(same.map((i) => names[i].toLowerCase()))];
      if (distinct.length < 2) continue;
      const parts = distinct.map(graphemes);
      let common = 0;
      while (parts.every((p) => common < p.length && p[common] === parts[0][common])) common++;
      for (const i of same) {
        const all = graphemes(names[i]);
        let from = common;
        /* A number is not cut in half: web-01 and web-02 give 01 and 02. */
        while (from > 0 && /\d/.test(all[from - 1]) && /\d/.test(all[from] ?? '0')) from--;
        let rest = letters(all.slice(from).join(''));
        if (rest.length < 2) rest = letters(all.join('')).slice(-2);
        marks[i] = rest.slice(0, 2).join('').toUpperCase() || marks[i];
      }
    }
    const seen = new Map();
    const count = new Map();
    for (const mark of marks) count.set(mark, (count.get(mark) || 0) + 1);
    return marks.map((text) => {
      seen.set(text, (seen.get(text) || 0) + 1);
      return { text, number: count.get(text) > 1 ? seen.get(text) : 0 };
    });
  }
  /* The server hears about a new size at once, then at most this often while a bar is dragged. */
  const RESIZE_EVERY = 120;
  function throttled(wait, send) {
    let timer = null;
    let again = false;
    const run = () => {
      if (timer) { again = true; return; }
      send();
      timer = setTimeout(() => {
        timer = null;
        if (again) { again = false; run(); }
      }, wait);
    };
    return run;
  }

  async function open(serverId) {
    let opened;
    try { opened = await api.openSession(serverId); } catch (e) { return toast(e.message); }
    return add(opened.tabId, opened.server.name, serverId, null);
  }

  /* A terminal on this computer. Without an id the one used last is opened. */
  async function openLocal(shellId = null) {
    let opened;
    try { opened = await api.openLocalTerminal(shellId); } catch (e) { return toast(e.message); }
    return add(opened.tabId, opened.server.name, null, opened.shell);
  }

  /* shell: null for a server, {id, kind, name} for a local terminal. */
  function add(tabId, title, serverId, shell) {
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
      fontSize: App.settings.fontSize,
      scrollback: 10000,
      cursorBlink: true,
      theme: THEME,
      allowProposedApi: false,
      /* Links sent by the server are never opened. */
      linkHandler: { activate: () => {} },
    });
    const fit = new FitAddon.FitAddon();
    const search = new SearchAddon.SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    const host = el('div', { class: 'term-host' });
    const message = el('span');
    const reconnect = el('button', { class: 'primary', text: shell ? 'Restart' : 'Reconnect', onclick: () => doReconnect(tabId) });
    const bar = el('div', { class: 'term-status', hidden: true }, message, reconnect);
    const pane = el('div', { class: 'term-pane', 'data-tab': tabId }, host, bar);
    $('#terminals').append(pane);
    const tab = { id: tabId, serverId, shell, title, term, fit, search, pane, host, bar, message, reconnect, status: 'connecting', note: '', files: null };
    tabs.set(tabId, tab);
    order.push(tabId);
    term.open(host);

    term.onData((d) => {
      api.input(tabId, d);
      if (d.includes('\r')) (tab.shell ? Local : Files).terminalEnter(tab);
    });
    term.onBinary((d) => api.inputBinary(tabId, d));
    const sendSize = throttled(RESIZE_EVERY, () => api.resize(tabId, term.cols, term.rows));
    term.onResize(sendSize);
    new ResizeObserver(() => refit(tab)).observe(host);
    host.addEventListener('mouseup', (e) => {
      if (e.button === 0) setTimeout(() => { if (term.hasSelection()) api.writeClipboard(term.getSelection()); }, 0);
    });
    pane.addEventListener('contextmenu', (e) => { e.preventDefault(); pasteClipboard(); });
    pane.addEventListener('paste', (e) => {
      e.preventDefault();
      e.stopPropagation();
      paste(tab, e.clipboardData.getData('text/plain'));
    }, true);

    activate(tabId);
    refit(tab);
    return guard(api.connect(tabId, term.cols, term.rows));
  }

  function refit(tab) {
    if (tab.pane.classList.contains('active') && tab.host.clientWidth > 0 && tab.host.clientHeight > 0) tab.fit.fit();
  }

  function activate(id) {
    active = id;
    for (const t of tabs.values()) t.pane.classList.toggle('active', t.id === id);
    renderTabs();
    renderEmpty();
    const tab = current();
    /* A local tab has its own arrangement of panels. */
    App.relayout();
    if (tab) { refit(tab); tab.term.focus(); }
    closeFind();
    Files.show(tab?.shell ? null : tab);
    Local.show(tab);
  }

  const statusOf = (t) => {
    const [glyph, label] = STATUS[t.status];
    return [glyph, t.shell ? { Connecting: 'Starting', Connected: 'Running', Disconnected: 'Ended', Error: 'Error' }[label] : label];
  };

  function renderTabs() {
    $('#tabs').replaceChildren(...order.map((id) => {
      const t = tabs.get(id);
      const [glyph, label] = statusOf(t);
      return el('div', {
        class: `tab ${t.status}${id === active ? ' active' : ''}`,
        role: 'tab',
        'aria-selected': String(id === active),
        title: `${t.title} (${label})`,
        onmousedown: (e) => { if (e.button === 0 && !e.target.closest('button')) { e.preventDefault(); activate(id); } },
        onauxclick: (e) => { if (e.button === 1) close(id); },
      },
      el('span', { class: 'state', 'aria-label': label, text: glyph }),
      el('span', { class: 'label', text: t.title }),
      el('button', { class: 'icon', title: 'Close tab (Ctrl+Shift+W)', 'aria-label': 'Close tab', text: '✕', onclick: () => close(id) }));
    }));
    $('#tabs .tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    renderRail();
    Sidebar.markConnected();
  }

  /* What the collapsed sidebar still says: which servers are connected. */
  function renderRail() {
    const connected = order.map((id) => tabs.get(id)).filter((t) => t.status === 'connected');
    const marks = railMarks(connected.map((t) => t.title));
    $('#rail-servers').replaceChildren(...connected.map((t, i) => {
      const group = t.serverId ? Sidebar.groupOf(t.serverId) : null;
      const what = `${t.title}${group ? ` (${group.name})` : ''}, ${statusOf(t)[1].toLowerCase()}`;
      const address = t.serverId ? Sidebar.address(t.serverId) : 'Terminal on this computer';
      return el('button', {
        class: `rail-mark${t.id === active ? ' active' : ''}`,
        type: 'button',
        'data-color': group?.color || '',
        'data-grouped': group ? 'yes' : undefined,
        title: `${what}\n${address}`,
        'aria-label': what,
        onclick: () => activate(t.id),
      }, el('span', { class: 'mark', text: marks[i].text }), marks[i].number ? el('sup', { text: String(marks[i].number) }) : null,
      el('span', { class: 'connected-dot', 'aria-hidden': 'true' }));
    }));
  }

  function renderEmpty() {
    const box = $('#empty');
    box.hidden = tabs.size > 0;
    if (box.hidden) return;
    const local = el('button', { text: 'Open a local terminal', title: 'A terminal on this computer (Ctrl+Shift+T)', onclick: () => openLocal() });
    if (Sidebar.count()) {
      box.replaceChildren(el('h1', { text: 'No open sessions' }), el('p', { text: 'Double-click a server in the list to connect.' }),
        el('div', { class: 'inline' }, local));
    } else {
      const sources = App.info.platform === 'win32' ? 'PuTTY / MTPuTTY' : 'MTPuTTY';
      const importButton = el('button', { class: 'primary', text: `Import from ${sources}`, onclick: (e) => Sidebar.importMenu(e.currentTarget) });
      box.replaceChildren(el('h1', { text: 'Add your first server' }),
        el('p', { text: 'Terminal and files share one sign-in.' }),
        el('div', { class: 'inline' }, importButton, el('button', { text: 'Add server', onclick: () => Sidebar.edit(null) }), local));
    }
  }

  function setStatus(id, status, note) {
    const tab = tabs.get(id);
    if (!tab) return;
    tab.status = status;
    tab.note = note;
    const ended = status === 'closed' || status === 'error';
    /* Long work before the shell, such as an installation, says what is going on. */
    const working = status === 'connecting' && !!note;
    tab.bar.hidden = !ended && !working;
    tab.reconnect.hidden = !ended;
    tab.bar.classList.toggle('error', status === 'error');
    tab.message.textContent = `${status === 'error' ? '⚠' : working ? '◌' : '○'} ${note || (tab.shell ? 'Process ended' : 'Disconnected')}`;
    renderTabs();
    refit(tab);
    if (tab.shell) Local.onStatus(tab);
    else Files.onStatus(tab);
    if (status === 'connected' && id === active && !document.querySelector('dialog')) tab.term.focus();
  }

  function data(id, bytes) {
    const tab = tabs.get(id);
    if (tab) tab.term.write(bytes, () => api.ack(id, bytes.length));
  }

  function doReconnect(id) {
    const tab = tabs.get(id);
    if (!tab || tab.status === 'connecting' || tab.status === 'connected') return;
    /* Leaving the alternate screen also moves the cursor, so only do it when in it. */
    const leave = tab.term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
    tab.term.write(`${leave}${RESET_MODES}\r\n\x1b[2m--- ${tab.shell ? 'restarting' : 'reconnecting'} ---\x1b[0m\r\n`, () => {
      tab.bar.hidden = true;
      refit(tab);
      tab.term.focus();
      guard(api.connect(id, tab.term.cols, tab.term.rows));
    });
  }

  async function close(id) {
    const tab = tabs.get(id);
    if (!tab || tab.closing) return;
    tab.closing = true;
    const installing = tab.status === 'connecting' && tab.note.startsWith('Installing');
    const busy = Transfers.busy(id);
    const unsaved = await api.unsavedEdits(id).catch(() => 0);
    /* A local terminal is only asked about when something would be cut off. */
    const running = tab.shell ? await api.terminalBusy(id).catch(() => true) : false;
    if (running) {
      const text = tab.shell.kind === 'wsl'
        ? 'Programs inside the distribution cannot be checked from here. Closing the tab ends the terminal and what runs in it.'
        : 'A program is still running in this terminal. Closing the tab ends it.';
      if (!(await confirmBox(`Close "${tab.title}"?`, [el('p', { text })], 'Close tab', true))) { tab.closing = false; return; }
    } else if (!tab.shell && (busy || unsaved || installing || tab.status === 'connected')) {
      const lines = [];
      if (unsaved) lines.push(`${unsaved} edited file${unsaved === 1 ? ' is' : 's are'} not uploaded. The local cop${unsaved === 1 ? 'y is' : 'ies are'} kept.`);
      if (busy) lines.push('File transfers are still running and will be cancelled.');
      else if (installing) lines.push('openssh-server is still being installed. The installation carries on without this tab.');
      else if (!unsaved) lines.push('The session is still connected.');
      if (!(await confirmBox(`Close "${tab.title}"?`, lines.map((text) => el('p', { text })), 'Close tab', true))) { tab.closing = false; return; }
    }
    await guard(api.closeSession(id));
    const index = order.indexOf(id);
    order.splice(index, 1);
    tabs.delete(id);
    tab.term.dispose();
    tab.pane.remove();
    Transfers.drop(id);
    if (active === id) activate(order[Math.min(index, order.length - 1)] || null);
    else renderTabs();
  }

  function cycle(step) {
    if (order.length < 2) return;
    activate(order[(order.indexOf(active) + step + order.length) % order.length]);
  }

  async function paste(tab, text) {
    if (!text || tab.status !== 'connected') return;
    const bracketed = tab.term.modes.bracketedPasteMode;
    /* An escape character could end bracketed paste early. */
    if (bracketed) text = text.replace(/\x1b/g, '');
    const lines = text.replace(/\r?\n$/, '').split(/\r\n|\r|\n/);
    if (!bracketed && lines.length > 1) {
      const preview = el('pre', { text: lines.slice(0, 12).join('\n') + (lines.length > 12 ? `\n… ${lines.length - 12} more lines` : '') });
      const ok = await modal({
        title: `Paste ${lines.length} lines?`,
        body: [el('p', { text: 'Each line may run as a command as soon as it is pasted.' }), preview],
        cancelValue: false,
        buttons: [{ label: 'Cancel', value: false }, { label: 'Paste', value: true, primary: true }],
      }).promise;
      if (!ok) return;
    }
    tab.term.paste(text);
    tab.term.focus();
  }

  function pasteClipboard() {
    const tab = current();
    if (tab) guard(api.readClipboard().then((text) => paste(tab, text)));
  }
  function copySelection() {
    const tab = current();
    if (tab?.term.hasSelection()) api.writeClipboard(tab.term.getSelection());
  }

  function openFind() {
    if (!current()) return;
    App.expandTerminal();
    $('#findbar').hidden = false;
    $('#find-input').focus();
    $('#find-input').select();
  }
  function closeFind() {
    if ($('#findbar').hidden) return;
    $('#findbar').hidden = true;
    current()?.search.clearDecorations();
    current()?.term.focus();
  }
  function find(back) {
    const tab = current();
    const text = $('#find-input').value;
    if (!tab || !text) return;
    const found = back ? tab.search.findPrevious(text) : tab.search.findNext(text);
    $('#find-input').classList.toggle('missing', !found);
  }

  function setFontSize(size) {
    for (const t of tabs.values()) { t.term.options.fontSize = size; refit(t); }
  }

  return { open, openLocal, renderRail, activate, close, cycle, current, setStatus, data, renderEmpty, pasteClipboard, copySelection, openFind, closeFind, find, setFontSize, get: (id) => tabs.get(id), all: () => [...tabs.values()] };
})();
