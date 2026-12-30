// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* The whole page. Text from a server or a disk only ever goes in through textContent. */
(() => {
  const { invoke, Channel } = window.__TAURI__.core;
  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    node.append(...children);
    return node;
  };
  /* Names must not move other text about: no controls, no bidi overrides. */
  const UNSAFE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
  const clean = (text) => String(text ?? '').replace(UNSAFE, '\ufffd');
  const THEME = {
    background: '#0E0F12', foreground: '#F4F5F7', cursor: '#38B6E0', cursorAccent: '#14161A', selectionBackground: '#2c6478',
    black: '#2a2e37', red: '#EE4A73', green: '#5fd38a', yellow: '#e8c468', blue: '#5b9dff', magenta: '#c58af9', cyan: '#38B6E0', white: '#d5d8de',
    brightBlack: '#6b7280', brightRed: '#ff7a9a', brightGreen: '#85e8a9', brightYellow: '#ffdd8a', brightBlue: '#88b8ff', brightMagenta: '#dcb0ff', brightCyan: '#74d4f4', brightWhite: '#ffffff',
  };

  const app = $('#app');
  const form = $('#connect');
  const tabs = new Map();
  let active = null;

  for (const button of document.querySelectorAll('[data-icon]')) button.prepend(icon(button.dataset.icon, 14));

  /* ---------- dialogs ---------- */
  function dialog(title, body, buttons, tone) {
    return new Promise((resolve) => {
      const box = el('dialog', tone ? { class: tone } : {});
      const done = (value) => { box.close(); box.remove(); resolve(value); };
      const row = el('div', { class: 'modal-buttons' }, ...buttons.map(([label, value, primary]) =>
        el('button', { type: 'button', text: label, class: primary ? 'primary' : '', onclick: () => done(typeof value === 'function' ? value() : value) })));
      box.append(el('h2', { text: title }), el('div', { class: 'modal-body' }, ...body), row);
      box.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });
      document.body.append(box);
      box.showModal();
    });
  }
  const tell = (text) => dialog('Dermaga Prototype', [el('p', { text: clean(text) })], [['Close', null, true]]);

  async function ask(tab, id, question) {
    let values = null;
    if (question.kind === 'hostkey') {
      const trusted = await dialog('Unknown server', [
        el('p', { text: `${question.host}:${question.port} has not been seen before. Trust its key?` }),
        el('p', { class: 'mono', text: `${question.type}  ${question.fingerprint}` }),
      ], [['Cancel', false], ['Trust and connect', true, true]]);
      values = trusted ? [] : null;
    } else {
      const inputs = question.prompts.map((p) => el('input', { type: p.echo ? 'text' : 'password', maxlength: '1024' }));
      const ok = await dialog(question.title || 'The server asks', [
        ...(question.instructions ? [el('p', { text: question.instructions })] : []),
        ...question.prompts.map((p, i) => el('label', {}, el('span', { text: p.prompt }), inputs[i])),
      ], [['Cancel', false], ['Answer', true, true]]);
      if (ok) values = inputs.map((i) => i.value);
      for (const i of inputs) i.value = '';
    }
    await tab.ready;
    invoke('answer', { tab: tab.id, ask: id, values }).catch(() => {});
  }

  /* ---------- terminals ---------- */
  function newTerminal(title, kind) {
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 14,
      scrollback: 10000,
      cursorBlink: true,
      theme: THEME,
      /* Links sent by the server are never opened. */
      linkHandler: { activate: () => {} },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const host = el('div', { class: 'term-host' });
    const message = el('span');
    const bar = el('div', { class: 'term-status' }, message);
    bar.hidden = true;
    const pane = el('div', { class: 'term-pane' }, host, bar);
    $('#terminals').append(pane);
    const dot = el('span', { class: 'state', text: '●' });
    const tab = { id: null, kind, title, term, fit, pane, bar, message, dot, path: null, entries: [], selected: -1, request: 0, scroll: 0, jobs: new Map(), server: title };
    tab.item = el('div', { class: 'tab' }, dot,
      el('button', { class: 'pick', role: 'tab', text: clean(title), title: clean(title), onclick: () => select(tab) }),
      el('button', { class: 'icon', 'aria-label': 'Close tab', title: 'Close tab', onclick: () => close(tab) }, icon('x', 14)));
    $('#tablist').append(tab.item);

    /*
     * Input is sent one call after another, so that it arrives in order. What is typed or
     * answered before the program has said the tab's number waits for it: ConPTY asks for
     * the cursor position at once and stands still until it has the answer.
     */
    let known;
    tab.ready = new Promise((resolve) => { known = resolve; });
    let sending = tab.ready;
    const send = (name, args) => { sending = sending.then(() => invoke(name, { tab: tab.id, ...args })).catch(() => {}); };
    term.onData((data) => {
      for (let i = 0; i < data.length; i += 65536) send('term_write', { data: data.slice(i, i + 65536) });
    });
    term.onResize(({ cols, rows }) => send('term_resize', { cols, rows }));

    let processed = 0;
    let acking = false;
    const ack = () => {
      if (acking || !processed || tab.id === null) return;
      const bytes = processed;
      processed = 0;
      acking = true;
      invoke('term_ack', { tab: tab.id, bytes }).catch(() => {}).finally(() => { acking = false; ack(); });
    };
    tab.sink = new Channel();
    tab.sink.onmessage = (got) => {
      if (got instanceof ArrayBuffer) {
        term.write(new Uint8Array(got), () => { processed += got.byteLength; ack(); });
      } else received(tab, got);
    };
    tab.opened = (id) => {
      /* Closed before the program had answered. */
      if (tab.closed) {
        invoke('term_close', { tab: id }).catch(() => {});
        return;
      }
      tab.id = id;
      tabs.set(id, tab);
      known();
      ack();
      send('term_resize', { cols: term.cols, rows: term.rows });
    };
    tab.discard = () => { term.dispose(); pane.remove(); tab.item.remove(); };

    active = tab;
    show();
    term.open(host);
    fit.fit();
    new ResizeObserver(() => { if (pane.classList.contains('shown')) fit.fit(); }).observe(host);
    return tab;
  }

  function received(tab, event) {
    if (event.t === 'status') {
      tab.status = event.state;
      tab.dot.className = `state ${event.state}`;
      tab.dot.title = event.state;
      tab.bar.hidden = event.state === 'connected';
      tab.bar.classList.toggle('error', event.state === 'error');
      tab.message.textContent = clean(event.message);
      if (event.state === 'connected') {
        tab.term.focus();
        if (tab.kind === 'ssh') opened(tab);
      }
    } else if (event.t === 'ask') ask(tab, event.ask, event.question);
    else if (event.t === 'transfer') transfer(tab, event);
  }

  /* The tab id may arrive after the first message of the channel. */
  async function opened(tab) {
    await tab.ready;
    list(tab, null);
  }

  function select(tab) {
    active = tab;
    show();
    tab.fit.fit();
    tab.term.focus();
  }

  function close(tab) {
    tab.closed = true;
    if (tab.id !== null) {
      invoke('term_close', { tab: tab.id }).catch(() => {});
      tabs.delete(tab.id);
    }
    tab.discard();
    if (active === tab) active = [...tabs.values()].at(-1) || null;
    show();
  }

  function show() {
    form.hidden = !!active;
    for (const t of $('#terminals').children) t.classList.toggle('shown', t === active?.pane);
    for (const t of $('#tablist').children) t.classList.toggle('active', t === active?.item);
    app.classList.toggle('no-panel', active?.kind !== 'ssh');
    if (active?.kind === 'ssh') renderPanel();
  }

  async function open(title, kind, command, args) {
    const tab = newTerminal(title, kind);
    try {
      tab.opened(await invoke(command, { ...args, cols: tab.term.cols, rows: tab.term.rows, sink: tab.sink }));
    } catch (e) {
      if (!tab.closed) {
        close(tab);
        tell(String(e));
      }
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = form.elements;
    const fields = { host: f.host.value.trim(), port: Number(f.port.value), user: f.user.value, auth: f.auth.value, secret: f.secret.value, keyPath: f.keyPath.value };
    f.secret.value = '';
    open(`${fields.user}@${fields.host}`, 'ssh', 'ssh_open', { form: fields });
  });
  form.elements.auth.addEventListener('change', () => {
    const key = form.elements.auth.value === 'key';
    $('#key-row').hidden = !key;
    $('#secret-label').textContent = key ? 'Passphrase (if the key has one)' : 'Password';
  });
  $('#btn-key').addEventListener('click', async () => {
    const path = await invoke('pick_key').catch(() => null);
    if (path) form.elements.keyPath.value = path;
  });
  $('#btn-ssh').addEventListener('click', () => { active = null; show(); form.elements.host.focus(); });

  /* ---------- the file panel: only the rows in view exist in the page ---------- */
  const ROW = 26;
  const listBox = $('#fs-list');
  const space = $('.filespace', listBox);
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const date = (t) => {
    if (!t) return '';
    const d = new Date(t * 1000);
    const two = (n) => String(n).padStart(2, '0');
    const day = `${two(d.getDate())} ${MONTHS[d.getMonth()]}`;
    return d.getFullYear() === new Date().getFullYear() ? `${day} ${two(d.getHours())}:${two(d.getMinutes())}` : `${day} ${d.getFullYear()}`;
  };
  const bytes = (n) => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    for (; n >= 1024 && i < units.length - 1; i++) n /= 1024;
    return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${units[i]}`;
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const join = (dir, name) => `${dir.replace(/\/+$/, '')}/${name}`;
  const parent = (path) => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

  async function list(tab, path) {
    const request = ++tab.request;
    tab.loading = true;
    tab.error = '';
    if (tab === active) renderPanel();
    try {
      const got = await invoke('fs_list', { tab: tab.id, path });
      if (request !== tab.request) return;
      tab.path = got.path;
      tab.entries = got.entries.sort((a, b) => (b.kind === 'dir') - (a.kind === 'dir') || collator.compare(a.name, b.name));
      tab.truncated = got.truncated;
      tab.selected = -1;
      tab.scroll = 0;
    } catch (e) {
      if (request !== tab.request) return;
      tab.error = String(e);
    }
    tab.loading = false;
    if (tab === active) renderPanel();
  }

  function renderRows() {
    const entries = active?.kind === 'ssh' ? active.entries : [];
    space.style.height = `${entries.length * ROW}px`;
    const first = Math.max(0, Math.floor(listBox.scrollTop / ROW) - 5);
    const last = Math.min(entries.length, Math.ceil((listBox.scrollTop + listBox.clientHeight) / ROW) + 5);
    const rows = [];
    for (let i = first; i < last; i++) {
      const e = entries[i];
      const shape = e.kind === 'dir' ? 'folder' : e.kind === 'link' ? 'file-symlink' : 'file';
      const row = el('div', { class: `file${i === active.selected ? ' selected cursor' : ''}`, role: 'option', 'data-index': i, title: clean(e.name), 'aria-selected': i === active.selected },
        el('span', { class: 'name' }, el('span', { class: 'ficon' }, icon(shape, 14)), el('span', { class: 'label', text: clean(e.name) })),
        el('span', { class: 'size', text: e.kind === 'file' ? bytes(e.size) : '' }),
        el('span', { class: 'date', text: date(e.mtime) }));
      row.style.top = `${i * ROW}px`;
      rows.push(row);
    }
    space.replaceChildren(...rows);
  }

  function renderPanel() {
    const tab = active;
    $('#server-name').textContent = clean(tab.server);
    $('#fs-path').value = tab.path || '';
    const text = tab.error || (tab.loading ? 'Loading…' : tab.path && !tab.entries.length ? 'This folder is empty.' : '');
    const message = $('#fs-message');
    message.textContent = clean(text);
    message.hidden = !text;
    message.classList.toggle('error', !!tab.error);
    message.classList.toggle('over', !!tab.entries.length);
    $('#fs-count').textContent = tab.path ? `${tab.entries.length} item${tab.entries.length === 1 ? '' : 's'}${tab.truncated ? ' (more are not shown)' : ''}` : '';
    listBox.scrollTop = tab.scroll;
    renderRows();
    renderButtons();
    $('#transfer-box').replaceChildren(...[...tab.jobs.values()].map((j) => j.row));
  }

  function renderButtons() {
    const e = active?.entries[active.selected];
    $('#fs-download').disabled = !e || e.kind === 'dir' || e.kind === 'other' || e.unreadable;
    $('#fs-upload').disabled = !active?.path;
  }

  function choose(index) {
    active.selected = Math.max(0, Math.min(index, active.entries.length - 1));
    const top = active.selected * ROW;
    if (top < listBox.scrollTop) listBox.scrollTop = top;
    else if (top + ROW > listBox.scrollTop + listBox.clientHeight) listBox.scrollTop = top + ROW - listBox.clientHeight;
    renderRows();
    renderButtons();
  }

  const download = () => {
    const tab = active;
    const e = tab.entries[tab.selected];
    if (e) invoke('download', { tab: tab.id, dir: tab.path, name: e.name }).catch((err) => tell(String(err)));
  };
  function enter() {
    const e = active.entries[active.selected];
    if (!e || e.unreadable) return;
    if (e.kind === 'dir' || e.kind === 'link') list(active, join(active.path, e.name));
    else if (e.kind === 'file') download();
  }

  listBox.addEventListener('scroll', () => { if (active) active.scroll = listBox.scrollTop; renderRows(); });
  new ResizeObserver(renderRows).observe(listBox);
  /* Rows are rebuilt on each click, so the second click is counted here. */
  listBox.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.file');
    if (!row) return;
    e.preventDefault();
    listBox.focus();
    choose(Number(row.dataset.index));
    if (e.detail === 2) enter();
  });
  listBox.addEventListener('keydown', (e) => {
    const page = Math.max(1, Math.floor(listBox.clientHeight / ROW) - 1);
    const to = { ArrowUp: active.selected - 1, ArrowDown: active.selected + 1, PageUp: active.selected - page, PageDown: active.selected + page, Home: 0, End: active.entries.length - 1 }[e.key];
    if (to !== undefined) choose(to);
    else if (e.key === 'Enter') enter();
    else if (e.key === 'Backspace' && active.path) list(active, parent(active.path));
    else return;
    e.preventDefault();
  });
  $('#fs-home').addEventListener('click', () => list(active, null));
  $('#fs-up').addEventListener('click', () => { if (active.path) list(active, parent(active.path)); });
  $('#fs-refresh').addEventListener('click', () => list(active, active.path));
  $('#fs-download').addEventListener('click', download);
  $('#fs-upload').addEventListener('click', () => invoke('upload', { tab: active.id, dir: active.path }).catch((e) => tell(String(e))));
  $('#fs-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') list(active, e.target.value); });

  /* ---------- transfers ---------- */
  function transfer(tab, event) {
    let job = tab.jobs.get(event.id);
    if (!job) {
      const state = el('span', { class: 'state' });
      const bar = el('progress', { max: '1', value: '0' });
      const stop = el('button', { type: 'button', text: 'Cancel', onclick: () => invoke('transfer_cancel', { transfer: event.id }) });
      const row = el('div', { class: 'job' }, el('span', { class: 'label', text: `${event.up ? '↑' : '↓'} ${clean(event.name)}` }), state, stop, bar);
      job = { row, state, bar, stop };
      tab.jobs.set(event.id, job);
      if (tab === active) $('#transfer-box').append(row);
    }
    job.row.className = `job ${event.state}`;
    const p = event.progress;
    if (event.state === 'active' && p) {
      job.bar.value = p.size ? p.done / p.size : 1;
      job.state.textContent = `${bytes(p.done)} of ${bytes(p.size)}, ${bytes(Math.round(p.speed))}/s`;
    } else {
      job.state.textContent = event.state === 'done' ? 'Done' : event.state === 'cancelled' ? 'Cancelled' : clean(event.error);
      job.stop.hidden = true;
      if (event.state === 'done') {
        job.bar.value = 1;
        if (event.up && tab.path) list(tab, tab.path);
      }
    }
  }

  /* ---------- report ---------- */
  let measuring = false;
  $('#btn-report').addEventListener('click', async () => {
    if (measuring) return;
    measuring = true;
    const label = $('#btn-report .tool-label');
    label.textContent = 'Measuring (5 s)…';
    const text = await invoke('report').catch((e) => String(e));
    measuring = false;
    label.textContent = 'Report';
    const pre = el('pre', { id: 'report-text', text });
    const copy = el('button', { type: 'button', text: 'Copy', onclick: async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        getSelection().selectAllChildren(pre);
        document.execCommand('copy');
      }
      copy.textContent = 'Copied';
    } });
    const shown = dialog('Report', [pre, copy], [['Close', null, true]]);
    $('dialog[open]').classList.add('wide');
    await shown;
  });

  /* ---------- start ---------- */
  (async () => {
    const info = await invoke('init');
    const f = form.elements;
    for (const [k, v] of Object.entries(info.last)) if (v) f[k].value = v;
    if (info.last.keyPath) { f.auth.value = 'key'; f.auth.dispatchEvent(new Event('change')); }
    for (const shell of info.shells) {
      const button = el('button', { class: 'tool labelled', 'data-shell': shell.id, onclick: () => open(shell.name, 'local', 'local_open', { shell: shell.id }) },
        icon('square-terminal', 14), el('span', { class: 'tool-label', text: shell.name }));
      $('#actions').append(button);
    }
    (f.host.value ? f.secret : f.host).focus();
    requestAnimationFrame(() => requestAnimationFrame(() => invoke('usable')));
  })();
})();
