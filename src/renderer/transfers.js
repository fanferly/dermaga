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
  let filter = 'all';
  const RANK = { active: 0, incomplete: 1, failed: 1, paused: 2, queued: 2, cancelled: 3, skipped: 3, done: 4 };
  const LABEL = { queued: '… Queued', active: '▶ Transferring', paused: '‖ Paused', done: '✓ Done', skipped: '– Skipped', cancelled: '✕ Cancelled', failed: '⚠ Failed', incomplete: '⚠ Incomplete' };
  const FILTERS = { all: () => true, active: (j) => ['active', 'queued', 'paused'].includes(j.state), failed: (j) => j.state === 'failed' || j.state === 'incomplete' };
  let refreshTimer = null;
  let localTimer = null;

  const sorted = () => [...jobs.values()].sort((a, b) => a.seq - b.seq);
  const retryable = (j) => ['failed', 'cancelled', 'incomplete'].includes(j.state) && !!j.src && !!j.dst;
  const folderOf = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))) || '/';

  function timeLeft(seconds) {
    if (!Number.isFinite(seconds)) return '';
    const s = Math.max(1, Math.ceil(seconds));
    if (s < 60) return `${s} s left`;
    const m = Math.round(s / 60);
    /* An estimate that far off says nothing more. */
    if (m >= 6000) return 'over 99 h left';
    return m < 60 ? `${m} min left` : `${Math.floor(m / 60)} h ${m % 60} min left`;
  }

  function update(tabId, changed) {
    const tab = Tabs.get(tabId);
    if (!tab) return;
    let added = false;
    for (const job of changed) {
      const key = `${tabId}:${job.id}`;
      const before = jobs.get(key);
      added ||= !before;
      jobs.set(key, { ...job, key, tabId, server: tab.title, seq: before?.seq || nextSeq++ });
      if (before?.state !== job.state) Notices.job(tabId, tab.title, job);
      if ((job.state === 'failed' || job.state === 'incomplete') && before?.state !== job.state) {
        Activity.message(`${job.name}: ${job.error || 'Failed'}`, 'error', { source: tab.title, transfer: true });
      }
      /* Show newly uploaded files when their folder is on screen. */
      const shown = Files.current();
      if (job.dir !== 'down' && job.state !== 'queued' && job.state !== 'active' && job.state !== 'paused' && before?.state !== job.state &&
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
    Notices.settle(tabId);
  }

  function guarded(key, name, label, run) {
    const button = el('button', { type: 'button', class: name, text: label });
    button.addEventListener('click', () => {
      const job = jobs.get(key);
      if (job && performance.now() - button.shownAt >= SETTLE) run(job);
    });
    return button;
  }

  function showButton(button, visible, label = button.textContent) {
    if (visible && (button.style.visibility !== 'visible' || button.textContent !== label)) button.shownAt = performance.now();
    if (button.textContent !== label) button.textContent = label;
    button.style.visibility = visible ? 'visible' : 'hidden';
  }

  function openFolder(job) {
    if (job.dir === 'down') return guard(api.revealTransfer(job.tabId, job.id));
    Tabs.activate(job.tabId);
    return App.showFolder(folderOf(job.dst));
  }

  function rowMenu(key, x, y, from) {
    const job = jobs.get(key);
    if (!job) return;
    popupMenu(x, y, [
      { label: job.dir === 'down' ? 'Open destination folder' : 'Go to destination folder', disabled: !job.dst, run: () => openFolder(jobs.get(key) || job) },
      { label: 'Copy error', disabled: !job.error, run: () => api.writeClipboard(`${job.name}: ${job.error}`) },
    ], { from });
    if (from) $('#menu button:not(:disabled)')?.focus();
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
      pause: guarded(key, 'pause', 'Pause', (job) => (job.state === 'paused' ? api.resumeTransfer : api.pauseTransfer)(job.tabId, job.id)),
      cancel: guarded(key, 'cancel', 'Cancel', (job) => api.cancelTransfer(job.tabId, job.id)),
      retry: guarded(key, 'retry', 'Retry', (job) => api.retryTransfer(job.tabId, job.id)),
      more: el('button', { type: 'button', class: 'more tool quiet', title: 'Destination folder and error', 'aria-label': 'More' }, icon('ellipsis', 14)),
    };
    parts.more.addEventListener('click', () => {
      const at = parts.more.getBoundingClientRect();
      rowMenu(key, at.left, at.bottom + 2, parts.more);
    });
    const node = el('div', { class: 'transfer' }, Object.values(parts));
    node.addEventListener('contextmenu', (e) => { e.preventDefault(); rowMenu(key, e.clientX, e.clientY); });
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

  /* The strip: how many are under way, how long it will take, and how far they are. */
  function renderStrip(all) {
    const button = $('#strip-transfers');
    const running = all.filter((j) => j.state === 'active' || j.state === 'queued');
    const paused = all.filter((j) => j.state === 'paused').length;
    const bytes = running.reduce((sum, j) => ({ done: sum.done + j.done, size: sum.size + j.size, speed: sum.speed + (j.speed || 0) }), { done: 0, size: 0, speed: 0 });
    const plural = (n) => `${n} transfer${n === 1 ? '' : 's'}`;
    const left = bytes.speed ? timeLeft((bytes.size - bytes.done) / bytes.speed) : '';
    $('.text', button).textContent = running.length ? `${plural(running.length)}${left ? `, ${left}` : ''}${paused ? `, ${paused} paused` : ''}`
      : paused ? `${plural(paused)} paused` : all.length ? `${plural(all.length)} finished` : 'No transfers';
    button.classList.toggle('busy', !!running.length);
    const bar = $('progress', button);
    bar.hidden = !running.length;
    bar.value = bytes.size ? Math.floor((bytes.done / bytes.size) * 100) : 0;
  }

  function render(added = false) {
    const list = $('#transfer-list');
    /* Looked at before anything changes: only a list left at its end goes on to the new end. */
    const follow = added && atBottom(list);
    const all = sorted();
    $('#transfers').hidden = !all.length;
    $('#transfer-empty').hidden = !!all.length;
    const count = (...states) => all.filter((j) => states.includes(j.state)).length;
    const summary = [['active', count('active')], ['queued', count('queued')], ['paused', count('paused')], ['done', count('done')], ['skipped', count('skipped')],
      ['cancelled', count('cancelled')], ['failed', count('failed')], ['incomplete', count('incomplete')]]
      .filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
    const wanted = all.filter(FILTERS[filter]);
    const shown = pick(wanted);
    $('#transfer-summary').textContent = summary + (shown.length < wanted.length ? ` (showing ${shown.length} of ${wanted.length})` : '');
    const keep = new Set(shown.map((j) => j.key));
    for (const [key, row] of rows) if (!keep.has(key)) { row.node.remove(); rows.delete(key); }
    shown.forEach((job, index) => {
      let row = rows.get(job.key);
      if (!row) { row = createRow(job.key); rows.set(job.key, row); }
      const p = row.parts;
      const percent = job.state === 'done' ? 100 : job.size ? Math.floor((job.done / job.size) * 100) : 0;
      row.node.className = `transfer ${job.state}`;
      p.arrow.textContent = { up: '↑', down: '↓', copy: '⇄' }[job.dir];
      p.arrow.title = { up: 'Upload', down: 'Download', copy: 'Copy between servers' }[job.dir];
      p.name.textContent = Panel.clean(job.name);
      p.name.title = Panel.clean(`${job.src}`) + '\n→ ' + Panel.clean(job.dst);
      p.server.textContent = job.dir === 'copy' ? `${Panel.clean(job.from)} → ${job.server}` : job.server;
      p.server.title = p.server.textContent;
      p.bar.value = percent;
      const moving = job.state === 'active' || job.state === 'paused';
      p.size.textContent = moving ? `${percent}% of ${formatSize(job.size)}` : job.size || job.state === 'done' ? formatSize(job.size) : '';
      p.speed.textContent = job.state === 'active' && job.speed ? `${formatSize(Math.round(job.speed))}/s` : '';
      const left = job.state === 'active' && job.speed ? timeLeft((job.size - job.done) / job.speed) : '';
      p.state.textContent = left || (job.error ? `${LABEL[job.state]}: ${job.error.replace(/^Incomplete: /, '')}` : LABEL[job.state]);
      p.state.title = job.error;
      const stoppable = job.state === 'queued' || job.state === 'active' || job.state === 'paused';
      showButton(p.pause, stoppable, job.state === 'paused' ? 'Resume' : 'Pause');
      showButton(p.cancel, stoppable);
      showButton(p.retry, retryable(job));
      if (list.children[index] !== row.node) list.insertBefore(row.node, list.children[index] || null);
    });
    if (follow) list.scrollTop = list.scrollHeight;

    const running = all.some((j) => j.state === 'queued' || j.state === 'active');
    const paused = all.some((j) => j.state === 'paused');
    const pauseAll = $('#transfer-pause');
    pauseAll.textContent = !running && paused ? 'Resume all' : 'Pause all';
    pauseAll.disabled = !running && !paused;
    $('#transfer-cancel').disabled = !running && !paused;
    $('#transfer-retry').disabled = !all.some((j) => FILTERS.failed(j) && retryable(j));
    $('#transfer-clear').disabled = !all.some((j) => ['done', 'skipped', 'cancelled'].includes(j.state));
    renderStrip(all);
    Activity.counts();
  }

  function drop(tabId) {
    for (const [key, job] of jobs) if (job.tabId === tabId) jobs.delete(key);
    Notices.drop(tabId);
    render();
  }

  const tabsWith = (test) => new Set([...jobs.values()].filter(test).map((j) => j.tabId));

  function init() {
    $('#transfer-clear').addEventListener('click', () => {
      const tabIds = new Set();
      for (const [key, job] of jobs) {
        if (['done', 'skipped', 'cancelled'].includes(job.state)) { jobs.delete(key); tabIds.add(job.tabId); }
      }
      for (const id of tabIds) api.clearTransfers(id);
      render();
    });
    $('#transfer-pause').addEventListener('click', (e) => {
      const resume = e.currentTarget.textContent === 'Resume all';
      for (const id of tabsWith(FILTERS.active)) (resume ? api.resumeTransfers : api.pauseTransfers)(id);
    });
    $('#transfer-cancel').addEventListener('click', () => {
      /* The waiting ones first, so that none of them starts for a moment. */
      const stoppable = sorted().filter(FILTERS.active).sort((a, b) => (a.state === 'active') - (b.state === 'active'));
      for (const job of stoppable) api.cancelTransfer(job.tabId, job.id);
    });
    $('#transfer-retry').addEventListener('click', () => {
      for (const job of sorted().filter((j) => FILTERS.failed(j) && retryable(j))) api.retryTransfer(job.tabId, job.id);
    });
    for (const button of $('#transfer-filter').children) {
      button.addEventListener('click', () => {
        filter = button.dataset.filter;
        for (const other of $('#transfer-filter').children) other.setAttribute('aria-pressed', String(other === button));
        render();
      });
    }
    render();
  }

  return {
    init, update, drop,
    /* The panel came on screen: a list at its end stays there. */
    shown: () => render(),
    count: () => jobs.size,
    busy: (tabId) => [...jobs.values()].some((j) => j.tabId === tabId && FILTERS.active(j)),
    /* A copy that reads from the server of this tab is still under way. */
    feeding: (tabId) => [...jobs.values()].some((j) => j.fromTab === tabId && FILTERS.active(j)),
  };
})();
