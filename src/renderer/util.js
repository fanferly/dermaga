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
 * Messages in the corner, above the bars at the bottom. At most three are on screen and the
 * rest wait behind "N more"; errors come first and stay until closed. The same message again
 * only counts up. Information goes away by itself, but not while it is pointed at.
 */
const toast = (() => {
  const SHOWN = 3;
  const INFO_MS = 6000;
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

  const bars = ['#transfers', '#operations', '#editing'].map((sel) => $(sel));
  const place = () => {
    const height = bars.reduce((sum, bar) => sum + bar.offsetHeight, 0);
    box.style.bottom = `${height + 16}px`;
    box.style.maxHeight = `calc(100vh - ${height + 24}px)`;
  };
  const watch = new ResizeObserver(place);
  for (const bar of bars) watch.observe(bar);

  return (message, kind = 'error') => {
    let t = toasts.find((x) => x.node.isConnected && x.kind === kind && x.message === message);
    const symbol = kind === 'error' ? '⚠ ' : 'ⓘ ';
    if (t) {
      t.count++;
      clearTimeout(t.timer);
      toasts = toasts.filter((x) => x !== t);
    } else {
      t = { message, kind, count: 1, text: el('span') };
      t.node = el('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, t.text,
        el('button', { class: 'icon', title: 'Dismiss', 'aria-label': 'Dismiss', text: '✕', onclick: () => remove(t) }));
    }
    Object.assign(t, { timer: null, left: INFO_MS });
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
function modal({ title, body = [], buttons, cancelValue = null, submit, wide, tone, focus }) {
  let finish;
  const promise = new Promise((resolve) => { finish = resolve; });
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const previous = document.activeElement;
  let done = false;
  const close = (value) => {
    if (done) return;
    done = true;
    dialog.close();
    dialog.remove();
    finish(value);
    if (previous && previous.isConnected) previous.focus();
  };
  let busy = false;
  const press = async (button) => {
    if (busy) return;
    if (submit && button.value !== cancelValue) {
      busy = true;
      try {
        const problem = await submit(button.value);
        if (problem) { error.textContent = `⚠ ${problem}`; error.hidden = false; return; }
      } catch (e) {
        error.textContent = `⚠ ${e.message}`;
        error.hidden = false;
        return;
      } finally {
        busy = false;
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
  const form = el('form', { novalidate: true },
    el('h2', { text: title }), el('div', { class: 'modal-body' }, body), error, el('div', { class: 'modal-buttons' }, nodes));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const primary = buttons.find((b) => b.primary);
    if (primary) press(primary);
  });
  const dialog = el('dialog', { class: `${wide ? 'wide' : ''} ${tone || ''}` }, form);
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

/* Context menu. items: {label, key, run, danger, disabled} or null for a separator. */
function popupMenu(x, y, items) {
  closeMenu();
  const menu = el('div', { id: 'menu', role: 'menu' }, items.map((item) => (item
    ? el('button', { role: 'menuitem', class: item.danger ? 'danger' : '', disabled: !!item.disabled, onclick: () => { closeMenu(); item.run(); } },
      el('span', { text: item.label }), el('kbd', { text: item.key || '' }))
    : el('hr'))));
  document.body.append(menu);
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - box.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - box.height - 4))}px`;
}
function closeMenu() { $('#menu')?.remove(); }
window.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) closeMenu(); }, true);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#menu')) { e.stopPropagation(); closeMenu(); } }, true);
window.addEventListener('blur', closeMenu);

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
