// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Small DOM helpers. All text goes through textContent, never markup. */
const api = window.dermaga;
const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k in node && typeof v !== 'string') node[k] = v;
    else if (k === 'value' && node.tagName === 'OPTION') node.value = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/*
 * Fades out a picture of a dialog or menu that has just been closed. The real one is gone
 * at once, so nothing waits for this: the picture takes no clicks and no focus, and lives
 * in a closed shadow root where nothing finds its words.
 */
const ghost = (() => {
  let sheet = null;
  return (node, duration = 90) => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const box = node.getBoundingClientRect();
    if (!box.width) return;
    if (!sheet) {
      sheet = new CSSStyleSheet();
      const own = [...document.styleSheets].find((s) => s.href?.endsWith('/styles.css'));
      sheet.replaceSync([...own.cssRules].map((r) => r.cssText).join('\n'));
    }
    const copy = node.cloneNode(true);
    const from = node.querySelectorAll('input, select, textarea');
    copy.querySelectorAll('input, select, textarea').forEach((field, i) => {
      if (field.tagName === 'SELECT') field.selectedIndex = from[i].selectedIndex;
      else field.value = from[i].value;
    });
    Object.assign(copy.style, { position: 'fixed', left: `${box.left}px`, top: `${box.top}px`, right: 'auto', bottom: 'auto', width: `${box.width}px`, height: `${box.height}px`, margin: '0', animation: 'none' });
    const host = el('div', { class: 'ghost', 'aria-hidden': 'true' });
    host.inert = true;
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.adoptedStyleSheets = [sheet];
    shadow.append(copy);
    document.body.append(host);
    const gone = () => host.remove();
    host.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(4px)' }], { duration, fill: 'forwards' }).finished.then(gone, gone);
  };
})();

/* Told about every message, so that the activity panel can keep them. */
let onToast = () => {};

/*
 * Messages in the corner, above the bars at the bottom. At most three are on screen and the
 * rest wait behind "N more"; errors come first and stay until closed. The same message again
 * only counts up. Information goes away by itself, but not while it is pointed at.
 */
const toast = (() => {
  const SHOWN = 3;
  const INFO_MS = 6000;
  const OK_MS = 5000;
  let toasts = [];
  let expanded = false;
  const box = $('#toasts');
  const more = el('button', { type: 'button', class: 'toast-more', onclick: () => { expanded = true; render(); } });
  const held = () => box.matches(':hover') || box.contains(document.activeElement);

  function timers() {
    const stop = held();
    for (const t of toasts) {
      if (t.kind === 'error') continue;
      if (stop && t.timer) {
        clearTimeout(t.timer);
        t.timer = null;
        t.left = Math.max(1000, t.left - (Date.now() - t.since));
      } else if (!stop && !t.timer) {
        t.since = Date.now();
        t.timer = setTimeout(remove, t.left, t);
      }
    }
  }

  function render() {
    /* Whatever was taken off the page is forgotten. */
    for (const t of toasts) if (!t.node.isConnected) clearTimeout(t.timer);
    toasts = toasts.filter((t) => t.node.isConnected);
    if (toasts.length <= SHOWN) expanded = false;
    const newest = [...toasts].reverse();
    const first = [...newest.filter((t) => t.kind === 'error'), ...newest.filter((t) => t.kind !== 'error')];
    const shown = new Set(expanded ? first : first.slice(0, SHOWN));
    for (const t of toasts) t.node.hidden = !shown.has(t);
    const waiting = toasts.length - shown.size;
    more.textContent = `${waiting} more`;
    if (!waiting) more.remove();
    else if (box.firstChild !== more) box.prepend(more);
    timers();
  }

  function remove(t) {
    clearTimeout(t.timer);
    t.node.remove();
    render();
  }

  for (const type of ['mouseenter', 'mouseleave', 'focusin']) box.addEventListener(type, timers);
  /* The new focus is known only after the event. */
  box.addEventListener('focusout', () => setTimeout(timers));

  const bars = ['#strip', '#activity', '#updatebar'].map((sel) => $(sel));
  const place = () => {
    const height = bars.reduce((sum, bar) => sum + bar.offsetHeight, 0);
    box.style.bottom = `${height + 16}px`;
    box.style.maxHeight = `calc(100vh - ${height + 24}px)`;
  };
  const watch = new ResizeObserver(place);
  for (const bar of bars) watch.observe(bar);

  /*
   * action: {label, run}, a button such as Undo; such a message is never merged with another.
   * key: a later message with the same key takes the place of this one and counts up,
   * unless the action says that the message counts for itself.
   */
  return (message, kind = 'error', action = null, key = null) => {
    if (!action?.quiet) onToast(message, kind);
    let t = toasts.find((x) => x.node.isConnected && x.kind === kind && (key ? x.key === key : !action && !x.action && x.message === message));
    const symbol = { error: '⚠ ', ok: '✓ ' }[kind] || 'ⓘ ';
    if (t) {
      t.count += action?.uncounted ? 0 : 1;
      clearTimeout(t.timer);
      toasts = toasts.filter((x) => x !== t);
    } else {
      t = { message, kind, action, key, count: 1, text: el('span') };
      t.node = el('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, t.text,
        action ? el('button', { type: 'button', class: 'toast-action', text: action.label, onclick: () => { remove(t); action.run(); } }) : null,
        el('button', { class: 'icon dismiss', title: 'Dismiss', 'aria-label': 'Dismiss', text: '✕', onclick: () => remove(t) }));
    }
    Object.assign(t, { message, timer: null, left: kind === 'ok' ? OK_MS : action ? INFO_MS * 2 : INFO_MS });
    t.text.textContent = `${symbol}${message}${t.count > 1 ? ` ×${t.count}` : ''}`;
    box.append(t.node);
    toasts.push(t);
    render();
  };
})();

