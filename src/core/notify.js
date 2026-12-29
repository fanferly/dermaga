// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * When to tell the person that transfers have ended, and in which words. A batch runs from
 * the moment a queue has work until it has none; a pause does not end it. Only names of
 * files and of the server are ever shown.
 */

const LONG = 30000;
const MAX_NAME = 80;
/* No controls and nothing that turns text round. */
const UNSAFE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const plain = (text) => {
  const chars = Array.from(String(text ?? '').replace(UNSAFE, '\ufffd'));
  return chars.length > MAX_NAME ? `${chars.slice(0, MAX_NAME - 1).join('')}…` : chars.join('');
};
/* Many Linux desktops read the body of a notification as markup. */
const unmarked = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function notificationText({ done, failed }, server, { markup = false } = {}) {
  const total = done.length + failed.length;
  const title = !failed.length ? (total === 1 ? 'Transfer finished' : 'Transfers finished')
    : !done.length ? (total === 1 ? 'Transfer failed' : 'Transfers failed') : 'Transfers finished with errors';
  const what = total === 1 ? plain([...done, ...failed][0])
    : failed.length && done.length ? `${failed.length} of ${total} files failed` : `${total} files`;
  const body = `${what} — ${plain(server)}`;
  return { title, body: markup ? unmarked(body) : body };
}

/* Calls ended({done:[names], failed:[names]}) after a batch that took at least `long` ms. */
function watchQueue(queue, ended, { now = Date.now, long = LONG } = {}) {
  let batch = null;
  queue.on('update', (jobs) => {
    if (!batch) {
      if (!queue.busy() && !jobs.length) return;
      batch = { since: now(), over: new Map() };
    }
    for (const job of jobs) {
      if (job.state === 'done') batch.over.set(job.id, { name: job.name, ok: true });
      else if (job.state === 'failed' || job.state === 'incomplete') batch.over.set(job.id, { name: job.name, ok: false });
      /* Taken up again. */
      else batch.over.delete(job.id);
    }
    if (queue.busy()) return;
    const { since, over } = batch;
    batch = null;
    if (!over.size || now() - since < long) return;
    const names = (ok) => [...over.values()].filter((j) => j.ok === ok).map((j) => j.name);
    ended({ done: names(true), failed: names(false) });
  });
}

module.exports = { watchQueue, notificationText, LONG };
