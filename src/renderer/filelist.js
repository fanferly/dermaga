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
 * A long name is cut in the middle, so that its end and extension stay readable: the start
 * shrinks behind an "…", the last 8 characters and the extension do not. Both parts together
 * are the name. Letters with their marks and emoji are never split. Names written from
 * right to left are left whole, as two parts would stand in the wrong order.
 */
const TAIL = 8;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
const segmenter = new Intl.Segmenter();
function splitName(name) {
  if (name.length <= 2 * TAIL || RTL.test(name)) return null;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
  const letters = Array.from(segmenter.segment(name.slice(0, name.length - ext.length)), (g) => g.segment);
  if (letters.length <= TAIL) return null;
  return [letters.slice(0, -TAIL).join(''), letters.slice(-TAIL).join('') + ext];
}
function nameLabel(name, mark) {
  const parts = splitName(name);
  if (!parts) return el('span', { class: 'label', text: name + mark });
  return el('span', { class: 'label mid' }, el('span', { class: 'head', text: parts[0] }), el('span', { class: 'tail', text: parts[1] + mark }));
}

/*
 * options: root, list, space, message, count (elements); columns (see columns.js); state();
 * hidden(entry); showHidden(); status() -> {text, error} or null;
 * open(entry); menu(x, y, items); key(event) -> true when handled; showAll();
 * dragData(items) -> data for a drag, or null; changed() after the selection or the list changes.
 */
function createFileList(o) {
  const ROW = 26;
  const ARRIVED_MS = 1500;
  /* Pointer movement before a press becomes a selection rectangle, and the scrolling edge. */
  const THRESHOLD = 4;
  const EDGE = 24;
  let deferred = -1;
  let pressed = null;
  let band = null;

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => collator.compare(a.name, b.name);

  function arrange(s) {
    const value = o.columns.value(s.sort);
    const compare = !value ? byName : (a, b) => {
      const x = value(a);
      const y = value(b);
      return (typeof x === 'string' ? collator.compare(x, y) : (x || 0) - (y || 0)) || byName(a, b);
    };
    s.view = s.entries
      .filter((e) => o.showHidden() || !o.hidden(e))
      .sort((a, b) => (isDirEntry(b) - isDirEntry(a)) || s.direction * compare(a, b));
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
    const cells = o.columns.visible();
    for (let i = first; i < last; i++) {
      const e = s.view[i];
      const shape = e.broken ? 'triangle-alert' : `${isDirEntry(e) ? 'folder' : 'file'}${e.type === 'link' ? '-symlink' : ''}`;
      const kind = e.type === 'link' ? (e.broken ? ' (broken link)' : ' (link)') : '';
      const row = el('div', {
        class: `file${s.selected.has(e.name) ? ' selected' : ''}${i === s.cursor ? ' cursor' : ''}${s.arrived?.has(e.name) ? ' arrived' : ''}`,
        role: 'option',
        'aria-selected': String(s.selected.has(e.name)),
        'data-index': String(i),
        draggable: 'true',
        title: Panel.clean(e.name) + kind,
      },
      el('span', { class: 'name' }, el('span', { class: 'ficon' }, icon(shape, 14)), nameLabel(Panel.clean(e.name), e.type === 'link' ? ' ↪' : '')),
      cells.map((c) => el('span', { class: c.cls, text: c.text(e) })));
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
    o.columns.layout();
    o.columns.sorted(s);
    renderRows();
    renderMessage();
  }

  /* Lights the rows of what has arrived for a moment; the rows themselves stay in the page. */
  function flash(s, names) {
    const light = () => {
      if (o.state() !== s) return;
      for (const row of o.space.children) row.classList.toggle('arrived', !!s.arrived?.has(s.view[Number(row.dataset.index)]?.name));
    };
    clearTimeout(s.arrivedTimer);
    s.arrived = new Set(names);
    light();
    s.arrivedTimer = setTimeout(() => { s.arrived = null; light(); }, ARRIVED_MS);
  }

  /* The names, directly in this folder, that lead to these paths. */
  function under(folder, paths) {
    const base = /[/\\]$/.test(folder) ? folder.slice(0, -1) : folder;
    return paths.filter((p) => p.startsWith(base) && /[/\\]/.test(p[base.length] || '')).map((p) => p.slice(base.length + 1).split(/[/\\]/)[0]);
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

  function selectAll() {
    const s = o.state();
    if (!s?.loaded) return;
    for (const entry of s.view) s.selected.add(entry.name);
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
  new ResizeObserver(() => {
    if (o.columns.layout()) o.columns.sorted(o.state());
    renderRows();
  }).observe(o.list);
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
    Panel.dragImage(e.dataTransfer, selection());
    return undefined;
  });
  /* Also when Esc gave the drag up. */
  o.list.addEventListener('dragend', () => { Drag.data = null; Panel.dragHint(null); });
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
      selectAll();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'NumpadAdd') {
      e.preventDefault();
      o.columns.fit();
      return;
    }
    if (o.key(e)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && e.target === o.list && s.view[s.cursor]) { e.preventDefault(); o.open(s.view[s.cursor]); }
  });
  function sort(key, direction) {
    const s = o.state();
    if (!s) return;
    s.direction = direction || (s.sort === key ? -s.direction : 1);
    s.sort = key;
    arrange(s);
    render();
  }
  o.columns.connect({ sort, redraw: render, view: () => o.state()?.view || [] });

  return { arrange, render, renderRows, renderMessage, flash, under, selection, select, selectAll, sort, rowIndex };
}