const guard = (promise) => Promise.resolve(promise).catch((e) => toast(e.message));

function eyeIcon() {
  const svg = (tag, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const icon = svg('svg', { viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'aria-hidden': 'true' });
  icon.append(svg('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }), svg('circle', { cx: '12', cy: '12', r: '3' }),
    svg('path', { class: 'slash', d: 'M4 4l16 16' }));
  return icon;
}

/* A secret input with a button that shows what is being typed. It always starts hidden. */
function secretField(input) {
  input.type = 'password';
  const button = el('button', { type: 'button', class: 'icon reveal', title: 'Show password', 'aria-label': 'Show password' }, eyeIcon());
  /* A mouse click must not take the focus away from the input. */
  button.addEventListener('mousedown', (e) => e.preventDefault());
  button.addEventListener('click', () => {
    const { selectionStart, selectionEnd, selectionDirection } = input;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    button.title = show ? 'Hide password' : 'Show password';
    button.setAttribute('aria-label', button.title);
    button.classList.toggle('on', show);
  });
  return el('div', { class: 'secret' }, input, button);
}

/*
 * Modal dialog. Resolves with the button value, or cancelValue on Esc.
 * submit(value) may return an error message to keep the dialog open.
 */
function modal({ title, body = [], buttons, cancelValue = null, submit, wide, tone, focus, cls = '', extra = null }) {
  let finish;
  const promise = new Promise((resolve) => { finish = resolve; });
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const previous = document.activeElement;
  let done = false;
  const close = (value) => {
    if (done) return;
    done = true;
    ghost(dialog);
    dialog.close();
    dialog.remove();
    finish(value);
    if (previous && previous.isConnected) previous.focus();
  };
  let busy = false;
  /* While it is submitting, the main button says so and nothing can be pressed twice. */
  const working = (on, pressed) => {
    const focused = document.activeElement;
    busy = on;
    for (const [i, b] of buttons.entries()) {
      if (b.value === cancelValue) continue;
      nodes[i].disabled = on;
      if (b.primary || b === pressed) nodes[i].toggleAttribute('aria-busy', on);
    }
    /* A disabled button loses the focus; it is given back. */
    if (on && focused && focused.disabled) working.focus = focused;
    else if (!on && working.focus?.isConnected && !dialog.contains(document.activeElement)) working.focus.focus();
  };
  const press = async (button) => {
    if (busy) return;
    if (submit && button.value !== cancelValue) {
      working(true, button);
      try {
        const problem = await submit(button.value);
        if (problem) { error.textContent = `⚠ ${problem}`; error.hidden = false; return; }
      } catch (e) {
        error.textContent = `⚠ ${e.message}`;
        error.hidden = false;
        return;
      } finally {
        working(false, button);
      }
    }
    close(button.value);
  };
  const nodes = buttons.map((b) => el('button', {
    type: b.primary ? 'submit' : 'button',
    class: b.primary ? 'primary' : b.danger ? 'danger' : '',
    text: b.label,
    onclick: b.primary ? undefined : () => press(b),
  }));
  if (extra) extra.classList.add('extra');
  /* A dialog that submits keeps a line for what goes wrong, so nothing moves when it does. */
  const form = el('form', { novalidate: true },
    el('h2', { text: title }), el('div', { class: 'modal-body' }, body), submit ? el('div', { class: 'error-slot' }, error) : error,
    el('div', { class: 'modal-buttons' }, extra, nodes));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const primary = buttons.find((b) => b.primary);
    if (primary) press(primary);
  });
  const dialog = el('dialog', { class: `${wide ? 'wide' : ''} ${tone || ''} ${cls}` }, form);
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(cancelValue); });
  document.body.append(dialog);
  dialog.showModal();
  const target = (focus === 'primary' ? $('button[type=submit]', form) : focus) || $('input:not([type=checkbox]), select, textarea', form) || nodes[0];
  target.focus();
  return { promise, close };
}

