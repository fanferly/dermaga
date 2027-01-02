// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Says that work has ended: one message for all the files of a batch, one for each saved edit,
 * the last of them in the strip, and a short light on the rows that have arrived.
 */
const Notices = (() => {
  /* Work added right after the queue ran empty belongs to the same message. */
  const WAIT = 600;
  /* tabId -> {server, ended: Map(id -> job), timer}. */
  const batches = new Map();

  const time = (at) => new Date(at).toTimeString().slice(0, 5);
  /* quiet: each failed file is in the messages already. */
  const showPanel = { label: 'Show', quiet: true, run: () => Activity.show('transfers') };

  function last(what, at = Date.now()) {
    const note = $('#strip-last');
    note.textContent = `${what} ${time(at)}`;
    note.title = note.textContent;
    note.hidden = false;
  }

  /* A job of a tab has changed its state. */
  function job(tabId, server, one) {
    let batch = batches.get(tabId);
    if (!batch) batches.set(tabId, batch = { server, ended: new Map(), timer: 0 });
    if (['done', 'failed', 'incomplete'].includes(one.state)) batch.ended.set(one.id, one);
    /* Taken up again, cancelled or skipped: nothing to tell. */
    else batch.ended.delete(one.id);
  }

  function settle(tabId) {
    const batch = batches.get(tabId);
    if (!batch) return;
    clearTimeout(batch.timer);
    if (!Transfers.busy(tabId)) batch.timer = setTimeout(flush, WAIT, tabId);
  }

  /* The folder all of them are in. */
  function commonFolder(paths) {
    const split = paths.map((p) => p.split(/(?<=[/\\])/).slice(0, -1));
    let n = 0;
    while (n < split[0].length && split.every((parts) => parts[n] === split[0][n])) n++;
    const folder = split[0].slice(0, n).join('');
    return folder.length > 1 ? folder.replace(/(?<!:)[/\\]$/, '') : folder;
  }

  function tell(server, dir, jobs) {
    const done = jobs.filter((j) => j.state === 'done');
    const failed = jobs.length - done.length;
    const name = Panel.clean(jobs[0].name);
    const where = Panel.clean(server);
    const up = dir === 'up';
    const copied = dir === 'copy';
    if (failed) {
      const way = up ? 'uploaded to' : copied ? 'copied to' : 'downloaded from';
      const text = jobs.length === 1 ? `${name} was not ${way} ${where}`
        : !done.length ? `${failed} files were not ${way} ${where}`
        : `${done.length} of ${jobs.length} files ${way} ${where}; ${failed} failed`;
      toast(text, 'error', showPanel);
    } else {
      const what = done.length === 1 ? name : `${done.length} files`;
      const text = up || copied ? `${what} ${up ? 'uploaded' : 'copied'} to ${where}` : `${what} downloaded to ${Panel.clean(commonFolder(done.map((j) => j.dst)))}`;
      toast(done.length === 1 ? `${text}, ${time(Date.now())}` : text, 'ok');
    }
    if (!done.length) return;
    last(`${done.length === 1 ? Panel.clean(done[0].name) : `${done.length} files`} ${up ? 'uploaded' : copied ? 'copied' : 'downloaded'}`);
  }

  function flush(tabId) {
    const batch = batches.get(tabId);
    if (!batch) return;
    /* A question, such as whether to replace a file, means the batch is not over. */
    if (document.querySelector('dialog[open]')) { batch.timer = setTimeout(flush, WAIT, tabId); return; }
    if (Transfers.busy(tabId)) return;
    batches.delete(tabId);
    for (const dir of ['up', 'down', 'copy']) {
      const jobs = [...batch.ended.values()].filter((j) => j.dir === dir);
      if (!jobs.length) continue;
      tell(batch.server, dir, jobs);
      const paths = jobs.filter((j) => j.state === 'done').map((j) => j.dst);
      if (dir === 'down') Local.flash(paths);
      else { Files.flash(tabId, paths); Local.arrived(tabId, paths); }
    }
  }

  /*
   * An edited file, as it is now and as it was, with all the edits there are. Failed saves of
   * one server are one message: the reason for a single file, else how many wait.
   */
  function edit(now, before, all) {
    const name = Panel.clean(now.name);
    const server = Panel.clean(now.server);
    if (now.uploadedAt && now.uploadedAt !== before.uploadedAt) {
      const what = now.note ? `${name} on ${server}: ${Panel.clean(now.note)}` : `${name} uploaded to ${server}`;
      toast(`${what}, ${time(now.uploadedAt)}`, 'ok', null, `edit:${now.id}`);
      last(`${name} uploaded`, now.uploadedAt);
      Files.flash(now.tabId, [now.remotePath]);
    } else if (now.state === 'not-uploaded' && before.state === 'uploading') {
      const waiting = all.filter((e) => e.state === 'not-uploaded' && e.serverId === now.serverId && e.server === now.server).length;
      const text = waiting > 1 ? `${waiting} edited files were not uploaded to ${server}` : `${name} was not uploaded to ${server}: ${Panel.clean(now.note)}`;
      toast(text, 'error', { label: 'Show', uncounted: true, run: () => Activity.show('editing') }, `not-uploaded:${now.serverId}:${now.server}`);
    }
  }

  const drop = (tabId) => {
    clearTimeout(batches.get(tabId)?.timer);
    batches.delete(tabId);
  };

  return { job, settle, edit, drop };
})();
