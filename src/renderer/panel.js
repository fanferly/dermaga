// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * What the two file panels share around their lists: the head, the one-row toolbar and
 * the one-row path.
 */
const Panel = (() => {
  /* Names from a server or a disk must not move other text about: no controls, no bidi overrides. */
  const UNSAFE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
  const clean = (text) => String(text ?? '').replace(UNSAFE, '\ufffd');

  function head(box, { state, name, sub, group, system }) {
    let picture = $('.sys', box);
    if (picture?.firstElementChild.dataset.system !== system?.kind || picture?.title !== system?.label) {
      picture?.remove();
      picture = system ? Systems.badge(system) : null;
      if (picture) $('.head-name', box).before(picture);
    }
    const dot = $('.status-dot', box);
    dot.hidden = !state;
    dot.dataset.state = state ? state[0] : '';
    dot.title = state ? state[1] : '';
    dot.setAttribute('aria-label', dot.title);
    $('.head-name', box).textContent = clean(name);
    $('.head-name', box).title = clean(name);
    $('.head-sub', box).textContent = clean(sub);
    $('.head-sub', box).title = clean(sub);
    const tag = $('.head-group', box);
    tag.hidden = !group;
    tag.textContent = group ? clean(group.name) : '';
    tag.title = group ? `Group: ${clean(group.name)}` : '';
    tag.dataset.color = group?.color || '';
  }

  /*
   * The toolbar never wraps. When it is too narrow the words of Upload and Download go
   * first, then the buttons with data-drop, lowest first, into the "…" menu.
   */
  function fit(bar) {
    bar.classList.remove('tight');
    for (const n of bar.querySelectorAll('.over')) n.classList.remove('over');
    if (!bar.clientWidth) return;
    const style = getComputedStyle(bar);
    const room = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) + 0.5;
    const gap = parseFloat(style.columnGap) || 0;
    const need = () => {
      const shown = [...bar.children].filter((n) => n.getClientRects().length);
      return shown.reduce((sum, n) => sum + n.offsetWidth, 0) + gap * Math.max(0, shown.length - 1);
    };
    if (need() <= room) return;
    bar.classList.add('tight');
    for (const n of [...bar.querySelectorAll('[data-drop]')].sort((a, b) => a.dataset.drop - b.dataset.drop)) {
      if (need() <= room) break;
      if (n.getClientRects().length) n.classList.add('over');
    }
  }
  const fitAll = () => { for (const bar of document.querySelectorAll('.panel-tools')) fit(bar); };

  /* Menu entries for the buttons that did not fit. */
  const overflow = (bar) => [...bar.querySelectorAll('.over:not([data-menu=no])')].map((b) => ({
    label: b.getAttribute('aria-label'),
    disabled: b.disabled,
    checked: b.hasAttribute('aria-pressed') ? b.getAttribute('aria-pressed') === 'true' : undefined,
    run: () => b.click(),
  }));

  /* ---------- the path: parts that can be clicked, or a box to type in ---------- */
  function fitCrumbs(box) {
    const { parts = [], go, sep } = box.path || {};
    const button = (part) => el('button', { type: 'button', text: clean(part.label), title: clean(part.path), onclick: () => go(part.path) });
    const draw = (folded) => {
      const nodes = [];
      parts.forEach((part, i) => {
        if (folded && i > 0 && i < parts.length - 2) {
          if (i > 1) return;
          const hidden = parts.slice(1, -2);
          const more = el('button', { type: 'button', class: 'crumb-more', text: '…', title: 'Folders in between', 'aria-label': 'Folders in between', 'aria-haspopup': 'menu' });
          more.addEventListener('click', () => {
            const at = more.getBoundingClientRect();
            popupMenu(at.left, at.bottom + 4, hidden.map((p) => ({ label: clean(p.label), run: () => go(p.path) })), { from: more });
            $('#menu button')?.focus();
          });
          nodes.push(more);
        } else nodes.push(button(part));
        /* The root already ends in a separator where it is written as one. */
        if (i < parts.length - 1 && !(i === 0 && part.label === '/')) nodes.push(el('span', { class: 'sep', 'aria-hidden': 'true', text: sep }));
      });
      box.replaceChildren(...nodes);
    };
    /* Measured at full width; only then may the names be cut short. */
    box.classList.remove('squeeze');
    draw(false);
    if (box.scrollWidth <= box.clientWidth) return;
    if (parts.length > 3) draw(true);
    box.classList.add('squeeze');
  }

  /* parts: [{label, path}], the root first. */
  function crumbs(box, parts, go, sep = '/') {
    box.path = { parts, go, sep };
    fitCrumbs(box);
  }

  /* The box stays in the page, hidden, and always holds the path that is shown. */
  function pathRow({ row, list }) {
    const input = $('input', row);
    const nav = $('.crumbs', row);
    const button = $('.edit-path', row);
    const close = () => {
      if (input.hidden) return;
      input.hidden = true;
      nav.hidden = false;
      fitCrumbs(nav);
    };
    const edit = () => {
      if (input.disabled) return;
      nav.hidden = true;
      input.hidden = false;
      input.focus();
      input.select();
    };
    button.addEventListener('click', edit);
    nav.addEventListener('click', (e) => { if (e.target === nav || e.target.classList.contains('sep')) edit(); });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      e.preventDefault();
      close();
      list.focus();
    });
    /* A window that loses the focus blurs the box too; the typing goes on when it returns. */
    input.addEventListener('blur', () => { if (document.activeElement !== input) close(); });
    new ResizeObserver(() => fitCrumbs(nav)).observe(nav);
    return { edit, close, setEnabled: (on) => { button.disabled = !on; if (!on) close(); } };
  }

  /* The picture that follows the pointer: the name, or how many things are being dragged. */
  function dragImage(transfer, items) {
    const image = el('div', { class: 'drag-image', text: items.length === 1 ? clean(items[0].name) : `${items.length} items` });
    document.body.append(image);
    transfer.setDragImage(image, -12, -8);
    /* The picture is taken before the next task. */
    setTimeout(() => image.remove());
  }

  /* Beside the pointer over a place that takes the drop: whether it copies or moves, and where. */
  function dragHint(verb, folder, event) {
    let hint = $('#file-drag-label');
    if (!verb) return hint?.remove();
    if (!hint) {
      hint = el('div', { id: 'file-drag-label', 'aria-hidden': 'true' });
      document.body.append(hint);
    }
    const name = clean(folder.replace(/(.)[\\/]+$/, '$1').split(/[\\/]/).pop() || folder);
    const text = `${verb} to ${name}`;
    if (hint.textContent !== text) hint.textContent = text;
    const box = hint.getBoundingClientRect();
    hint.style.left = `${Math.max(4, Math.min(event.clientX + 16, innerWidth - box.width - 4))}px`;
    hint.style.top = `${Math.max(4, Math.min(event.clientY + 18, innerHeight - box.height - 4))}px`;
    return undefined;
  }

  /* A long path keeps its end, where the folders differ. */
  const shortPath = (p) => {
    const text = clean(p);
    return text.length > 36 ? `…${[...text].slice(-34).join('')}` : text;
  };

  /*
   * The menu entries for bookmarks. owner: the tab id of a server, or null for this PC.
   * here: the folder that is shown, or null. go(path) opens one.
   */
  async function bookmarkItems(owner, here, go) {
    const { bookmarks, recent } = await api.bookmarks(owner).catch((e) => { toast(e.message); return { bookmarks: [], recent: [] }; });
    const entry = (path) => ({ label: shortPath(path), title: clean(path), run: () => go(path) });
    return [
      ...(bookmarks.length ? [{ heading: 'Bookmarks' }, ...bookmarks.map(entry)] : []),
      ...(recent.length ? [{ heading: 'Recent' }, ...recent.map(entry)] : []),
      ...(bookmarks.length || recent.length ? [null] : []),
      { label: 'Add this folder', disabled: !here || bookmarks.includes(here), run: () => guard(api.addBookmark(owner, here)) },
      ...(bookmarks.length ? [{ label: 'Remove bookmarks…', run: () => removeDialog(owner, bookmarks) }] : []),
    ];
  }

  function removeDialog(owner, bookmarks) {
    const list = el('ul', { class: 'bookmark-list' }, bookmarks.map((path) => {
      const remove = el('button', { type: 'button', text: 'Remove', 'aria-label': `Remove ${clean(path)}` });
      const row = el('li', {}, el('span', { text: clean(path) }), remove);
      remove.addEventListener('click', async () => {
        await guard(api.removeBookmark(owner, path));
        const next = row.nextElementSibling || row.previousElementSibling;
        row.remove();
        (next ? $('button', next) : $('dialog[open] button[type=submit]'))?.focus();
      });
      return row;
    }));
    modal({ title: 'Remove bookmarks', wide: true, body: [list], focus: 'primary', cancelValue: true, buttons: [{ label: 'Close', value: true, primary: true }] });
  }

  return { bookmarkItems, shortPath, dragImage, dragHint, clean, head, fit, fitAll, overflow, crumbs, pathRow };
})();
