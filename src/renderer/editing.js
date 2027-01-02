// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Files being edited, in the activity panel, and long work on the server, in the strip. */
const Editing = (() => {
  const EDITORS = { 'notepad++': 'Notepad++', notepad: 'Notepad', gedit: 'gedit', 'gnome-text-editor': 'Text Editor', kate: 'Kate', mousepad: 'Mousepad', code: 'Visual Studio Code' };

  /* "Edit with", shared by both file panels. run(choice) opens the file. */
  async function editWith(x, y, run) {
    const choices = await api.editors().catch(() => ({ available: [] }));
    popupMenu(x, y, [
      ...choices.available.map((id) => ({ label: EDITORS[id], run: () => run(id) })),
      { label: 'Choose program…', run: () => run('choose') },
      null,
      { label: 'Set default editor…', run: defaultEditor },
    ]);
  }

  async function defaultEditor() {
    const info = await api.editors();
    const auto = App.info.platform === 'win32' ? 'Automatic (Notepad++ if installed, otherwise Notepad)' : 'Automatic (the first editor found)';
    const options = [['auto', auto],
      ...info.available.map((id) => [id, EDITORS[id]]),
      ...(info.custom ? [['custom', `Chosen program: ${info.custom}`]] : []),
      ['choose', 'Choose another program…']];
    const select = el('select', { 'aria-label': 'Default editor' }, options.map(([value, text]) => el('option', { value, text })));
    select.value = options.some(([v]) => v === info.default) ? info.default : 'auto';
    const ok = await modal({
      title: 'Default editor',
      body: [el('label', {}, el('span', { text: 'Used for Edit, double-click and F4' }), select)],
      cancelValue: false,
      buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }],
    }).promise;
    if (ok) await guard(api.setDefaultEditor(select.value));
  }

  let edits = [];
  const operations = new Map();
  const time = (ms) => new Date(ms).toTimeString().slice(0, 5);

  function label(e) {
    if (e.state === 'uploading') return '▲ Uploading';
    if (e.state === 'conflict') return '⚠ Conflict';
    if (e.state === 'not-uploaded') return '⚠ Not uploaded';
    if (e.state === 'uploaded') return `✓ Uploaded ${time(e.uploadedAt)}`;
    return '✎ Editing';
  }

  async function stop(e) {
    let result;
    try { result = await api.stopEdit(e.id, false); } catch (err) { return toast(err.message); }
    if (result.removed) return undefined;
    const discard = await confirmBox(`Discard the changes to ${e.name}?`, [
      el('p', { text: 'These changes are not on the server. Discarding moves the local copy to the Recycle Bin.' }),
      el('p', { class: 'hint', text: result.path }),
    ], 'Discard changes', true);
    if (discard) await guard(api.stopEdit(e.id, true));
    return undefined;
  }

  function render() {
    const box = $('#editing');
    box.hidden = !edits.length;
    $('#editing-empty').hidden = !!edits.length;
    const button = $('#strip-editing');
    button.hidden = !edits.length;
    const wrong = edits.filter((e) => e.state === 'not-uploaded' || e.state === 'conflict').length;
    $('.text', button).textContent = wrong ? `${wrong} edit${wrong === 1 ? '' : 's'} not uploaded` : `${edits.length} file${edits.length === 1 ? '' : 's'} being edited`;
    button.classList.toggle('bad', !!wrong);
    Activity.counts();
    $('#editing-list').replaceChildren(...edits.map((e) => el('div', { class: `edit-row ${e.state}`, 'data-id': e.id },
      el('span', { class: 'label', text: Panel.clean(e.name), title: Panel.clean(e.remotePath) }),
      el('span', { class: 'server', text: e.server }),
      el('span', { class: 'state', title: e.note, text: e.note ? `${label(e)}: ${e.note}` : label(e) }),
      el('span', { class: 'buttons' },
        e.canRetry ? el('button', { text: 'Retry', onclick: () => guard(api.retryEdit(e.id)) }) : null,
        el('button', { text: 'Show local copy', onclick: () => guard(api.showEdit(e.id)) }),
        el('button', { text: 'Stop editing', onclick: () => stop(e) })))));
  }

  function renderOperations() {
    const box = $('#operations');
    box.hidden = !operations.size;
    box.replaceChildren(...[...operations.values()].map((op) => el('div', { class: 'operation' },
      el('span', { class: 'label', text: Panel.clean(`${op.cancelling ? 'Cancelling' : op.label}: ${op.detail}`) }),
      el('span', { class: 'server', text: op.server }),
      el('button', { text: 'Cancel', disabled: op.cancelling, onclick: () => api.cancelOperation(op.id) }))));
  }

  function operation(op) {
    if (op.running) operations.set(op.id, op);
    else operations.delete(op.id);
    renderOperations();
  }

  function update(list) {
    const before = new Map(edits.map((e) => [e.id, e]));
    edits = list;
    render();
    for (const e of list) if (before.has(e.id)) Notices.edit(e, before.get(e.id), list);
    /* The size and time in the server panel are stale after an upload. */
    const shown = Files.current();
    const inFolder = (e) => shown && e.remotePath.slice(0, e.remotePath.lastIndexOf('/') || 1) === shown.path;
    if (list.some((e) => e.uploadedAt && e.uploadedAt !== before.get(e.id)?.uploadedAt && inFolder(e))) Files.refresh();
  }

  async function init() {
    api.onEdits(update);
    api.onOperation(operation);
    const first = await api.listEdits();
    update(first.edits);
    if (!first.recovered) return;
    const left = first.edits.filter((e) => e.state === 'not-uploaded');
    modal({
      title: 'Edited files not uploaded',
      wide: true,
      body: [
        el('p', { text: 'These changes from last time are still only on this computer. They are listed under Editing at the bottom: connect to the server and press Retry, or open the local copy.' }),
        el('ul', { class: 'names' }, left.map((e) => el('li', { text: `${e.name} — ${e.server}${e.remotePath ? `: ${e.remotePath}` : ''}` }))),
      ],
      cancelValue: true,
      buttons: [{ label: 'OK', value: true, primary: true }],
    });
  }

  return { init, editWith, defaultEditor, count: () => edits.length };
})();