const confirmBox = (title, body, okLabel, danger) => modal({
  title,
  body,
  cancelValue: false,
  focus: null,
  buttons: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, primary: !danger, danger }],
}).promise;

async function askText(title, label, value = '', okLabel = 'OK') {
  const input = el('input', { type: 'text', value, spellcheck: 'false' });
  const ok = await modal({
    title,
    body: [el('label', {}, el('span', { text: label }), input)],
    cancelValue: false,
    submit: () => (input.value.trim() ? null : 'Please enter a name.'),
    buttons: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, primary: true }],
  }).promise;
  return ok ? input.value : null;
}

/*
 * A menu at a point. items: {label, key, run, danger, disabled, icon, indent, submenu} or
 * {heading}, {node}, or null for a separator. from: the button that opened it; such a menu
 * fades in and out, one opened by a right click or a key does not move at all.
 */
const menus = (() => {
  let open = null;

  const entries = (box) => [...box.querySelectorAll('[role^=menuitem]')].filter((n) => !n.disabled && !n.hidden);

  function closeSub() {
    if (!open?.sub) return;
    open.sub.box.remove();
    open.sub.owner.setAttribute('aria-expanded', 'false');
    open.sub = null;
  }

  function close() {
    if (!open) return;
    const { box, from, previous } = open;
    const inside = box.contains(document.activeElement) || !!open.sub?.box.contains(document.activeElement);
    closeSub();
    open = null;
    if (from) ghost(box);
    box.remove();
    if (inside && previous?.isConnected) previous.focus();
  }

  const place = (box, x, y) => {
    const size = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(x, innerWidth - size.width - 4))}px`;
    box.style.top = `${Math.max(4, Math.min(y, innerHeight - size.height - 4))}px`;
  };

  function build(items, box) {
    for (const item of items) {
      if (!item) box.append(el('hr'));
      else if (item.heading) box.append(el('div', { class: 'menu-heading', role: 'presentation', text: item.heading }));
      else if (item.node) box.append(item.node);
      else {
        const check = item.checked !== undefined;
        const button = el('button', { type: 'button', role: check ? 'menuitemcheckbox' : 'menuitem', tabindex: '-1', class: item.danger ? 'danger' : '', disabled: !!item.disabled, title: item.title },
          check ? el('span', { class: 'tick', 'aria-hidden': 'true' }, item.checked ? icon('check', 14) : null) : null, item.icon || null, el('span', { class: 'menu-label', text: item.label }),
          item.submenu ? el('span', { class: 'more', 'aria-hidden': 'true' }, icon('chevron-right', 14)) : el('kbd', { text: item.key || '' }));
        if (check) button.setAttribute('aria-checked', String(!!item.checked));
        if (item.indent) button.style.paddingLeft = `${10 + item.indent * 14}px`;
        if (item.submenu) {
          button.setAttribute('aria-haspopup', 'menu');
          button.setAttribute('aria-expanded', 'false');
          button.addEventListener('click', () => { openSub(button, item.submenu); entries(open.sub.box)[0]?.focus(); });
          button.addEventListener('mouseenter', () => openSub(button, item.submenu));
        } else {
          button.addEventListener('click', () => { close(); item.run(); });
          if (!box.classList.contains('submenu')) button.addEventListener('mouseenter', closeSub);
        }
        box.append(button);
      }
    }
  }

  function openSub(owner, items) {
    if (open.sub?.owner === owner) return;
    closeSub();
    const box = el('div', { class: 'menu submenu', role: 'menu', 'aria-label': owner.textContent });
    open.sub = { owner, box };
    build(items, box);
    document.body.append(box);
    owner.setAttribute('aria-expanded', 'true');
    const at = owner.getBoundingClientRect();
    const size = box.getBoundingClientRect();
    place(box, at.right + 2 + size.width > innerWidth ? at.left - size.width - 2 : at.right + 2, at.top - 5);
  }

  function show(x, y, items, { from = null } = {}) {
    close();
    const box = el('div', { id: 'menu', class: `menu${from ? ' pop' : ''}`, role: 'menu' });
    open = { box, from, previous: from || document.activeElement, sub: null };
    build(items, box);
    document.body.append(box);
    place(box, x, y);
  }

  function key(e) {
    if (!open) return;
    const sub = open.sub?.box.contains(document.activeElement);
    const box = sub ? open.sub.box : open.box;
    const list = entries(box);
    const at = list.indexOf(document.activeElement);
    const owner = open.sub?.owner;
    const go = (i) => list[(i + list.length) % list.length]?.focus();
    const swatch = document.activeElement?.classList.contains('swatch');
    const handlers = {
      Escape: () => {
        if (!open.sub) return close();
        closeSub();
        return owner.focus();
      },
      ArrowDown: () => go(at + 1),
      ArrowUp: () => go(at < 0 ? -1 : at - 1),
      Home: () => go(0),
      End: () => go(-1),
      ArrowRight: () => {
        if (swatch) return go(at + 1);
        if (document.activeElement?.getAttribute('aria-haspopup')) document.activeElement.click();
        return undefined;
      },
      ArrowLeft: () => {
        if (swatch) return go(at - 1);
        if (sub) { closeSub(); owner.focus(); }
        return undefined;
      },
      Tab: close,
    };
    if (!handlers[e.key]) return;
    /* In a search box these keys move the caret. */
    if (document.activeElement?.tagName === 'INPUT' && ['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    handlers[e.key]();
  }

  window.addEventListener('mousedown', (e) => { if (!e.target.closest('.menu')) close(); }, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', close);
  return { show, close };
})();
const popupMenu = menus.show;
const closeMenu = menus.close;

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/*
 * Path boxes: a listing that arrives while the user is typing must not replace the text.
 * Enter, Escape and leaving the box end the typing. A listing that arrives after the whole
 * text was selected, but before the first key, keeps it selected: the key still replaces
 * the path instead of being added after the new one.
 */
function watchPathBox(input) {
  input.addEventListener('input', () => { input.dataset.typing = '1'; });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') delete input.dataset.typing; }, true);
  input.addEventListener('blur', () => { delete input.dataset.typing; });
}
function showPath(input, value) {
  if ((input.dataset.typing && !input.disabled) || input.value === value) return;
  const whole = document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length;
  input.value = value;
  if (whole) input.select();
}
