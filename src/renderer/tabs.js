// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Tabs = (() => {
  const tabs = new Map();
  const order = [];
  let active = null;
  /* Two tabs side by side or one above the other; the focused one is the active tab. */
  let split = null;
  const HEAD = 24;
  const BAR = 4;
  const STATUS = { connecting: ['◌', 'Connecting'], connected: ['●', 'Connected'], closed: ['○', 'Disconnected'], error: ['!', 'Error'] };
  const RESET_MODES = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[!p';
  const THEME = {
    background: '#0E0F12', foreground: '#F4F5F7', cursor: '#38B6E0', cursorAccent: '#14161A', selectionBackground: '#2c6478',
    black: '#2a2e37', red: '#EE4A73', green: '#5fd38a', yellow: '#e8c468', blue: '#5b9dff', magenta: '#c58af9', cyan: '#38B6E0', white: '#d5d8de',
    brightBlack: '#6b7280', brightRed: '#ff7a9a', brightGreen: '#85e8a9', brightYellow: '#ffdd8a', brightBlue: '#88b8ff', brightMagenta: '#dcb0ff', brightCyan: '#74d4f4', brightWhite: '#ffffff',
  };

  /*
   * A terminal of this computer on Windows speaks through ConPTY, which keeps what has
   * scrolled away. Told so, xterm adds empty rows when the window grows instead of pulling
   * lines back, so that both mean the same row by a position. A server is not told this.
   * Without a build number from the program, its ConPTY is its own and new.
   */
  const NEW_CONPTY = 21376;
  const ptyOptions = (info, shell) => (shell && info.platform === 'win32'
    ? { windowsPty: { backend: 'conpty', buildNumber: info.windowsBuild || NEW_CONPTY } }
    : {});

  /*
   * The ConPTY of Windows itself paints its whole screen again after a new size, from the row
   * it holds at the top. xterm wraps some rows differently (spaces painted to the end of a row,
   * a row exactly as wide as the window), so its own top can be some rows away, and the paint
   * would then write over lines that are nowhere else. So xterm's top is moved to the row the
   * paint begins with, just before the paint is written. There is no public way to move it:
   * xterm's own buffer is used, and its version is pinned.
   */
  const REPAINT = /\x1b\[\?25l(?:\x1b\[8;\d+;\d+t)?\x1b\[H/g;
  /* How long after a new size a paint of the whole screen is taken to be its answer. */
  const REPAINT_WITHIN = 2000;
  const paintedRows = (text) => text.replace(REPAINT, '').split('\r\n')
    .map((row) => row.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trimEnd());

  function alignTop(term, painted) {
    if (term.buffer.active.type !== 'normal') return;
    const core = term._core;
    const b = core._bufferService.buffer;
    /* How many painted lines, and how many of them with text, are found from this row on. */
    const found = (at) => {
      let row = at;
      let n = 0;
      let words = 0;
      for (; n < painted.length && row < b.lines.length; n++) {
        let line = b.lines.get(row++).translateToString(false);
        while (row < b.lines.length && b.lines.get(row).isWrapped) line += b.lines.get(row++).translateToString(false);
        if (line.trimEnd() !== painted[n]) break;
        if (painted[n]) words++;
      }
      return { at, n, words };
    };
    const better = (a, c) => a.words > 0 && (a.words > c.words || (a.words === c.words && a.n > c.n));
    /* The nearest row wins among equal ones. */
    let best = found(b.ybase);
    for (let away = 1; away <= 6 * term.rows; away++) {
      for (const at of [b.ybase - away, b.ybase + away]) {
        if (at < 0 || at >= b.lines.length) continue;
        const here = found(at);
        if (better(here, best)) best = here;
      }
    }
    if (!best.words || best.at === b.ybase) return;
    const cursor = b.ybase + b.y;
    while (b.lines.length < best.at + term.rows) b.lines.push(b.getBlankLine(core._inputHandler._curAttrData));
    while (b.lines.length > best.at + term.rows) b.lines.pop();
    b.ybase = best.at;
    b.ydisp = best.at;
    b.y = Math.max(0, Math.min(term.rows - 1, cursor - best.at));
  }

  /* term.write for a terminal behind that ConPTY, shortly after a new size. */
  function writeAligned(term, bytes, done) {
    /* One character for one byte, so that a place in the text is the same place in the bytes. */
    const flat = new TextDecoder('latin1').decode(bytes);
    const starts = Array.from(flat.matchAll(REPAINT), (m) => m.index);
    let from = 0;
    for (const [i, start] of starts.entries()) {
      if (start > from) term.write(bytes.subarray(from, start));
      const painted = paintedRows(new TextDecoder().decode(bytes.subarray(start, starts[i + 1])));
      term.write('', () => alignTop(term, painted));
      from = start;
    }
    term.write(bytes.subarray(from), done);
  }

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
  /* A cursor with nothing going on stands still, so that an idle window draws nothing. */
  const STILL_AFTER = 15000;
  function stir(tab) {
    tab.stirred = Date.now();
    if (!tab.term.options.cursorBlink) tab.term.options.cursorBlink = true;
    tab.still ||= setTimeout(() => settle(tab), STILL_AFTER);
  }
  /* One timer a terminal, set again only when it runs out, not at every key. */
  function settle(tab) {
    const left = tab.stirred + STILL_AFTER - Date.now();
    tab.still = left > 0 ? setTimeout(() => settle(tab), left) : 0;
    if (!tab.still) tab.term.options.cursorBlink = false;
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

  /* beside: shown next to the active tab, in a split. */
  async function open(serverId, beside = false) {
    let opened;
    try { opened = await api.openSession(serverId); } catch (e) { return toast(e.message); }
    return add(opened.tabId, opened.server.name, serverId, null, beside);
  }

  /* A terminal on this computer. Without an id the one used last is opened. */
  async function openLocal(shellId = null, beside = false) {
    let opened;
    try { opened = await api.openLocalTerminal(shellId); } catch (e) { return toast(e.message); }
    return add(opened.tabId, opened.server.name, null, opened.shell, beside);
  }

  /*
   * shell: null for a server, {id, kind, name} for a local terminal. later: the tab is not
   * shown yet and connects when it first is.
   */
  function add(tabId, title, serverId, shell, beside, later) {
    Welcome.opened();
    Reopen.used();
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
      fontSize: App.settings.fontSize,
      scrollback: 10000,
      cursorBlink: true,
      theme: THEME,
      /* Find marks its matches with decorations, which xterm still calls a proposed API. */
      allowProposedApi: true,
      ...ptyOptions(App.info, shell),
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
    const head = el('div', { class: 'pane-head' }, el('span', { class: 'sys' }, el('span', { class: 'state', 'aria-hidden': 'true' })), el('span', { class: 'label' }), el('span', { class: 'sub' }), el('span', { class: 'head-group' }));
    const pane = el('div', { class: 'term-pane', role: 'group', 'data-tab': tabId }, head, host, bar);
    $('#terminals').append(pane);
    const tab = { id: tabId, serverId, shell, title, term, fit, search, pane, host, bar, message, reconnect, status: 'connecting', note: '', files: null, activity: '', cwd: undefined };
    tab.node = tabNode(tab);
    tabs.set(tabId, tab);
    order.push(tabId);
    term.open(host);
    term.textarea.addEventListener('focus', () => stir(tab));
    stir(tab);

    term.onData((d) => {
      stir(tab);
      api.input(tabId, d);
      if (!d.includes('\r')) return;
      (tab.shell ? Local : Files).terminalEnter(tab);
      /* The folder that tells this tab from another of the same name may have changed. */
      if (tab.sub !== '') learnFolder(tab, true);
    });
    term.onBell(() => notice(tab, 'bell'));
    search.onDidChangeResults((result) => { if (tabId === active) showCount(result); });
    term.onBinary((d) => api.inputBinary(tabId, d));
    const sendSize = throttled(RESIZE_EVERY, () => {
      if (shell && App.info.conpty === 'system') tab.repaintUntil = Date.now() + REPAINT_WITHIN;
      api.resize(tabId, term.cols, term.rows);
    });
    term.onResize(sendSize);
    new ResizeObserver(() => refit(tab)).observe(host);
    host.addEventListener('mouseup', (e) => {
      if (e.button === 0) setTimeout(() => { if (term.hasSelection()) api.writeClipboard(term.getSelection()); }, 0);
    });
    /* Whatever is pressed or focused inside a pane makes it the one that is typed into. */
    const focus = () => { if (split && active !== tabId) activate(tabId); };
    pane.addEventListener('mousedown', focus, true);
    pane.addEventListener('focusin', focus);
    head.addEventListener('mousedown', (e) => { e.preventDefault(); term.focus(); });
    pane.addEventListener('contextmenu', (e) => { e.preventDefault(); focus(); pasteClipboard(); });
    pane.addEventListener('paste', (e) => {
      e.preventDefault();
      e.stopPropagation();
      paste(tab, e.clipboardData.getData('text/plain'));
    }, true);

    if (later) {
      Object.assign(tab, { waiting: true, status: 'closed' });
      message.textContent = '○ Not connected yet';
      bar.hidden = false;
      return tab;
    }
    if (beside && tabs.has(active)) split = { ids: [active, tabId], ratio: split?.ratio || 0.5 };
    activate(tabId);
    refit(tab);
    return guard(api.connect(tabId, term.cols, term.rows));
  }

  /* A reopened tab connects when it is first on screen. */
  function wake(tab) {
    if (!tab.waiting || !onScreen(tab)) return;
    Object.assign(tab, { waiting: false, status: 'connecting' });
    tab.bar.hidden = true;
    refit(tab);
    guard(api.connect(tab.id, tab.term.cols, tab.term.rows));
  }

  /* What is opened again next time. */
  function snapshot() {
    return {
      tabs: order.map((id) => {
        const t = tabs.get(id);
        return { ...(t.shell ? { shell: t.shell.id } : { server: t.serverId }), folder: t.files?.path, pc: t.local?.path };
      }),
      active: order.indexOf(active),
      split: split ? split.ids.map((id) => order.indexOf(id)) : null,
      ratio: split?.ratio,
    };
  }

  /* The tabs of last time, all of them at once; only what is shown connects. */
  async function restore(wanted, last) {
    const made = new Map();
    for (const item of wanted) {
      let opened;
      try { opened = await (item.server ? api.openSession(item.server) : api.openLocalTerminal(item.shell)); } catch (e) { toast(e.message); continue; }
      const tab = add(opened.tabId, opened.server.name, item.server || null, item.server ? null : opened.shell, false, true);
      if (typeof item.folder === 'string' && item.server) Files.restore(tab, item.folder);
      if (typeof item.pc === 'string') Local.restore(tab, item.pc);
      made.set(item.at, tab.id);
    }
    if (!made.size) return;
    const pair = (Array.isArray(last.split) ? last.split : []).map((at) => made.get(at));
    if (pair.length === 2 && pair[0] && pair[1] && pair[0] !== pair[1]) split = { ids: pair, ratio: Number(last.ratio) || 0.5 };
    const front = made.get(last.active) || made.values().next().value;
    /* A split that leaves out the tab in front would put it in the place of one of the two. */
    if (split && !split.ids.includes(front)) split = null;
    activate(front);
  }

  function refit(tab) {
    if (!tab.pane.classList.contains('shown') || !tab.host.clientWidth || !tab.host.clientHeight) return;
    /*
     * Only when the room or the text changed: xterm's cell width depends a little on the number
     * of columns, so fitting again for the same room can flip between two of them.
     */
    const room = `${tab.host.clientWidth}x${tab.host.clientHeight}@${tab.term.options.fontSize}`;
    if (room === tab.room) return;
    tab.room = room;
    tab.fit.fit();
  }

  function activate(id) {
    const changed = active !== id;
    over = false;
    /* A tab that is not on screen takes the place of the focused one. */
    if (split && id && !split.ids.includes(id)) split.ids[Math.max(0, split.ids.indexOf(active))] = id;
    active = id;
    for (const t of tabs.values()) if (onScreen(t)) t.activity = '';
    showPanes();
    renderTabs();
    if (changed) reveal();
    renderEmpty();
    const tab = current();
    /* A local tab has its own arrangement of panels. */
    App.relayout();
    if (tab) { refit(tab); tab.term.focus(); }
    const woken = [...tabs.values()].filter((t) => t.waiting && onScreen(t));
    woken.forEach(wake);
    if (woken.length) renderTabs();
    closeFind();
    Files.show(tab?.shell ? null : tab);
    Local.show(tab);
    App.status();
  }

  const statusOf = (t) => {
    if (t.waiting) return ['○', 'Not connected yet'];
    const [glyph, label] = STATUS[t.status];
    return [glyph, t.shell ? { Connecting: 'Starting', Connected: 'Running', Disconnected: 'Ended', Error: 'Error' }[label] : label];
  };

  /* ---------- the tab bar ---------- */
  /* Whether the tab is on screen: what is seen is not news. */
  const onScreen = (t) => (split ? split.ids.includes(t.id) : t.id === active);

  function notice(tab, kind) {
    if (onScreen(tab) || tab.activity === kind || tab.activity === 'bell') return;
    tab.activity = kind;
    renderTab(tab);
  }

  /* Each tab keeps one element for as long as it lives. */
  function tabNode(tab) {
    const close_ = el('button', { type: 'button', class: 'icon', tabindex: '-1', title: 'Close tab (Ctrl+Shift+W)', 'aria-label': 'Close tab', onclick: () => close(tab.id) }, icon('x', 14));
    const node = el('div', { class: 'tab', role: 'tab', tabindex: '-1', 'data-id': tab.id },
      el('span', { class: 'sys' }, el('span', { class: 'state', role: 'img' })),
      el('span', { class: 'activity', role: 'img', hidden: true }),
      el('span', { class: 'name' }, el('span', { class: 'label' }), el('span', { class: 'sub' })),
      close_);
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      activate(tab.id);
      dragTab(tab.id, e);
    });
    node.addEventListener('mousedown', (e) => { if (e.button !== 2) e.preventDefault(); });
    node.addEventListener('auxclick', (e) => { if (e.button === 1) close(tab.id); });
    node.addEventListener('contextmenu', (e) => { e.preventDefault(); tabMenu(tab.id, e.clientX, e.clientY); });
    node.addEventListener('keydown', (e) => tabKey(tab.id, e));
    return node;
  }

  function tabKey(id, e) {
    if (e.target !== tabs.get(id)?.node || e.ctrlKey || e.altKey || e.metaKey) return;
    const at = order.indexOf(id);
    const go = (i) => { const next = tabs.get(order[(i + order.length) % order.length]).node; next.tabIndex = 0; e.target.tabIndex = -1; next.focus(); next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); };
    const handlers = {
      ArrowLeft: () => go(at - 1),
      ArrowRight: () => go(at + 1),
      Home: () => go(0),
      End: () => go(order.length - 1),
      Enter: () => activate(id),
      ' ': () => activate(id),
      Delete: () => close(id),
      ContextMenu: () => menuAt(id),
      F10: e.shiftKey ? () => menuAt(id) : null,
    };
    if (!handlers[e.key]) return;
    e.preventDefault();
    handlers[e.key]();
  }

  function menuAt(id) {
    const box = tabs.get(id).node.getBoundingClientRect();
    tabMenu(id, box.left + 8, box.bottom);
    $('#menu button:not(:disabled)')?.focus();
  }

  function tabMenu(id, x, y) {
    const tab = tabs.get(id);
    if (!tab) return;
    popupMenu(x, y, [
      { label: 'Duplicate tab', run: () => duplicate(id) },
      { label: tab.shell ? 'Restart' : 'Reconnect', disabled: tab.status !== 'closed' && tab.status !== 'error', run: () => { activate(id); doReconnect(id); } },
      ...extraTabItems(id),
      null,
      { label: 'Close', key: id === active ? 'Ctrl+Shift+W' : '', run: () => close(id) },
      { label: 'Close others', disabled: order.length < 2, run: () => closeOthers(id) },
    ]);
  }
  const extraTabItems = (id) => [{ label: 'Open beside', disabled: id === active || !!split?.ids.includes(id), run: () => openBeside(id) }];

  /* ---------- split ---------- */
  const other = () => split?.ids.find((x) => x !== active) || null;
  function openBeside(id) {
    if (!tabs.has(id) || id === active) return;
    if (!split) split = { ids: [active, id], ratio: 0.5 };
    else if (!split.ids.includes(id)) split.ids[split.ids.indexOf(other())] = id;
    activate(id);
  }
  function sameAgain() {
    const tab = current();
    if (tab) (tab.shell ? openLocal(tab.shell.id, true) : open(tab.serverId, true));
  }
  function closeSplit() {
    split = null;
    activate(active);
  }
  function swap() {
    if (!split) return;
    split.ids.reverse();
    activate(active);
  }
  function focusOther() {
    if (split) activate(other());
  }
  async function direct(splitDirection) {
    await App.save({ splitDirection });
    showPanes();
    renderTabs();
    for (const t of tabs.values()) refit(t);
    placeFind();
  }

  function splitMenu(anchor = $('#btn-split')) {
    if (!current()) return;
    const box = anchor.getBoundingClientRect();
    const column = App.settings.splitDirection === 'col';
    const ways = [
      { label: 'Side by side', checked: !column, run: () => direct('row') },
      { label: 'Stacked', checked: column, run: () => direct('col') },
    ];
    const rest = order.filter((id) => id !== active);
    popupMenu(box.left, box.bottom + 4, split ? [
      { label: 'Swap', run: swap }, ...ways, null,
      { label: 'Close split', run: closeSplit },
    ] : [
      { heading: 'Split with' },
      { label: 'Same server again', run: sameAgain },
      ...rest.map((id) => { const t = tabs.get(id); return { label: t.sub ? `${t.title}  ${t.sub}` : t.title, run: () => openBeside(id) }; }),
      null, ...ways,
    ], { from: anchor });
    $('#menu button')?.focus();
  }

  /* The smallest a pane may be: about 20 columns by 4 rows. */
  function smallest() {
    const tab = current();
    const screen = tab?.host.querySelector('.xterm-screen');
    const cell = screen?.clientWidth ? [screen.clientWidth / tab.term.cols, screen.clientHeight / tab.term.rows] : [App.settings.fontSize * 0.6, App.settings.fontSize * 1.2];
    return { row: Math.ceil(cell[0] * 20) + 24, col: Math.ceil(cell[1] * 4) + HEAD + 10 };
  }

  /* Which panes are on screen and where. Nothing is moved in the page, so a terminal keeps what it has. */
  function showPanes() {
    const box = $('#terminals');
    const bar = $('#split-bar');
    let way = '';
    if (split) {
      const min = smallest();
      /* Too narrow for two beside each other: one above the other until there is room again. */
      way = App.settings.splitDirection === 'col' || (box.clientWidth && box.clientWidth < 2 * min.row + BAR) ? 'col' : 'row';
      const total = (way === 'row' ? box.clientWidth : box.clientHeight) - BAR;
      const least = total > 0 ? min[way] / total : 0;
      const ratio = least < 0.5 ? Math.min(1 - least, Math.max(least, split.ratio)) : 0.5;
      box.style.setProperty('--ratio', String(ratio));
      bar.setAttribute('aria-orientation', way === 'row' ? 'vertical' : 'horizontal');
      bar.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      bar.setAttribute('aria-valuemin', String(Math.round(Math.min(least, 0.5) * 100)));
      bar.setAttribute('aria-valuemax', String(Math.round(Math.max(1 - least, 0.5) * 100)));
    }
    box.classList.toggle('split', !!split);
    box.classList.toggle('row', way === 'row');
    box.classList.toggle('col', way === 'col');
    bar.hidden = !split;
    for (const t of tabs.values()) {
      const slot = split ? split.ids.indexOf(t.id) : -1;
      t.pane.classList.toggle('active', t.id === active);
      t.pane.classList.toggle('shown', onScreen(t));
      if (slot < 0) delete t.pane.dataset.slot;
      else t.pane.dataset.slot = ['a', 'b'][slot];
    }
    const button = $('#btn-split');
    button.disabled = !tabs.size;
    button.setAttribute('aria-pressed', String(!!split));
    const icon_ = App.settings.splitDirection === 'col' ? 'square-split-vertical' : 'square-split-horizontal';
    if (button.firstElementChild?.dataset.name !== icon_) button.replaceChildren(icon(icon_));
  }

  /* The picture in front of the status dot, drawn again only when it changes. */
  function picture(holder, system) {
    const before = holder.querySelector('svg');
    if (before?.dataset.system === system.kind) return;
    before?.remove();
    holder.prepend(Systems.icon(system.kind));
  }

  /* The head of a pane says which tab it shows, so that focus does not rest on colour. */
  function renderHead(t, label) {
    const head = t.pane.querySelector('.pane-head');
    const group = t.serverId ? Sidebar.groupOf(t.serverId) : null;
    head.querySelector('.state').textContent = STATUS[t.status][0];
    head.querySelector('.state').className = `state ${t.status}`;
    picture(head.querySelector('.sys'), Systems.forTab(t));
    head.querySelector('.sys').title = Systems.forTab(t).label;
    head.querySelector('.label').textContent = t.title;
    head.querySelector('.sub').textContent = t.sub;
    const tag = head.querySelector('.head-group');
    tag.hidden = !group;
    tag.textContent = group ? Panel.clean(group.name) : '';
    for (const node of [tag, t.pane]) {
      if (group?.color) node.dataset.color = group.color;
      else delete node.dataset.color;
    }
    t.pane.setAttribute('aria-label', `${t.title} ${t.sub}, ${label.toLowerCase()}${t.id === active ? ', focused' : ''}`);
  }

  async function duplicate(id) {
    const source = tabs.get(id);
    if (!source) return;
    const before = new Set(order);
    const done = source.shell ? openLocal(source.shell.id) : open(source.serverId);
    await done;
    const added = order.find((x) => !before.has(x));
    if (added && tabs.has(id)) move(added, order.indexOf(id) + 1);
  }

  async function closeOthers(id) {
    activate(id);
    for (const other of order.filter((x) => x !== id)) {
      await close(other);
      /* "Cancel" in the question about one tab stops there. */
      if (tabs.has(other)) return;
    }
  }

  /* Puts a tab at a place in the row. */
  function move(id, to) {
    const from = order.indexOf(id);
    to = Math.max(0, Math.min(order.length - 1, to));
    if (from < 0 || from === to) return;
    order.splice(from, 1);
    order.splice(to, 0, id);
    renderTabs();
  }
  function shift(step) {
    if (!active) return;
    move(active, order.indexOf(active) + step);
    reveal();
  }

  /* A tab follows the pointer along the row; Esc puts it back. */
  function dragTab(id, press) {
    const from = order.indexOf(id);
    let dragging = false;
    const onMove = (e) => {
      if (!dragging && Math.abs(e.clientX - press.clientX) < 5) return;
      dragging = true;
      tabs.get(id)?.node.classList.add('dragging');
      const strip = $('#tabs');
      const box = strip.getBoundingClientRect();
      if (e.clientX < box.left + 24) strip.scrollLeft -= 24;
      else if (e.clientX > box.right - 24) strip.scrollLeft += 24;
      /* Past the middle of a neighbour, the two change places. */
      const others = order.filter((x) => x !== id).map((x) => tabs.get(x).node.getBoundingClientRect());
      move(id, others.filter((r) => e.clientX > r.left + r.width / 2).length);
    };
    const done = (e) => {
      removeEventListener('pointermove', onMove);
      removeEventListener('pointerup', done);
      removeEventListener('pointercancel', done);
      removeEventListener('keydown', escape, true);
      tabs.get(id)?.node.classList.remove('dragging');
      if (dragging) reveal();
      if (e.type === 'pointercancel') move(id, from);
    };
    const escape = (e) => {
      if (e.key !== 'Escape' || !dragging) return;
      e.preventDefault();
      e.stopPropagation();
      move(id, from);
      done(e);
    };
    addEventListener('pointermove', onMove);
    addEventListener('pointerup', done);
    addEventListener('pointercancel', done);
    addEventListener('keydown', escape, true);
  }

  /*
   * What tells tabs of the same name apart: the folder of each terminal when those are known
   * and differ, else user@host when those differ, else a number.
   */
  function subtitles() {
    const out = new Map(order.map((id) => [id, '']));
    const named = new Map();
    for (const id of order) named.set(tabs.get(id).title, [...(named.get(tabs.get(id).title) || []), id]);
    for (const same of named.values()) {
      if (same.length < 2) continue;
      const list = same.map((id) => tabs.get(id));
      const differ = (values) => values.every(Boolean) && new Set(values).size === values.length;
      const folders = list.map((t) => (t.cwd ? Panel.clean(t.cwd) : ''));
      const addresses = list.map((t) => (t.serverId ? Sidebar.address(t.serverId) : ''));
      const numbers = list.map((t, i) => String(i + 1));
      const chosen = differ(folders) ? folders : differ(addresses) ? addresses : numbers;
      same.forEach((id, i) => out.set(id, chosen[i]));
      for (const t of list) if (t.cwd === undefined) learnFolder(t);
    }
    return out;
  }

  /* Asked only for tabs that share a name. Enter gives the command a moment first. */
  function learnFolder(tab, again) {
    if (tab.status !== 'connected' || (tab.folderTimer && !again)) return;
    clearTimeout(tab.folderTimer);
    tab.folderTimer = setTimeout(async () => {
      const result = await api.terminalCwd(tab.id).catch(() => null);
      tab.folderTimer = null;
      if (!tabs.has(tab.id)) return;
      const path = result?.supported ? result.path : null;
      if (path === tab.cwd || (!path && !result?.supported && tab.cwd !== undefined)) return;
      tab.cwd = path || null;
      renderTabs();
    }, 600);
  }

  function renderTab(t, position) {
    const [glyph, label] = statusOf(t);
    const node = t.node;
    const selected = t.id === active;
    for (const name of Object.keys(STATUS)) node.classList.toggle(name, t.status === name);
    node.classList.toggle('active', selected);
    node.setAttribute('aria-selected', String(selected));
    node.tabIndex = selected ? 0 : -1;
    const group = t.serverId && App.settings.tabColors !== false ? Sidebar.groupOf(t.serverId) : null;
    if (group?.color) node.dataset.color = group.color;
    else delete node.dataset.color;
    const sub = position ?? t.sub ?? '';
    t.sub = sub;
    const system = Systems.forTab(t);
    picture(node.querySelector('.sys'), system);
    node.title = `${t.title} (${label})\n${system.label}${sub ? `\n${sub}` : ''}${group ? `\nGroup: ${Panel.clean(group.name)}` : ''}`;
    const state = node.querySelector('.state');
    if (state.textContent !== glyph) state.textContent = glyph;
    state.setAttribute('aria-label', label);
    const mark = node.querySelector('.activity');
    mark.hidden = !t.activity;
    if (mark.dataset.kind !== t.activity) {
      mark.dataset.kind = t.activity;
      mark.replaceChildren(...(t.activity === 'bell' ? [icon('bell', 13)] : []));
      mark.setAttribute('aria-label', t.activity === 'bell' ? 'Bell in this terminal' : t.activity ? 'New output' : '');
      mark.title = mark.getAttribute('aria-label');
    }
    node.querySelector('.label').textContent = t.title;
    node.querySelector('.sub').textContent = sub;
    node.querySelector('.sub').classList.toggle('number', /^\d+$/.test(sub));
    renderHead(t, label);
  }

  function renderTabs() {
    const strip = $('#tabs');
    const subs = subtitles();
    order.forEach((id, i) => {
      const t = tabs.get(id);
      renderTab(t, subs.get(id));
      if (strip.children[i] !== t.node) strip.insertBefore(t.node, strip.children[i] || null);
    });
    const count = $('#btn-tabs');
    count.hidden = !order.length;
    $('.tool-label', count).textContent = String(order.length);
    count.setAttribute('aria-label', `All tabs, ${order.length} open`);
    shade();
    renderRail();
    Sidebar.markConnected();
    Reopen.changed();
  }

  /* The edge says when there are more tabs beyond it. */
  function shade() {
    const strip = $('#tabs');
    const wrap = $('#tabwrap');
    wrap.classList.toggle('more-left', strip.scrollLeft > 1);
    wrap.classList.toggle('more-right', strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
  }
  function reveal() {
    current()?.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    shade();
  }

  /* All tabs, with a box to search them. */
  function listMenu(anchor) {
    const box = anchor.getBoundingClientRect();
    const input = el('input', { type: 'text', class: 'menu-search', placeholder: 'Search tabs', 'aria-label': 'Search tabs', spellcheck: 'false' });
    const items = order.map((id) => {
      const t = tabs.get(id);
      const system = Systems.forTab(t);
      return { label: t.sub ? `${t.title}  ${t.sub}` : t.title, checked: id === active, icon: Systems.badge(system), title: system.label, run: () => activate(id) };
    });
    /* In a narrow window the two text buttons are not in the bar. */
    const size = $('#btn-larger').getClientRects().length ? [] : [null, { label: 'Smaller terminal text', run: () => App.textSize(-1) }, { label: 'Larger terminal text', run: () => App.textSize(1) }];
    popupMenu(box.left, box.bottom + 4, [{ node: input }, ...items, ...size], { from: anchor });
    const shown = () => [...$('#menu').querySelectorAll('[role^=menuitem]')];
    input.addEventListener('input', () => {
      const wanted = input.value.trim().toLowerCase();
      for (const b of shown()) b.hidden = !b.textContent.toLowerCase().includes(wanted);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); shown().find((b) => !b.hidden)?.click(); }
    });
    input.focus();
  }

  function init() {
    const strip = $('#tabs');
    addEventListener('keydown', escapeWelcome, true);
    strip.addEventListener('scroll', shade);
    strip.addEventListener('wheel', (e) => { if (!e.deltaX) strip.scrollLeft += e.deltaY; }, { passive: true });
    new ResizeObserver(() => { reveal(); }).observe(strip);
    $('#btn-tabs').addEventListener('click', (e) => listMenu(e.currentTarget));
    $('#find-input').addEventListener('input', () => find(false, true));
    $('#btn-split').addEventListener('click', (e) => splitMenu(e.currentTarget));
    new ResizeObserver(() => { showPanes(); placeFind(); }).observe($('#terminals'));
    const bar = $('#split-bar');
    const column = () => $('#terminals').classList.contains('col');
    const set = (ratio) => {
      if (!split) return;
      split.ratio = Math.min(0.95, Math.max(0.05, ratio));
      showPanes();
      Reopen.changed();
      placeFind();
    };
    const nudge = (by) => (times) => set(Number($('#terminals').style.getPropertyValue('--ratio')) + by * times);
    App.splitter(bar, {
      axis: () => (column() ? 'row' : 'col'),
      start: () => ({
        move: (e) => {
          const box = $('#terminals').getBoundingClientRect();
          set(column() ? (e.clientY - box.top) / box.height : (e.clientX - box.left) / box.width);
        },
        end: () => {},
      }),
      keys: { ArrowLeft: nudge(-0.02), ArrowUp: nudge(-0.02), ArrowRight: nudge(0.02), ArrowDown: nudge(0.02) },
      reset: () => set(0.5),
    });
    bar.title = 'Split: drag, or use the arrow keys; double-click for halves';
    showPanes();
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

  /* The welcome page was asked for while tabs are open. */
  let over = false;

  function renderEmpty() {
    const box = $('#empty');
    if (!tabs.size) over = false;
    box.hidden = tabs.size > 0 && !over;
    box.classList.toggle('over', over);
    if (!box.hidden) Welcome.render(box, over);
  }

  function hideWelcome() {
    if (!over) return;
    over = false;
    renderEmpty();
    current()?.term.focus();
  }

  /* On top of the terminals, which keep running; Esc or a click on a tab goes back. */
  function showWelcome() {
    if (tabs.size) over = true;
    else Welcome.hold();
    renderEmpty();
    $('#empty').querySelector('button')?.focus();
  }

  function escapeWelcome(e) {
    if (!over || e.key !== 'Escape' || document.querySelector('dialog, #menu')) return;
    e.preventDefault();
    e.stopPropagation();
    hideWelcome();
  }

  /* Alt+1 to Alt+8: that tab; Alt+9: the last one. */
  function jump(n) {
    const id = n === 9 ? order[order.length - 1] : order[n - 1];
    if (id) activate(id);
  }

  function setStatus(id, status, note) {
    const tab = tabs.get(id);
    if (!tab) return;
    if (status === 'connected' && tab.status !== 'connected') {
      tab.cwd = undefined;
      if (tab.serverId) Welcome.used(tab.serverId);
    }
    tab.status = status;
    tab.note = note;
    const ended = status === 'closed' || status === 'error';
    /* Long work before the shell, such as an installation, says what is going on. */
    const working = status === 'connecting' && !!note;
    tab.bar.hidden = !ended && !working;
    tab.reconnect.hidden = !ended;
    tab.bar.classList.toggle('error', status === 'error');
    const buffer = tab.term.buffer.active;
    tab.bar.classList.toggle('top', buffer.cursorY > tab.term.rows - 4);
    tab.message.textContent = `${status === 'error' ? '⚠' : working ? '◌' : '○'} ${note || (tab.shell ? 'Process ended' : 'Disconnected')}`;
    renderTabs();
    refit(tab);
    App.status();
    if (tab.shell) Local.onStatus(tab);
    else Files.onStatus(tab);
    if (status !== 'connected') Local.lost(id, tab.title);
    if (status === 'connected' && id === active && !over && !document.querySelector('dialog')) tab.term.focus();
  }

  function data(id, bytes) {
    const tab = tabs.get(id);
    if (!tab) return;
    notice(tab, 'output');
    stir(tab);
    const done = () => api.ack(id, bytes.length);
    if (tab.repaintUntil > Date.now()) writeAligned(tab.term, bytes, done);
    else tab.term.write(bytes, done);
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
    const feeding = !busy && Transfers.feeding(id);
    const unsaved = await api.unsavedEdits(id).catch(() => 0);
    /* A local terminal is only asked about when something would be cut off. */
    const running = tab.shell ? await api.terminalBusy(id).catch(() => true) : false;
    if (running) {
      const text = tab.shell.kind === 'wsl'
        ? 'Programs inside the distribution cannot be checked from here. Closing the tab ends the terminal and what runs in it.'
        : 'A program is still running in this terminal. Closing the tab ends it.';
      if (!(await confirmBox(`Close "${tab.title}"?`, [el('p', { text })], 'Close tab', true))) { tab.closing = false; return; }
    } else if (!tab.shell && (busy || feeding || unsaved || installing || tab.status === 'connected')) {
      const lines = [];
      if (unsaved) lines.push(`${unsaved} edited file${unsaved === 1 ? ' is' : 's are'} not uploaded. The local cop${unsaved === 1 ? 'y is' : 'ies are'} kept.`);
      if (busy) lines.push('File transfers are still running and will be cancelled.');
      else if (feeding) lines.push('Files are still being copied from this server. The copy will stop.');
      else if (installing) lines.push('openssh-server is still being installed. The installation carries on without this tab.');
      else if (!unsaved) lines.push('The session is still connected.');
      if (!(await confirmBox(`Close "${tab.title}"?`, lines.map((text) => el('p', { text })), 'Close tab', true))) { tab.closing = false; return; }
    }
    await guard(api.closeSession(id));
    const index = order.indexOf(id);
    /* Closing one side of a split ends the split; the other side fills the room. */
    const other = split?.ids.includes(id) ? split.ids.find((x) => x !== id) : null;
    if (other) split = null;
    order.splice(index, 1);
    tabs.delete(id);
    clearTimeout(tab.folderTimer);
    clearTimeout(tab.still);
    tab.term.dispose();
    tab.pane.remove();
    tab.node.remove();
    Transfers.drop(id);
    Local.lost(id, tab.title);
    if (active === id) activate(other || order[Math.min(index, order.length - 1)] || null);
    else if (other) activate(active);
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

  /* The colours of matches: all of them, and the one that is shown. */
  const MATCHES = { matchBackground: '#5E4428', matchOverviewRuler: '#F2A65A', activeMatchBackground: '#9A6428', activeMatchColorOverviewRuler: '#F2A65A' };

  function openFind() {
    if (!current()) return;
    App.expandTerminal();
    const bar = $('#findbar');
    const was = !bar.hidden;
    bar.hidden = false;
    if (!was) { $('#find-count').textContent = ''; $('#find-input').classList.remove('missing'); }
    placeFind();
    $('#find-input').focus();
    $('#find-input').select();
    if (!was && $('#find-input').value) find(false, true);
  }
  function closeFind() {
    if ($('#findbar').hidden) return;
    /* A picture fades out; the bar itself is gone at once and takes no more keys. */
    ghost($('#findbar'), 80);
    $('#findbar').hidden = true;
    for (const t of tabs.values()) t.search.clearDecorations();
    current()?.term.focus();
  }
  /* Find stands in the corner of the terminal it searches. */
  function placeFind() {
    const bar = $('#findbar');
    const tab = current();
    if (bar.hidden || !tab) return;
    const pane = tab.pane.getBoundingClientRect();
    const center = $('#center').getBoundingClientRect();
    bar.style.top = `${pane.top - center.top + 6}px`;
    /* It stays over its pane, also a narrow one. */
    bar.style.right = `${center.right - pane.right + Math.min(20, Math.max(4, pane.width - 340))}px`;
    bar.style.maxWidth = `${pane.width - 8}px`;
  }
  function showCount({ resultIndex, resultCount }) {
    if ($('#findbar').hidden) return;
    const text = $('#find-input').value;
    $('#find-count').textContent = !text ? '' : !resultCount ? 'No results' : resultIndex < 0 ? `${resultCount} found` : `${resultIndex + 1} of ${resultCount}`;
    $('#find-input').classList.toggle('missing', !!text && !resultCount);
  }
  function find(back, typing = false) {
    const tab = current();
    const text = $('#find-input').value;
    if (!tab) return;
    if (!text) {
      tab.search.clearDecorations();
      tab.term.clearSelection();
      showCount({ resultIndex: -1, resultCount: 0 });
      return;
    }
    const options = { decorations: MATCHES, incremental: typing };
    const found = back ? tab.search.findPrevious(text, options) : tab.search.findNext(text, options);
    $('#find-input').classList.toggle('missing', !found);
    if (!found) $('#find-count').textContent = 'No results';
  }

  function setFontSize(size) {
    for (const t of tabs.values()) { t.term.options.fontSize = size; refit(t); }
    showPanes();
  }

  return { ptyOptions, writeAligned, open, openLocal, renderRail, render: renderTabs, init, shift, move, placeFind, splitMenu, focusOther, closeSplit,
    split: () => split && { ids: [...split.ids] },
    /* A split of a server tab and a local one keeps one arrangement of panels, so that moving between them resizes nothing. */
    mixedSplit: () => !!split && split.ids.some((id) => !tabs.get(id)?.shell),
    activate, close, cycle, jump, snapshot, restore, showWelcome, current, setStatus, data, renderEmpty, pasteClipboard, copySelection, openFind, closeFind, find, setFontSize, get: (id) => tabs.get(id), all: () => [...tabs.values()] };
})();
