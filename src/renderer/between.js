// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Files from one server to another: Copy and Paste in the file lists, "Copy to server", and
 * the servers This PC can give way to. Only where the program can do it (copy-servers).
 */
const Between = (() => {
  /* Of the program alone: what was copied, and where it was. tab is null for This PC. */
  let clip = null;
  const on = () => App.can('copy-servers');
  const servers = (except) => Tabs.all().filter((t) => !t.shell && t.status === 'connected' && t.id !== except);
  /* One account on one machine, however many saved entries name it. */
  const machine = (id) => {
    const s = Sidebar.server(Tabs.get(id)?.serverId);
    return s ? [s.kind, s.distro, s.host, s.port, s.username].join('\n') : id;
  };
  const what = (names) => `${names.length} item${names.length === 1 ? '' : 's'}`;

  const send = (from, to, names) => guard(api.copyFiles(to.tab, to.dir, from.tab, from.dir, names));

  function copy(from, items) {
    if (!items.length) return;
    const name = from.tab ? Tabs.get(from.tab)?.title : 'This PC';
    clip = { ...from, items, names: items.map((e) => e.name), machine: from.tab && machine(from.tab) };
    const where = from.tab ? 'a folder on another server' : 'a folder on a server';
    toast(`${what(items)} copied from ${Panel.clean(name)}. Open ${where} and press Ctrl+V.`, 'info', null, 'clip');
  }

  function paste(to) {
    if (!clip) return undefined;
    const { tab, dir, names, items } = clip;
    if (!to.tab) {
      if (!tab) return toast('These files are on This PC already.', 'info');
      return guard(api.downloadLocal(tab, dir, names, to.dir));
    }
    if (!tab) return guard(api.uploadLocal(to.tab, to.dir, dir, names));
    /* Into the folder they are in: a second copy under another name. */
    if (clip.machine === machine(to.tab) && dir === to.dir) return Files.duplicate(to.tab, dir, items);
    return send({ tab, dir }, to, names);
  }

  /* "Copy to server": the other open servers, each with the folder its panel shows. */
  const targets = (from, names) => servers(from.tab).map((t) => ({
    label: `${Panel.clean(t.title)} · ${t.files?.loaded ? Panel.shortPath(t.files.path) : 'home folder'}`,
    run: async () => {
      const dir = t.files?.loaded ? t.files.path : await api.listFiles(t.id, null, {}).then((r) => r.path, (e) => { toast(e.message); return null; });
      if (dir) send(from, { tab: t.id, dir }, names);
    },
  }));

  /* The menu entries of a file list. items: what is chosen; here: {tab, dir} of the list. */
  function entries(here, items) {
    if (!on()) return [];
    const list = items.length && here.tab ? targets(here, items.map((e) => e.name)) : null;
    return [
      ...(items.length ? [{ label: 'Copy', key: 'Ctrl+C', run: () => copy(here, items) }] : []),
      { label: 'Paste', key: 'Ctrl+V', disabled: !clip, run: () => paste(here) },
      ...(list ? [{ label: 'Copy to server', disabled: !list.length, submenu: list }] : []),
    ];
  }

  /* Ctrl+C and Ctrl+V while a file list has the focus. */
  function key(e, here, items) {
    if (!on() || !here || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || !e.target.matches('.filelist')) return false;
    if (e.code === 'KeyC') copy(here, items);
    else if (e.code === 'KeyV') paste(here);
    else return false;
    return true;
  }

  /* What stands beside the pointer over a place that takes files of another server. */
  const verb = (names) => `Copy ${what(names)}`;

  return { on, servers, send, entries, key, verb };
})();
