// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * The columns of a file list: which are shown, how wide, and the headings. Name is always
 * there and takes what is left; when that would be too little, columns at the right wait
 * until there is room again. Each panel keeps its own choice in the settings.
 */
const Columns = (() => {
  const NAME_MIN = 120;
  const GAP = 6;
  const PADDING = 22;

  function permissions(e) {
    const type = e.type === 'dir' ? 'd' : e.type === 'link' ? 'l' : '-';
    let out = '';
    for (let shift = 6; shift >= 0; shift -= 3) {
      const bits = (e.mode >> shift) & 7;
      const special = e.mode & (shift === 6 ? 0o4000 : shift === 3 ? 0o2000 : 0o1000);
      const x = special ? (shift === 0 ? (bits & 1 ? 't' : 'T') : (bits & 1 ? 's' : 'S')) : (bits & 1 ? 'x' : '-');
      out += (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + x;
    }
    return type + out;
  }

  function typeOf(e) {
    if (e.type === 'link') return e.broken ? 'Broken link' : 'Link';
    if (e.type === 'dir') return 'Folder';
    const dot = e.name.lastIndexOf('.');
    const ext = dot > 0 ? e.name.slice(dot + 1) : '';
    return /^[\p{L}\p{N}_+-]{1,8}$/u.test(ext) ? `${ext.toUpperCase()} file` : 'File';
  }

  const DEFS = {
    size: { label: 'Size', width: 52, cls: 'size', text: (e) => (isDirEntry(e) ? '' : formatSize(e.size)), value: (e) => e.size },
    type: { label: 'Type', width: 76, cls: 'type', text: typeOf, value: typeOf },
    mtime: { label: 'Modified', width: 80, cls: 'date', text: (e) => formatDate(e.mtime), value: (e) => e.mtime },
    mode: { label: 'Permissions', width: 72, cls: 'mode', text: permissions, value: (e) => e.mode },
    owner: { label: 'Owner', width: 68, cls: 'owner', text: (e) => e.owner ?? String(e.uid ?? ''), value: (e) => e.owner ?? String(e.uid ?? '') },
    group: { label: 'Group', width: 68, cls: 'group', text: (e) => e.group ?? String(e.gid ?? ''), value: (e) => e.group ?? String(e.gid ?? '') },
    link: { label: 'Link target', width: 140, cls: 'link', text: (e) => Panel.clean(e.link || ''), value: (e) => e.link || '' },
  };
  const SIDES = {
    remote: { all: ['size', 'type', 'mtime', 'mode', 'owner', 'group', 'link'], shown: ['size', 'mtime', 'mode'], widths: {} },
    local: { all: ['size', 'type', 'mtime'], shown: ['size', 'mtime'], widths: { size: 56 } },
  };

  function create({ side, panel, header, list, shown = () => {} }) {
    const base = SIDES[side];
    let hooks = null;
    let visible = [];
    let drawn = '';
    let dragged = null;

    const chosen = () => App.settings?.columns?.[side] || {};
    const ids = () => chosen().shown || base.shown;
    const widthOf = (id) => dragged?.id === id ? dragged.width : chosen().widths?.[id] ?? base.widths[id] ?? DEFS[id].width;
    const save = (patch) => {
      const mine = { shown: ids(), widths: chosen().widths || {}, ...patch };
      return guard(App.save({ columns: { ...App.settings.columns, [side]: mine } }));
    };

    /* Which columns fit now. Returns true when the headings had to be drawn again. */
    function layout() {
      const room = list.clientWidth;
      const fitting = [];
      let used = NAME_MIN + PADDING;
      for (const id of ids()) {
        used += widthOf(id) + GAP;
        /* A list that is not on screen has no width yet. */
        if (room && used > room) break;
        fitting.push(id);
      }
      visible = fitting.map((id) => ({ id, ...DEFS[id] }));
      panel.style.setProperty('--cols', ['minmax(0, 1fr)', ...fitting.map((id) => `${widthOf(id)}px`)].join(' '));
      const key = fitting.join();
      if (key === drawn && header.firstChild) return false;
      drawn = key;
      draw(fitting);
      shown();
      return true;
    }

    function draw(fitting) {
      const focused = header.contains(document.activeElement) ? document.activeElement.closest('.col')?.dataset.col : null;
      const cell = (id, label) => el('div', { class: 'col', role: 'columnheader', 'data-col': id, 'aria-sort': 'none' },
        id === 'name' ? null : resizer(id, label),
        el('button', { type: 'button', 'data-sort': id, text: label, title: label }));
      const more = el('button', { type: 'button', class: 'icon cols-button', 'aria-label': 'Columns', title: 'Columns (or right-click a heading)', 'aria-haspopup': 'menu' }, icon('ellipsis', 14));
      more.addEventListener('click', () => {
        const at = more.getBoundingClientRect();
        menu(at.right - 200, at.bottom + 2, null, more);
      });
      header.replaceChildren(cell('name', 'Name'), ...fitting.map((id) => cell(id, DEFS[id].label)), more);
      if (focused) $(`.col[data-col="${focused}"] button`, header)?.focus();
    }

    /* The line at the left of a heading; dragging it left makes the column wider. */
    function resizer(id, label) {
      const bar = el('span', { class: 'col-resize', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': `Width of ${label}`,
        'aria-valuenow': String(widthOf(id)), 'aria-valuemin': '40', 'aria-valuemax': '600' });
      const set = (width) => {
        dragged = { id, width: Math.round(Math.min(600, Math.max(40, width))) };
        bar.setAttribute('aria-valuenow', String(dragged.width));
        if (!layout()) hooks.redraw();
      };
      const done = async () => {
        if (!dragged) return;
        const { width } = dragged;
        await save({ widths: { ...chosen().widths, [id]: width } });
        dragged = null;
      };
      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const from = e.clientX;
        const width = widthOf(id);
        /* Followed on the window: the bar is drawn again if a column has to wait. */
        const move = (ev) => set(width + from - ev.clientX);
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          document.body.classList.remove('resizing-col');
          done();
        };
        document.body.classList.add('resizing-col');
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      });
      bar.addEventListener('keydown', (e) => {
        const step = { ArrowLeft: 10, ArrowRight: -10 }[e.key];
        if (!step) return;
        e.preventDefault();
        e.stopPropagation();
        set(widthOf(id) + step);
        done().then(() => $(`.col[data-col="${id}"] .col-resize`, header)?.focus());
      });
      return bar;
    }

    /* The mark at the column the list is sorted by. */
    function sorted(state) {
      for (const node of header.querySelectorAll('.col')) {
        const on = !!state && node.dataset.col === state.sort;
        node.setAttribute('aria-sort', on ? (state.direction > 0 ? 'ascending' : 'descending') : 'none');
        $('button[data-sort]', node).dataset.direction = on ? (state.direction > 0 ? '▲' : '▼') : '';
      }
    }

    const redraw = () => { layout(); hooks.redraw(); };

    async function show(id, on) {
      const next = base.all.filter((x) => (x === id ? on : ids().includes(x)));
      await save({ shown: next });
      redraw();
    }

    /* Each shown column as wide as the longest thing in it. */
    async function fit() {
      const view = hooks.view();
      const widths = { ...chosen().widths };
      /* Laid out rather than computed: figures of equal width are wider than a canvas says. */
      const measure = (cls, texts) => {
        const spans = texts.map((text) => el('span', { class: cls, text }));
        const probe = el('div', { class: 'file fit-probe' }, spans);
        list.append(probe);
        const widest = Math.max(0, ...spans.map((n) => n.getBoundingClientRect().width));
        probe.remove();
        return widest;
      };
      for (const { id, cls, text, label } of visible) {
        /* Only the longest few are measured; a folder can hold 20,000. */
        const longest = view.map(text).sort((a, b) => b.length - a.length).slice(0, 40);
        widths[id] = Math.min(400, Math.max(40, Math.ceil(Math.max(measure(cls, longest), measure('fit-head', [label]) + 12)) + 1));
      }
      await save({ widths });
      redraw();
    }

    async function reset() {
      await guard(App.save({ columns: { ...App.settings.columns, [side]: { shown: base.shown, widths: {} } } }));
      redraw();
    }

    function menu(x, y, column, from) {
      popupMenu(x, y, [
        ...(column ? [
          { label: 'Sort ascending', run: () => hooks.sort(column, 1) },
          { label: 'Sort descending', run: () => hooks.sort(column, -1) },
          { label: column === 'name' ? 'Hide column' : `Hide ${DEFS[column].label}`, disabled: column === 'name', run: () => show(column, false) },
          null,
        ] : []),
        { heading: 'Columns' },
        ...base.all.map((id) => ({ label: DEFS[id].label, checked: ids().includes(id), run: () => show(id, !ids().includes(id)) })),
        null,
        { label: 'Fit widths', key: 'Ctrl+Num +', run: fit },
        { label: 'Reset columns', run: reset },
      ], from ? { from } : undefined);
      $('#menu button:not(:disabled)')?.focus();
    }

    header.addEventListener('click', (e) => {
      const button = e.target.closest('button[data-sort]');
      if (button) hooks.sort(button.dataset.sort);
    });
    header.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      menu(e.clientX, e.clientY, e.target.closest('.col')?.dataset.col || null);
    });

    return {
      connect: (given) => { hooks = given; },
      layout,
      sorted,
      fit,
      visible: () => visible,
      /* Is the column on screen now? */
      showing: (id) => visible.some((c) => c.id === id),
      value: (id) => DEFS[id]?.value,
    };
  }

  return { create, permissions, typeOf };
})();
