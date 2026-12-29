// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Transfers = (() => {
  const jobs = new Map();
  const rows = new Map();
  const MAX_ROWS = 200;
  /* A button that has just appeared ignores clicks: they were meant for what was there before. */
  const SETTLE = 300;
  /* The order in which work came in, across all tabs. */
  let nextSeq = 1;
  let stuck = true;
  const RANK = { active: 0, incomplete: 1, failed: 1, queued: 2, cancelled: 3, skipped: 3, done: 4 };
  const LABEL = { queued: '… Queued', active: '▶ Transferring', done: '✓ Done', skipped: '– Skipped', cancelled: '✕ Cancelled', failed: '⚠ Failed', incomplete: '⚠ Incomplete' };
  let refreshTimer = null;
  let localTimer = null;

  function update(tabId, changed) {
    const tab = Tabs.get(tabId);
    if (!tab) return;
    let added = false;
    for (const job of changed) {
      const key = `${tabId}:${job.id}`;
      const before = jobs.get(key);
      added ||= !before;
      jobs.set(key, { ...job, key, tabId, server: tab.title, seq: before?.seq || nextSeq++ });
      /* Show newly uploaded files when their folder is on screen. */
      const shown = Files.current();
      if (job.dir === 'up' && job.state !== 'queued' && job.state !== 'active' && before?.state !== job.state &&
          shown?.tabId === tabId && job.dst.startsWith(`${shown.path.replace(/\/$/, '')}/`)) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(Files.refresh, 300);
      }
      /* And downloaded ones in the folder on this computer. */
      const here = App.localMode() && Local.currentPath();
      if (here && job.dir === 'down' && job.state === 'done' && before?.state !== 'done' && job.dst.startsWith(here)) {
        clearTimeout(localTimer);
        localTimer = setTimeout(Local.refresh, 300);
      }
    }
    render(added);
  }

  function actionButton(key, name, label, run) {
    const button = el('button', { type: 'button', class: name, text: label });
    button.addEventListener('click', () => {
      const job = jobs.get(key);
      if (job && performance.now() - button.shownAt >= SETTLE) run(job.tabId, job.id);
    });
    return button;
  }

  function showButton(button, visible) {
    if (visible && button.style.visibility !== 'visible') button.shownAt = performance.now();
    button.style.visibility = visible ? 'visible' : 'hidden';
  }

  function createRow(key) {
    const parts = {
      arrow: el('span', { class: 'arrow' }),
      name: el('span', { class: 'label' }),
      server: el('span', { class: 'server' }),
      bar: el('progress', { max: 100, value: 0 }),
      size: el('span', { class: 'bytes' }),
      speed: el('span', { class: 'speed' }),
      state: el('span', { class: 'state' }),
      cancel: actionButton(key, 'cancel', 'Cancel', (tabId, id) => api.cancelTransfer(tabId, id)),
      retry: actionButton(key, 'retry', 'Retry', (tabId, id) => api.retryTransfer(tabId, id)),
    };
    const node = el('div', { class: 'transfer' }, Object.values(parts));
    return { node, parts };
  }

  /*
   * The rows in the order they came in. When there are too many, finished ones make room;
   * running and failed ones are always there.
   */
  function pick(all) {
    if (all.length <= MAX_ROWS) return all;
    const finished = (j) => RANK[j.state] >= 3;
    const byNeed = [...all].sort((a, b) => RANK[a.state] - RANK[b.state] || (finished(a) ? b.seq - a.seq : a.seq - b.seq));
    const must = all.filter((j) => RANK[j.state] <= 1).length;
    return byNeed.slice(0, Math.max(MAX_ROWS, must)).sort((a, b) => a.seq - b.seq);
  }

  const atBottom = (list) => list.scrollHeight - list.scrollTop - list.clientHeight < 4;

  function render(added = false) {
    const list = $('#transfer-list');
    /* Looked at before anything changes: only a list left at its end goes on to the new end. */
    const follow = added && atBottom(list);
    const all = [...jobs.values()].sort((a, b) => a.seq - b.seq);
    $('#transfers').hidden = !all.length;
    const count = (...states) => all.filter((j) => states.includes(j.state)).length;
    const summary = [['active', count('active')], ['queued', count('queued')], ['done', count('done')], ['skipped', count('skipped')],
      ['cancelled', count('cancelled')], ['failed', count('failed')], ['incomplete', count('incomplete')]]
      .filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
    const shown = pick(all);
    $('#transfer-summary').textContent = summary + (shown.length < all.length ? ` (showing ${shown.length} of ${all.length})` : '');
    const keep = new Set(shown.map((j) => j.key));
    for (const [key, row] of rows) if (!keep.has(key)) { row.node.remove(); rows.delete(key); }
    shown.forEach((job, index) => {
      let row = rows.get(job.key);
      if (!row) { row = createRow(job.key); rows.set(job.key, row); }
      const p = row.parts;
      const percent = job.state === 'done' ? 100 : job.size ? Math.floor((job.done / job.size) * 100) : 0;
      row.node.className = `transfer ${job.state}`;
      p.arrow.textContent = job.dir === 'up' ? '↑' : '↓';
      p.arrow.title = job.dir === 'up' ? 'Upload' : 'Download';
      p.name.textContent = job.name;
      p.name.title = `${job.src}\n→ ${job.dst}`;
      p.server.textContent = job.server;
      p.bar.value = percent;
      p.size.textContent = job.state === 'active' ? `${percent}% of ${formatSize(job.size)}` : job.size || job.state === 'done' ? formatSize(job.size) : '';
      p.speed.textContent = job.state === 'active' && job.speed ? `${formatSize(Math.round(job.speed))}/s` : '';
      p.state.textContent = job.error ? `${LABEL[job.state]}: ${job.error.replace(/^Incomplete: /, '')}` : LABEL[job.state];
      p.state.title = job.error;
      const cancellable = job.state === 'queued' || job.state === 'active';
      const retryable = ['failed', 'cancelled', 'incomplete'].includes(job.state) && !!job.src && !!job.dst;
      showButton(p.cancel, cancellable);
      showButton(p.retry, retryable);
      if (list.children[index] !== row.node) list.insertBefore(row.node, list.children[index] || null);
    });
    if (follow) list.scrollTop = list.scrollHeight;
  }

  function drop(tabId) {
    for (const [key, job] of jobs) if (job.tabId === tabId) jobs.delete(key);
    render();
  }

  function init() {
    $('#transfer-clear').addEventListener('click', () => {
      const tabIds = new Set();
      for (const [key, job] of jobs) {
        if (['done', 'skipped', 'cancelled'].includes(job.state)) { jobs.delete(key); tabIds.add(job.tabId); }
      }
      for (const id of tabIds) api.clearTransfers(id);
      render();
    });
    $('#transfer-toggle').addEventListener('click', (e) => {
      const list = $('#transfer-list');
      if (!$('#transfers').classList.contains('collapsed')) stuck = atBottom(list);
      const collapsed = $('#transfers').classList.toggle('collapsed');
      if (!collapsed && stuck) list.scrollTop = list.scrollHeight;
      e.target.textContent = collapsed ? 'Show list' : 'Hide list';
    });
  }

  return { init, update, drop, busy: (tabId) => [...jobs.values()].some((j) => j.tabId === tabId && (j.state === 'active' || j.state === 'queued')) };
})();
