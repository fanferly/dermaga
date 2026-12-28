// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The file list used by both panels: virtual rows, selection, sorting, keyboard and dragging.
 * The panel that owns it keeps one state object per tab and hands it over through state().
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const formatDate = (t) => {
  if (!t) return '';
  const d = new Date(t * 1000);
  const two = (n) => String(n).padStart(2, '0');
  const day = `${two(d.getDate())} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date().getFullYear() ? `${day} ${two(d.getHours())}:${two(d.getMinutes())}` : `${day} ${d.getFullYear()}`;
};

/* What is being dragged between the panels. The system only carries the marker type. */
const Drag = { type: 'application/x-dermaga', data: null };

const newListState = (extra) => ({ path: null, entries: [], view: [], selected: new Set(), anchor: 0, cursor: 0, sort: 'name', direction: 1, loading: false, loaded: false, error: '', request: 0, scroll: 0, ...extra });
const isDirEntry = (e) => e.type === 'dir' || !!e.targetDir;

/*
 * options: root, list, space, columns, message, count (elements); state(); hidden(entry);
 * showHidden(); status() -> {text, error} or null; cells: [{cls, text(entry)}];
 * open(entry); menu(x, y, items); key(event) -> true when handled; showAll();
 * dragData(items) -> data for a drag, or null; changed() after the selection or the list changes.
 */
function createFileList(o) {
  const ROW = 26;
  /* Pointer movement before a press becomes a selection rectangle, and the scrolling edge. */
  const THRESHOLD = 4;
  const EDGE = 24;
  let deferred = -1;
  let pressed = null;
  let band = null;

  function arrange(s) {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const key = s.sort;
    s.view = s.entries
      .filter((e) => o.showHidden() || !o.hidden(e))
      .sort((a, b) => (isDirEntry(b) - isDirEntry(a)) ||
        s.direction * (key === 'name' ? collator.compare(a.name, b.name) : (a[key] - b[key]) || collator.compare(a.name, b.name)));
    const names = new Set(s.view.map((e) => e.name));
    for (const n of s.selected) if (!names.has(n)) s.selected.delete(n);
    s.cursor = Math.min(s.cursor, Math.max(0, s.view.length - 1));
  }

  /* Only the rows in view exist in the page, so large folders stay fast. */
  function renderRows() {
    const s = o.state();
    if (!s?.loaded) { o.space.style.height = '0'; o.space.replaceChildren(); return; }
    o.space.style.height = `${s.view.length * ROW}px`;
    const first = Math.max(0, Math.floor(o.list.scrollTop / ROW) - 5);
    const last = Math.min(s.view.length, Math.ceil((o.list.scrollTop + o.list.clientHeight) / ROW) + 5);
    const rows = [];
    for (let i = first; i < last; i++) {
      const e = s.view[i];
      const shape = e.broken ? 'triangle-alert' : `${isDirEntry(e) ? 'folder' : 'file'}${e.type === 'link' ? '-symlink' : ''}`;
      const kind = e.type === 'link' ? (e.broken ? ' (broken link)' : ' (link)') : '';
      const row = el('div', {
        class: `file${s.selected.has(e.name) ? ' selected' : ''}${i === s.cursor ? ' cursor' : ''}`,
        role: 'option',
        'aria-selected': String(s.selected.has(e.name)),
        'data-index': String(i),
        draggable: 'true',
        title: e.name + kind,
      },
      el('span', { class: 'name' }, el('span', { class: 'ficon' }, icon(shape, 14)), el('span', { class: 'label', text: e.name + (e.type === 'link' ? ' ↪' : '') })),
      o.cells.map((c) => el('span', { class: c.cls, text: c.text(e) })));
      row.style.top = `${i * ROW}px`;
      rows.push(row);
    }
    o.space.replaceChildren(...rows);
  }

  /* Changes only the look of the rows, so a row being dragged stays in the page. */
  function mark() {
    const s = o.state();
    for (const row of o.space.children) {
      const i = Number(row.dataset.index);
      const on = s.selected.has(s.view[i]?.name);
      row.classList.toggle('selected', on);
      row.classList.toggle('cursor', i === s.cursor);
      row.setAttribute('aria-selected', String(on));
    }
    renderMessage();
  }

  function renderMessage() {
    const s = o.state();
    let { text = '', error = false } = o.status() || {};
    let action = null;
    const hidden = s?.loaded ? s.entries.length - s.view.length : 0;
    if (!text && s?.loaded && !s.view.length) {
      text = hidden ? `No visible items. ${hidden} hidden.` : 'This folder is empty.';
      if (hidden) action = el('button', { text: 'Show hidden', onclick: o.showAll });
    }
    o.message.replaceChildren(...(text ? [el('span', { text }), action].filter(Boolean) : []));
    o.message.hidden = !text;
    o.message.classList.toggle('error', error);
    /* With rows on screen the message stays out of their way, at the bottom. */
    o.message.classList.toggle('over', !!(s?.loaded && s.view.length));
    const n = s?.selected.size || 0;
    o.count.textContent = s?.loaded
      ? `${s.view.length} item${s.view.length === 1 ? '' : 's'}${hidden ? ` (${hidden} hidden)` : ''}${n ? `, ${n} selected` : ''}`
      : '';
    o.changed?.();
  }

  function render() {
    const s = o.state();
    for (const b of o.columns.children) {
      const on = s && b.dataset.sort === s.sort;
      b.dataset.direction = on ? (s.direction > 0 ? '▲' : '▼') : '';
    }
    renderRows();
    renderMessage();
  }

  const selection = () => {
    const s = o.state();
    return s?.loaded ? s.view.filter((e) => s.selected.has(e.name)) : [];
  };

  function select(index, event) {
    const s = o.state();
    if (index < 0 || index >= s.view.length) return;
    if (event?.shiftKey) {
      const [a, b] = [Math.min(s.anchor, index), Math.max(s.anchor, index)];
      if (!event.ctrlKey) s.selected.clear();
      for (let i = a; i <= b; i++) s.selected.add(s.view[i].name);
    } else if (event?.ctrlKey || event?.metaKey) {
      const name = s.view[index].name;
      if (!s.selected.delete(name)) s.selected.add(name);
      s.anchor = index;
    } else {
      s.selected.clear();
      s.selected.add(s.view[index].name);
      s.anchor = index;
    }
    s.cursor = index;
    mark();
  }

  const rowIndex = (e) => { const r = e.target.closest?.('.file'); return r && o.space.contains(r) ? Number(r.dataset.index) : -1; };

  /*
   * Rubber band. It is worked out from row numbers, not from the rows in the page, so it
   * also covers rows that virtual scrolling has removed. Positions are in list content.
   */
  function startBand(e, s, keep, original) {
    const box = o.list.getBoundingClientRect();
    band = {
      s, path: s.path, original, base: keep ? new Set(original) : new Set(), anchor: s.anchor, cursor: s.cursor,
      x: e.clientX - box.left, y: e.clientY - box.top + o.list.scrollTop, atX: e.clientX, atY: e.clientY, shown: null, timer: null,
    };
    window.addEventListener('mousemove', moveBand, true);
    window.addEventListener('mouseup', endBand, true);
    window.addEventListener('keydown', escapeBand, true);
    window.addEventListener('blur', endBand);
  }

  function drawBand() {
    const b = band;
    if (o.state() !== b.s || b.s.path !== b.path) return endBand();
    const box = o.list.getBoundingClientRect();
    const clamp = (v, max) => Math.max(0, Math.min(max, v));
    const height = Math.max(b.s.view.length * ROW, o.list.clientHeight);
    const x = clamp(b.atX - box.left, o.list.clientWidth);
    const y = clamp(clamp(b.atY - box.top, o.list.clientHeight) + o.list.scrollTop, height);
    const top = Math.min(b.y, y);
    const bottom = Math.max(b.y, y);
    Object.assign(b.shown.style, {
      left: `${Math.min(b.x, x)}px`, width: `${Math.abs(x - b.x)}px`, top: `${top}px`, height: `${bottom - top}px`,
    });
    b.s.selected.clear();
    for (const name of b.base) b.s.selected.add(name);
    const first = Math.floor(top / ROW);
    const last = Math.min(b.s.view.length - 1, Math.floor(Math.max(top, bottom - 1) / ROW));
    for (let i = first; i <= last; i++) b.s.selected.add(b.s.view[i].name);
    if (first <= last) {
      b.s.cursor = y >= b.y ? last : first;
      b.s.anchor = y >= b.y ? first : last;
    }
    mark();
    return undefined;
  }

  function moveBand(e) {
    if (!band) return;
    /* The button was released where no event reached the page. */
    if (!(e.buttons & 1)) return endBand();
    band.atX = e.clientX;
    band.atY = e.clientY;
    if (!band.shown) {
      const box = o.list.getBoundingClientRect();
      if (Math.hypot(e.clientX - box.left - band.x, e.clientY - box.top + o.list.scrollTop - band.y) < THRESHOLD) return undefined;
      band.shown = el('div', { class: 'band' });
      o.list.append(band.shown);
      band.timer = setInterval(autoScroll, 30);
    }
    e.preventDefault();
    return drawBand();
  }

  function autoScroll() {
    const box = o.list.getBoundingClientRect();
    const over = band.atY < box.top + EDGE ? band.atY - box.top - EDGE : band.atY > box.bottom - EDGE ? band.atY - box.bottom + EDGE : 0;
    if (!over) return;
    const before = o.list.scrollTop;
    o.list.scrollTop += Math.sign(over) * Math.min(60, Math.abs(Math.round(over)));
    if (o.list.scrollTop !== before) drawBand();
  }

  function endBand() {
    if (!band) return;
    clearInterval(band.timer);
    band.shown?.remove();
    band = null;
    window.removeEventListener('mousemove', moveBand, true);
    window.removeEventListener('mouseup', endBand, true);
    window.removeEventListener('keydown', escapeBand, true);
    window.removeEventListener('blur', endBand);
  }

  /* Esc puts the selection back as it was before the press. */
  function escapeBand(e) {
    if (e.key !== 'Escape' || !band?.shown) return;
    e.preventDefault();
    e.stopPropagation();
    const { s, original, anchor, cursor } = band;
    endBand();
    s.selected.clear();
    for (const name of original) s.selected.add(name);
    Object.assign(s, { anchor, cursor });
    mark();
  }

  o.list.addEventListener('scroll', () => { renderRows(); if (band?.shown) drawBand(); });
  new ResizeObserver(renderRows).observe(o.list);
  o.list.addEventListener('mousedown', (e) => {
    const s = o.state();
    const i = rowIndex(e);
    deferred = -1;
    endBand();
    const before = pressed;
    pressed = null;
    if (e.button !== 0 || !s?.loaded) return;
    /* A press on the scroll bar only scrolls. */
    if (e.target === o.list && e.offsetX >= o.list.clientWidth) return;
    o.list.focus();
    const keep = e.ctrlKey || e.metaKey;
    const original = new Set(s.selected);
    if (i < 0) {
      e.preventDefault();
      if (!keep && !e.shiftKey) { s.selected.clear(); mark(); }
      startBand(e, s, keep, original);
      return;
    }
    pressed = { index: i, path: s.path };
    /* The second press of a double click, on the same row of the same folder. */
    if (e.detail === 2 && !e.ctrlKey && !e.shiftKey && before?.index === i && before.path === s.path) {
      e.preventDefault();
      o.open(s.view[i]);
      return;
    }
    const selected = s.selected.has(s.view[i].name);
    /* Pressing on a selection may start dragging all of it, so wait for the release. */
    if (selected && !keep && !e.shiftKey) { deferred = i; return; }
    select(i, e);
    /* Beside the icon and the name, a drag draws a rectangle instead of moving the file. */
    if (!selected && !e.shiftKey && !e.target.closest('.ficon, .label')) {
      e.preventDefault();
      startBand(e, s, keep, original);
    }
  });
  o.list.addEventListener('mouseup', (e) => {
    const i = rowIndex(e);
    if (e.button === 0 && i >= 0 && i === deferred) select(i);
    deferred = -1;
  });
  o.list.addEventListener('dragstart', (e) => {
    const s = o.state();
    const i = rowIndex(e);
    deferred = -1;
    if (i < 0 || !s?.loaded) return e.preventDefault();
    if (!s.selected.has(s.view[i].name)) select(i);
    Drag.data = o.dragData(selection());
    if (!Drag.data) return e.preventDefault();
    e.dataTransfer.clearData();
    e.dataTransfer.setData(Drag.type, '1');
    e.dataTransfer.effectAllowed = 'copyMove';
    return undefined;
  });
  o.list.addEventListener('dragend', () => { Drag.data = null; });
  o.list.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const s = o.state();
    if (!s?.loaded) return;
    const i = rowIndex(e);
    o.list.focus();
    if (i < 0) { s.selected.clear(); mark(); } else if (!s.selected.has(s.view[i].name)) select(i);
    o.menu(e.clientX, e.clientY, selection());
  });
  o.root.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select')) return;
    const s = o.state();
    if (!s?.loaded) return;
    const move = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10, Home: -1e9, End: 1e9 }[e.key];
    if (move !== undefined) {
      e.preventDefault();
      const i = Math.max(0, Math.min(s.view.length - 1, s.cursor + move));
      select(i, e.shiftKey ? e : null);
      const { list } = o;
      if (i * ROW < list.scrollTop) list.scrollTop = i * ROW;
      else if ((i + 1) * ROW > list.scrollTop + list.clientHeight) list.scrollTop = (i + 1) * ROW - list.clientHeight;
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') {
      e.preventDefault();
      for (const entry of s.view) s.selected.add(entry.name);
      mark();
      return;
    }
    if (o.key(e)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && e.target === o.list && s.view[s.cursor]) { e.preventDefault(); o.open(s.view[s.cursor]); }
  });
  for (const b of o.columns.children) {
    b.addEventListener('click', () => {
      const s = o.state();
      if (!s) return;
      if (s.sort === b.dataset.sort) s.direction *= -1;
      else { s.sort = b.dataset.sort; s.direction = 1; }
      arrange(s);
      render();
    });
  }

  return { arrange, render, renderRows, renderMessage, selection, select, rowIndex };
}

/* A list of parts of a path, each one a button that opens it. */
function renderCrumbs(box, parts, go) {
  const nodes = [];
  parts.forEach((part, i) => {
    nodes.push(el('button', { text: part.label, title: part.label, onclick: () => go(part.path) }));
    if (i > 0 && i < parts.length - 1) nodes.push(el('span', { text: '/' }));
  });
  box.replaceChildren(...nodes);
  box.scrollLeft = box.scrollWidth;
}
