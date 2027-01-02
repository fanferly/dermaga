// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Which system a tab or server runs, as a small picture drawn here (no official logos), and
 * what is remembered about it. A program that can ask a server says so after connecting;
 * without that a server keeps the neutral picture.
 */
const Systems = (() => {
  const KEY = 'serverSystem';
  const box = (fill) => ['rect', { width: 20, height: 20, rx: 4, fill }];
  const line = (d, stroke, width) => ['path', { d, stroke, 'stroke-width': width, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }];
  const dot = (cx, cy, r, fill = '#fff') => ['circle', { cx, cy, r, fill }];
  const penguin = [
    ['ellipse', { cx: 10, cy: 10, rx: 5.5, ry: 7.5, fill: '#2C2C2C' }],
    ['ellipse', { cx: 10, cy: 12, rx: 3.5, ry: 4.8, fill: '#fff' }],
    dot(8.3, 6.3, 1.1), dot(11.7, 6.3, 1.1),
    ['path', { d: 'M8.5 8h3L10 10z', fill: '#D85A30' }],
  ];
  const DRAWINGS = {
    powershell: [box('#378ADD'), line('M5 5.5l4.5 4.5L5 14.5M10.5 14.5H15', '#fff', 2)],
    cmd: [box('#878787'), line('M8.5 7a3 3 0 1 0 0 6M11.5 8v.1M11.5 12.5v.1M14 6l2.5 8', '#fff', 1.9)],
    linux: [box('#FAC775'), ...penguin],
    wsl: [box('#D85A30'), line('M0 5h20', '#fff', 1.2), dot(3, 2.6, 0.8), dot(5.8, 2.6, 0.8), ['g', { transform: 'translate(3.5 6) scale(.65)' }, penguin]],
    macos: [box('#AFA9EC'), line('M8 8H6.3A1.8 1.8 0 1 1 8 6.3v7.4A1.8 1.8 0 1 1 6.3 12h7.4A1.8 1.8 0 1 1 12 13.7V6.3A1.8 1.8 0 1 1 13.7 8z', '#26215C', 1.5)],
    windows: [box('#1F4E8C'), line('M4.5 5h11v10h-11zM4.5 8h11M10 8v7M4.5 11.5h11', '#fff', 1.3)],
    server: [box('#454B57'), line('M5 5h10v4H5zM5 11h10v4H5z', '#E6E8EC', 1.3), dot(7.3, 7, 0.9, '#E6E8EC'), dot(7.3, 13, 0.9, '#E6E8EC')],
  };

  function node([tag, attributes, children]) {
    const out = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attributes)) out.setAttribute(k, v);
    if (children) out.append(...children.map(node));
    return out;
  }
  function icon(kind) {
    const svg = node(['svg', { class: 'sys-svg', 'data-system': kind, viewBox: '0 0 20 20', width: 20, height: 20, 'aria-hidden': 'true', focusable: 'false' }]);
    svg.append(...(DRAWINGS[kind] || DRAWINGS.server).map(node));
    return svg;
  }
  /* The picture with room for the status dot at its corner. */
  const badge = (info, status) => el('span', { class: 'sys', title: info.label }, icon(info.kind), status || null);

  const saved = () => {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
  };

  /* What is known of a saved server: {kind, label, name}. */
  function of(serverId) {
    const server = Sidebar.server(serverId);
    if (server?.kind === 'wsl') {
      const name = Panel.clean(server.distro || 'WSL');
      return { kind: 'wsl', name, label: `${name} · WSL` };
    }
    const known = saved()[serverId];
    /* What was found at another address says nothing about this one. */
    if (!server || !known || known.at !== Sidebar.address(serverId)) return { kind: 'server', name: '', label: 'System not known yet' };
    const name = Panel.clean(known.name);
    return { kind: known.kind, name, label: `${name} · SSH` };
  }

  const platform = () => ({ win32: ['windows', 'Windows'], darwin: ['macos', 'macOS'] }[App.info.platform] || ['linux', 'Linux']);
  /* This computer, or one of its shells: {id, kind, name}. */
  function here(shell) {
    const [own, system] = platform();
    const kind = { pwsh: 'powershell', powershell: 'powershell', cmd: 'cmd', wsl: 'wsl' }[shell?.kind] || own;
    const name = shell ? Panel.clean(shell.name) : system;
    return { kind, name, label: `${name} · This PC` };
  }
  const forTab = (tab) => (tab.shell ? here(tab.shell) : of(tab.serverId));

  /* Keeps what was found; true when that is news. */
  function found(serverId, kind, name) {
    const all = saved();
    const at = Sidebar.address(serverId);
    const before = all[serverId];
    if (before?.kind === kind && before.name === name && before.at === at) return false;
    all[serverId] = { kind, name, at };
    const there = new Set(Sidebar.servers().map((s) => s.id));
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(all).filter(([id]) => there.has(id)))));
    return true;
  }

  return { icon, badge, of, here, forTab, found };
})();
