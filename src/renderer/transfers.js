// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const Transfers = (() => {
  const jobs = new Map();
  const rows = new Map();
  const MAX_ROWS = 200;
  const RANK = { active: 0, incomplete: 1, failed: 1, queued: 2, cancelled: 3, skipped: 3, done: 4 };
  const LABEL = { queued: '… Queued', active: '▶ Transferring', done: '✓ Done', skipped: '– Skipped', cancelled: '✕ Cancelled', failed: '⚠ Failed', incomplete: '⚠ Incomplete' };
  let refreshTimer = null;
  let localTimer = null;

  function update(tabId, changed) {
    const tab = Tabs.get(tabId);
    if (!tab) return;
    for (const job of changed) {
      const key = `${tabId}:${job.id}`;
      const before = jobs.get(key);
      jobs.set(key, { ...job, key, tabId, server: tab.title });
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
    render();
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
      button: el('button'),
    };
    parts.button.addEventListener('click', () => {
      const job = jobs.get(key);
      if (!job) return;
      if (job.state === 'queued' || job.state === 'active') api.cancelTransfer(job.tabId, job.id);
      else api.retryTransfer(job.tabId, job.id);
    });
    const node = el('div', { class: 'transfer' }, Object.values(parts));
    return { node, parts };
  }

  function render() {
    const all = [...jobs.values()];
    $('#transfers').hidden = !all.length;
    const count = (...states) => all.filter((j) => states.includes(j.state)).length;
    const summary = [['active', count('active')], ['queued', count('queued')], ['done', count('done')], ['skipped', count('skipped')],
      ['cancelled', count('cancelled')], ['failed', count('failed')], ['incomplete', count('incomplete')]]
      .filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
    const shown = all.sort((a, b) => RANK[a.state] - RANK[b.state] || a.id - b.id).slice(0, MAX_ROWS);
    $('#transfer-summary').textContent = summary + (all.length > MAX_ROWS ? ` (showing ${MAX_ROWS} of ${all.length})` : '');
    const list = $('#transfer-list');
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
      p.button.textContent = cancellable ? 'Cancel' : 'Retry';
      p.button.style.visibility = cancellable || retryable ? 'visible' : 'hidden';
      if (list.children[index] !== row.node) list.insertBefore(row.node, list.children[index] || null);
    });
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
      const collapsed = $('#transfers').classList.toggle('collapsed');
      e.target.textContent = collapsed ? 'Show list' : 'Hide list';
    });
  }

  return { init, update, drop, busy: (tabId) => [...jobs.values()].some((j) => j.tabId === tabId && (j.state === 'active' || j.state === 'queued')) };
})();
