// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Properties of one file or folder, on the server or on this computer, and its permissions. */
const Properties = (() => {
  /* Progress of the sizes and checksums being worked out, by request id. */
  const listeners = new Map();
  let nextRequest = 1;
  let listening = false;

  async function permissions(items) {
    let mode = items[0].mode & 0o7777;
    const octal = el('input', { type: 'text', value: mode.toString(8).padStart(3, '0'), maxlength: '4', spellcheck: 'false' });
    const boxes = [];
    const rows = ['Owner', 'Group', 'Others'].map((who, i) => {
      const cells = ['Read', 'Write', 'Execute'].map((what, j) => {
        const bit = 1 << ((2 - i) * 3 + (2 - j));
        const box = el('input', { type: 'checkbox', checked: !!(mode & bit), 'aria-label': `${who} ${what}` });
        box.addEventListener('change', () => {
          mode = box.checked ? mode | bit : mode & ~bit;
          octal.value = mode.toString(8).padStart(3, '0');
        });
        boxes.push([box, bit]);
        return el('label', { class: 'check' }, box, el('span', { text: what }));
      });
      return el('div', { class: 'perm-row' }, el('strong', { text: who }), cells);
    });
    octal.addEventListener('input', () => {
      if (!/^[0-7]{3,4}$/.test(octal.value)) return;
      mode = parseInt(octal.value, 8);
      for (const [box, bit] of boxes) box.checked = !!(mode & bit);
    });
    /* Inside folders, files and folders are set apart: a folder needs x, a file rarely does. */
    const recursive = el('input', { type: 'checkbox' });
    const files = el('input', { type: 'text', value: (mode & 0o666).toString(8).padStart(3, '0'), maxlength: '4', spellcheck: 'false' });
    const what = el('span', { text: 'Octal value' });
    const inside = el('div', { class: 'perm-inside' });
    let filesTouched = false;
    files.addEventListener('input', () => { filesTouched = true; });
    recursive.addEventListener('change', () => {
      if (!filesTouched) files.value = (mode & 0o666).toString(8).padStart(3, '0');
      what.textContent = recursive.checked ? 'Octal value for folders' : 'Octal value';
      inside.replaceChildren(...(recursive.checked ? [el('label', {}, el('span', { text: 'Octal value for files' }), files),
        el('p', { class: 'hint', text: 'Folders get the permissions above. Links are left unchanged.' })] : []));
    });
    const hasFolder = items.some((e) => e.type === 'dir');
    const digits = /^[0-7]{3,4}$/;
    const ok = await modal({
      title: items.length === 1 ? `Permissions of ${Panel.clean(items[0].name)}` : `Permissions of ${items.length} items`,
      body: [...rows, el('label', {}, what, octal),
        hasFolder ? el('label', { class: 'check' }, recursive, el('span', { text: 'Also change everything inside the folders' })) : null, inside],
      cancelValue: false,
      submit: () => (digits.test(octal.value) && (!recursive.checked || digits.test(files.value)) ? null : 'Enter 3 or 4 digits from 0 to 7.'),
      buttons: [{ label: 'Cancel', value: false }, { label: 'Apply', value: true, primary: true }],
    }).promise;
    if (!ok) return null;
    const value = parseInt(octal.value, 8);
    return { mode: value, recursive: recursive.checked, fileMode: recursive.checked ? parseInt(files.value, 8) : value };
  }

  const exact = (n) => `${formatSize(n)} (${n.toLocaleString('en-US')} byte${n === 1 ? '' : 's'})`;
  const counted = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  const sizeOf = (total) => `${exact(total.bytes)} in ${counted(total.files, 'file')} and ${counted(total.folders, 'folder')}` +
    (total.unread ? `; ${counted(total.unread, 'folder')} could not be read` : '');

  const copyButton = (what, value) => el('button', { type: 'button', text: 'Copy', 'aria-label': `Copy ${what}`, onclick: (e) => {
    api.writeClipboard(value());
    e.target.textContent = 'Copied';
  } });

  function row(label, value, ...extra) {
    const text = el('span', { class: 'prop-value', text: value });
    const node = el('div', { class: 'prop', 'data-prop': label }, el('span', { class: 'prop-label', text: label }), text, ...extra);
    return { node, text };
  }

  /*
   * A value that is worked out on request: a button, then progress with Cancel, then the
   * result. start(requestId) returns the promise; show(result) the text. stops: what to
   * call when the dialog closes.
   */
  function onRequest(label, { start, show, during, copy }, stops) {
    const go = el('button', { type: 'button', text: 'Calculate', 'aria-label': `Calculate ${label.toLowerCase()}` });
    const stop = el('button', { type: 'button', text: 'Cancel', 'aria-label': `Stop calculating ${label.toLowerCase()}`, hidden: true });
    let result = '';
    const copier = copy ? copyButton(label.toLowerCase(), () => result) : null;
    if (copier) copier.hidden = true;
    const line = row(label, '', go, stop, copier);
    line.text.setAttribute('role', 'status');
    let request = null;
    const end = () => {
      if (request) listeners.delete(request);
      request = null;
      stop.hidden = true;
    };
    go.addEventListener('click', async () => {
      const mine = `props-${nextRequest++}`;
      request = mine;
      go.hidden = true;
      stop.hidden = false;
      stop.focus();
      line.text.textContent = 'Calculating…';
      listeners.set(mine, (data) => { line.text.textContent = during(data); });
      try {
        const answer = await start(mine);
        end();
        if (answer.cancelled) {
          line.text.textContent = 'Cancelled';
          go.hidden = false;
          go.focus();
          return;
        }
        result = show(answer);
        line.text.textContent = result;
        if (copier) copier.hidden = false;
        copier?.focus();
      } catch (e) {
        end();
        line.text.textContent = `⚠ ${e.message}`;
        go.hidden = false;
      }
    });
    stop.addEventListener('click', () => api.stopJob(request));
    stops.push(() => { if (request) api.stopJob(request); end(); });
    return line.node;
  }

  const hashing = (data) => (data.total ? `Calculating… ${Math.floor((data.done / data.total) * 100)}% of ${formatSize(data.total)}` : 'Calculating on the server…');
  const counting = (total) => `Counting… ${counted(total.files, 'file')}, ${formatSize(total.bytes)}`;

  function open(name, rows, stops) {
    if (!listening) {
      listening = true;
      api.onJobProgress((id, data) => listeners.get(id)?.(data));
    }
    modal({
      title: `Properties of ${Panel.clean(name)}`,
      wide: true,
      cls: 'properties',
      body: rows,
      focus: 'primary',
      cancelValue: true,
      buttons: [{ label: 'Close', value: true, primary: true }],
    }).promise.then(() => { for (const stop of stops) stop(); });
  }

  const typeName = (e) => (e.type === 'link' ? (e.broken ? 'Broken link' : e.targetDir ? 'Link to a folder' : 'Link to a file') : e.type === 'dir' ? 'Folder' : Columns.typeOf(e));
  const octal = (mode) => (mode & 0o7777).toString(8).padStart(3, '0');
  const rights = (e) => `${Columns.permissions(e)} (${octal(e.mode)})`;
  const when = (t) => (t ? new Date(t * 1000).toLocaleString('en-GB') : '');

  /* what: {dir, name, entry from the listing or null}. changed() after new permissions; without it they are only shown. */
  async function remote(tabId, { dir, name, entry }, changed) {
    let found;
    try { found = await api.fileInfo(tabId, dir, name); } catch (e) { return toast(e.message); }
    const e = { ...found, name };
    const path = dir.endsWith('/') ? dir + name : `${dir}/${name}`;
    const stops = [];
    const change = el('button', { type: 'button', text: 'Change…', 'aria-label': 'Change permissions' });
    const mode = row('Permissions', rights(e), changed ? change : null);
    change.addEventListener('click', async () => {
      const next = await permissions([e]);
      if (next === null) return;
      try {
        const report = await api.chmodFiles(tabId, dir, [name], next.mode, next);
        if (report.failed.length) toast(`${report.failed.length} item${report.failed.length === 1 ? '' : 's'} could not be changed: ${Panel.clean(report.failed[0].error)}`);
        Object.assign(e, await api.fileInfo(tabId, dir, name));
        mode.text.textContent = rights(e);
        changed();
      } catch (err) {
        toast(err.message);
      }
    });
    const size = e.type === 'dir'
      ? onRequest('Size', { start: (id) => api.folderSize(id, tabId, dir, name), show: sizeOf, during: counting }, stops)
      : row('Size', exact(e.size)).node;
    const isFile = e.type === 'file' || (e.type === 'link' && !e.broken && !e.targetDir);
    return open(name, [
      row('Name', Panel.clean(name), copyButton('name', () => name)).node,
      row('Type', typeName(e)).node,
      row('Path', Panel.clean(path), copyButton('path', () => path)).node,
      size,
      row('Modified', when(e.mtime)).node,
      row('Accessed', when(e.atime)).node,
      row('Owner', entry?.owner ? `${entry.owner} (${e.uid})` : String(e.uid ?? '')).node,
      row('Group', entry?.group ? `${entry.group} (${e.gid})` : String(e.gid ?? '')).node,
      mode.node,
      e.type === 'link' ? row('Link target', Panel.clean(e.link), copyButton('link target', () => e.link)).node : null,
      isFile ? onRequest('SHA-256', { start: (id) => api.fileHash(id, tabId, dir, name), show: (r) => r.hash, during: hashing, copy: true }, stops) : null,
    ], stops);
  }

  /* what: {dir, name, path} on this computer. */
  async function local({ dir, name, path }) {
    let found;
    try { found = await api.localInfo(dir, name); } catch (e) { return toast(e.message); }
    const e = { ...found, name, mode: 0 };
    const stops = [];
    const size = e.type === 'dir'
      ? onRequest('Size', { start: (id) => api.localSize(id, dir, name), show: sizeOf, during: counting }, stops)
      : row('Size', exact(e.size)).node;
    const isFile = e.type === 'file' || (e.type === 'link' && !e.broken && !e.targetDir);
    return open(name, [
      row('Name', Panel.clean(name), copyButton('name', () => name)).node,
      row('Type', typeName(e)).node,
      row('Path', Panel.clean(path), copyButton('path', () => path)).node,
      size,
      row('Modified', when(e.mtime)).node,
      row('Accessed', when(e.atime)).node,
      e.type === 'link' ? row('Link target', Panel.clean(e.link), copyButton('link target', () => e.link)).node : null,
      isFile ? onRequest('SHA-256', { start: (id) => api.localHash(id, dir, name), show: (r) => r.hash, during: hashing, copy: true }, stops) : null,
    ], stops);
  }

  return { permissions, remote, local };
})();
