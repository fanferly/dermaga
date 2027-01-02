// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
const App = { info: null, settings: null, secretsReady: null };

/* A version of the program that cannot do something yet names it in info.missing. */
App.has = (feature) => !App.info?.missing?.includes(feature);
/* What only some hosts can do is named in info.can. */
App.can = (feature) => !!App.info?.can?.includes(feature);

App.save = async (patch) => {
  Object.assign(App.settings, patch);
  App.settings = await api.setSettings(patch);
};

(() => {
  const openPrompts = new Map();

  const NARROW = 1100;
  const TABBAR = 38;
  const PANELS_MIN = 330;
  const PANELS_MIN_STACKED = 250;
  const TERM_MIN = 90;
  /* Widths of the side bars: smallest, largest and the width when nothing was chosen. */
  const SIDEBAR = { min: 160, max: 480, default: 260, rail: 52 };
  const PANEL = { min: 280, max: 900, default: 380 };
  const SPLIT = { min: 0.25, max: 0.75, default: 0.5 };
  const TERM_DEFAULT = 260;
  /* Dragged this far below its smallest width, a side bar collapses. */
  const PAST = 60;
  const clamp = (v, { min, max }) => Math.min(max, Math.max(min, v));
  /* Which panel is in front when the window is too narrow for both. */
  let side = 'local';
  /* A local terminal has This PC where a server tab has the server panel. */
  App.localTab = () => !!Tabs.current()?.shell;
  /* This PC beside the server, below the terminal. */
  App.localMode = () => App.has('localPanel') && !!(App.settings.panelOpen && App.settings.localOpen) && !App.localTab();
  App.showsLocal = () => App.localMode() || (App.has('localPanel') && App.localTab() && !!App.settings.panelOpen);
  /* Without This PC a local terminal has no panel beside it. */
  const noSide = () => App.localTab() && !App.has('localPanel');
  App.relayout = () => applyLayout();
  App.status = () => Activity.status();
  /* Shows a folder of the server of the tab in front. */
  App.showFolder = async (path) => {
    if (!App.settings.panelOpen) await togglePanel();
    Files.open(path);
  };

  function applyLayout() {
    const s = App.settings;
    const root = document.documentElement.style;
    const sidebar = s.sidebarCollapsed ? SIDEBAR.rail : s.sidebarWidth;
    root.setProperty('--sidebar', `${sidebar}px`);
    const box = $('#app');
    box.classList.toggle('side-collapsed', !!s.sidebarCollapsed);
    /* A split with a server tab keeps the server's arrangement while its local side has the focus. */
    const full = App.has('localPanel') && App.localTab() && Tabs.mixedSplit() && !!(s.panelOpen && s.localOpen);
    const local = App.localMode() || full;
    const narrow = local && innerWidth < NARROW;
    box.classList.toggle('local', local);
    box.classList.toggle('localfull', full);
    box.classList.toggle('localtab', App.localTab());
    box.classList.toggle('narrow', narrow);
    /* In a narrow window the bar between the panels holds the two tabs instead. */
    const gutter = $('#gutter');
    if (narrow) { gutter.removeAttribute('tabindex'); gutter.removeAttribute('role'); }
    else { gutter.tabIndex = 0; gutter.setAttribute('role', 'separator'); gutter.setAttribute('aria-orientation', 'vertical'); gutter.setAttribute('aria-label', 'Width of the two file panels'); }
    box.classList.toggle('show-local', side === 'local');
    $('[data-act=local]').setAttribute('aria-pressed', String(!!s.localOpen));
    $('#tab-local').setAttribute('aria-pressed', String(side === 'local'));
    $('#tab-remote').setAttribute('aria-pressed', String(side === 'remote'));
    /*
     * The height of the terminal is worked out as if the activity panel were not there, so that
     * opening it never resizes a terminal. Where the panel cannot take room from the file
     * panels alone it lies over them instead.
     */
    const heightIn = (free) => Math.max(0, Math.min(s.termHeight, Math.max(free - (narrow ? PANELS_MIN_STACKED : PANELS_MIN), Math.min(TERM_MIN, free - 170))));
    const before = box.clientHeight + Activity.docked();
    const height = heightIn(before - TABBAR - 4);
    Activity.place(local && !narrow, TABBAR + 4 + height);
    const free = before - TABBAR - 4;
    const room = Math.max(free - (narrow ? PANELS_MIN_STACKED : PANELS_MIN), Math.min(TERM_MIN, free - 170));
    root.setProperty('--top', `${TABBAR + height}px`);
    box.classList.toggle('collapsed', local && height < 30);
    root.setProperty('--split-a', `${s.localSplit}fr`);
    root.setProperty('--split-b', `${1 - s.localSplit}fr`);
    /* The terminal always keeps a usable width. */
    const max = Math.max(PANEL.min, innerWidth - sidebar - 360);
    root.setProperty('--panel', `${Math.min(s.panelWidth, max)}px`);
    $('#app').classList.toggle('no-panel', !s.panelOpen || noSide());
    $('#btn-panel').setAttribute('aria-pressed', String(s.panelOpen && !noSide()));
    $('#btn-panel').disabled = noSide();
    const values = [['.splitter[data-side=left]', sidebar, SIDEBAR.rail, SIDEBAR.max], ['.splitter[data-side=right]', Math.min(s.panelWidth, max), PANEL.min, PANEL.max],
      ['#gutter', Math.round(s.localSplit * 100), SPLIT.min * 100, SPLIT.max * 100], ['#hsplit', height, 0, Math.max(0, room)]];
    for (const [selector, now, min, most] of values) {
      const bar = $(selector);
      bar.setAttribute('aria-valuenow', String(Math.round(now)));
      bar.setAttribute('aria-valuemin', String(min));
      bar.setAttribute('aria-valuemax', String(Math.round(most)));
    }
    /* The middle of the window ends where a panel lying over it begins, so that its foot is seen. */
    const over = $('#activity');
    const cover = !over.hidden && over.classList.contains('float') ? $('#center').getBoundingClientRect().bottom - over.getBoundingClientRect().top : 0;
    $('#empty').style.bottom = cover > 0 ? `${Math.ceil(cover)}px` : '';
    App.syncTransfer();
  }

  /* With This PC open, each toolbar has one button that sends its selection across. */
  let listsReady = false;
  const setIcon = (button, name) => {
    if (button.firstElementChild?.dataset.name !== name) button.firstElementChild.replaceWith(icon(name));
  };
  App.syncTransfer = () => {
    if (!listsReady) return;
    /* Delete, like the key, needs something chosen. */
    $('[data-act=delete]').disabled = !Files.ready() || !Files.selectedNames().length;
    const other = Local.away();
    $('[data-local=delete]').disabled = !!other || !Local.selectedNames().length;
    const local = App.localMode();
    const download = $('[data-act=download]');
    const upload = $('[data-local=upload]');
    $('[data-act=upload]').hidden = local;
    setIcon(download, local ? 'arrow-left' : 'download');
    download.classList.toggle('labelled', local);
    $('.tool-label', download).hidden = !local;
    const remote = Files.current()?.path;
    /* With another server on the left, the two arrows copy, and say to which. */
    const right = other ? Panel.clean(Tabs.current()?.title) : '';
    $('.tool-label', upload).textContent = other ? `Copy to ${right}` : 'Upload';
    upload.setAttribute('aria-label', other ? `Copy to ${right}` : 'Upload');
    $('.tool-label', download).textContent = other ? `Copy to ${Panel.clean(other.title)}` : 'Download';
    download.setAttribute('aria-label', other ? `Copy to ${Panel.clean(other.title)}` : 'Download');
    $('[data-act=upload]').title = remote ? `Upload files or folders to ${Panel.clean(remote)}` : 'Upload files or folders';
    if (!local) {
      download.title = 'Download selected';
      download.disabled = !Files.ready();
      return Panel.fitAll();
    }
    const set = (button, why, what) => {
      button.disabled = !!why;
      button.title = why || what;
    };
    const connected = Files.ready() ? '' : 'Connect to a server first';
    if (other) {
      set(upload, connected || (Local.selectedNames().length ? '' : `Select files or folders on ${Panel.clean(other.title)} to copy them`),
        `Copy to ${right}: ${Panel.clean(remote || '')}`);
      set(download, connected || (other.path ? '' : `Open a folder on ${Panel.clean(other.title)} first`) ||
        (Files.selectedNames().length ? '' : `Select files or folders on ${right} to copy them`),
      `Copy to ${Panel.clean(other.title)}: ${Panel.clean(other.path || '')}`);
      return Panel.fitAll();
    }
    set(upload, connected || (Local.selectedNames().length ? '' : 'Select files or folders on This PC to upload them'),
      `Upload to ${Panel.clean(remote || '')}`);
    set(download, connected || (Local.currentPath() ? '' : 'Open a folder on This PC first') ||
      (Files.selectedNames().length ? '' : 'Select files or folders on the server to download them'),
    `Download to ${Panel.clean(Local.currentPath() || '')}`);
    return Panel.fitAll();
  };

  async function togglePanel() {
    if (noSide()) return;
    await App.save({ panelOpen: !App.settings.panelOpen });
    applyLayout();
    if (App.settings.panelOpen) { Files.ensureLoaded(); Local.show(Tabs.current()); }
    else Tabs.current()?.term.focus();
  }
  App.togglePanel = togglePanel;

  async function toggleSidebar() {
    const collapsed = !App.settings.sidebarCollapsed;
    const inside = $('#sidebar').contains(document.activeElement);
    await App.save({ sidebarCollapsed: collapsed });
    applyLayout();
    /* The focused button may just have been hidden. */
    if (inside) (collapsed ? $('#btn-expand') : $('#btn-collapse')).focus();
  }

  App.toggleLocal = async () => {
    await App.save({ localOpen: !App.settings.localOpen });
    applyLayout();
    Local.show(Tabs.current());
  };

  App.expandTerminal = async () => {
    if (!App.localMode() || App.settings.termHeight >= 80) return;
    await App.save({ termHeight: TERM_DEFAULT });
    applyLayout();
  };

  function showSide(next) {
    side = next;
    applyLayout();
  }

  App.textSize = (step) => fontSize(step);
  App.forgetUpdate = () => Update.forget();
  function fontSize(step) {
    const size = Math.min(28, Math.max(9, App.settings.fontSize + step));
    App.save({ fontSize: size });
    Tabs.setFontSize(size);
  }

  /*
   * "Update available" in the strip opens a small panel with what can be done. Nothing is
   * installed without a click.
   */
  const Update = (() => {
    let update = null;
    let busy = false;
    const bar = () => $('#updatebar');
    const link = () => $('#strip-update');
    const close = () => {
      if (bar().hidden) return;
      const inside = bar().contains(document.activeElement);
      bar().hidden = true;
      link().setAttribute('aria-expanded', 'false');
      if (inside && !link().hidden) link().focus();
    };
    const hide = () => { close(); link().hidden = true; };
    const open = () => {
      bar().style.bottom = `${$('#strip').offsetHeight + ($('#activity').offsetHeight || 0) + 8}px`;
      bar().hidden = false;
      link().setAttribute('aria-expanded', 'true');
      $('button.primary', bar())?.focus();
    };

    function notes() {
      modal({
        title: `What's new in ${BRAND.name} ${update.version}`,
        wide: true,
        cancelValue: true,
        body: [el('pre', { class: 'notes', text: update.notes || 'This release has no notes.' })],
        buttons: [{ label: 'Close', value: true, primary: true }],
      });
    }

    const say = (text) => {
      const line = bar().querySelector('span');
      if (line) line.textContent = text;
    };
    const message = () => `${BRAND.name} ${update.version} is available`;

    async function install() {
      const buttons = bar().querySelectorAll('button');
      const working = (on) => { busy = on; for (const b of buttons) b.disabled = on; };
      working(true);
      try {
        const result = await api.installUpdate();
        if (result === 'opened') hide();
      } catch (e) {
        toast(e.message);
      } finally {
        working(false);
        if (update) { say(message()); link().textContent = 'Update available'; }
      }
    }

    function show(next) {
      update = next;
      const button = (text, onclick, extra = {}) => el('button', { type: 'button', text, onclick, ...extra });
      bar().replaceChildren(el('span', { role: 'status', text: message() }),
        button("What's new", notes),
        button('Update', install, { class: 'primary', title: update.installable ? 'Download, check and install it' : 'Open the download page in your browser' }),
        button('Later', hide),
        button('Skip this version', () => { guard(api.skipUpdate()); hide(); }));
      link().textContent = 'Update available';
      link().title = message();
      link().hidden = false;
    }

    /* The release channel changed, so what was found no longer counts. Not while downloading. */
    const forget = () => { if (!busy) hide(); };

    const progress = (percent) => {
      if (!update) return;
      say(`Downloading ${BRAND.name} ${update.version}: ${percent}%`);
      link().textContent = `Downloading update: ${percent}%`;
    };

    function init() {
      link().addEventListener('click', () => (bar().hidden ? open() : close()));
      bar().addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
      addEventListener('mousedown', (e) => { if (!e.target.closest('#updatebar, #strip-update, dialog, #toasts')) close(); }, true);
    }

    return { init, show, progress, forget };
  })();

  /* The "+" beside the tabs: the shells of this computer, and a new server. */
  async function newMenu(anchor) {
    const found = await api.localShells().catch((e) => { toast(e.message); return { shells: [], default: null }; });
    const box = anchor.getBoundingClientRect();
    const pinned = App.settings.pinLocal;
    popupMenu(box.left, box.bottom + 4, [
      ...found.shells.map((s) => ({ label: s.name, icon: Systems.badge(Systems.here(s)), key: s.id === found.default ? 'Ctrl+Shift+T' : '', run: () => Tabs.openLocal(s.id) })),
      ...(found.shells.length ? [null] : []),
      { label: 'Add server…', run: () => Sidebar.edit(null) },
      { label: pinned ? 'Unpin This PC from the sidebar' : 'Pin This PC to the sidebar', run: () => guard(App.pinLocal(!pinned)) },
    ], { from: anchor });
    $('#menu button')?.focus();
  }

  App.pinLocal = async (pinLocal) => {
    await App.save({ pinLocal });
    Sidebar.render();
  };

  /* Questions from the connection: sign-in, host keys, overwrite. */
  const fileFacts = (title, f) => el('div', { class: 'facts' }, el('strong', { text: title }),
    el('span', { text: formatSize(f.size) }), el('span', { text: formatDate(f.mtime) }));

  function showPrompt({ id, tabId, kind, data }) {
    /* A question about an edited file can outlive its tab. */
    if (tabId) {
      if (!Tabs.get(tabId)) return api.promptReply(id, null);
      Tabs.activate(tabId);
    }
    const target = `${data.username ? `${data.username}@` : ''}${data.host}:${data.port}`;
    const line = (text, cls) => el('p', { class: cls, text });
    const secret = () => el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
    const labelled = (label, control) => el('label', {}, el('span', { text: label }), control);
    const remember = el('input', { type: 'checkbox' });
    const rememberRow = (what) => (data.canRemember ? el('label', { class: 'check' }, remember, el('span', { text: `Remember this ${what}` })) : null);
    const cancelOk = (ok) => [{ label: 'Cancel', value: false }, { label: ok, value: true, primary: true }];
    let spec;
    let answer;

    if (kind === 'username') {
      const input = el('input', { type: 'text', spellcheck: 'false' });
      spec = { title: `User name for ${data.name}`, body: [line(target, 'hint'), labelled('User name', input)], buttons: cancelOk('Continue') };
      answer = (v) => (v && input.value.trim() ? { value: input.value.trim() } : null);
    } else if (kind === 'password' || kind === 'passphrase') {
      const input = secret();
      const word = kind === 'password' ? 'password' : 'passphrase';
      spec = {
        title: kind === 'password' ? `Password for ${data.name}` : `Passphrase for ${data.keyName}`,
        body: [
          line(target, 'hint'),
          data.failed ? line(`⚠ ${kind === 'password' ? 'Authentication failed. Check the password and try again.' : 'Wrong passphrase. Try again.'}`, 'form-error') : null,
          labelled(word[0].toUpperCase() + word.slice(1), secretField(input)),
          rememberRow(word),
        ],
        buttons: cancelOk('Sign in'),
      };
      answer = (v) => (v ? { value: input.value, remember: remember.checked } : null);
    } else if (kind === 'keyboard') {
      const inputs = data.prompts.map((p) => (p.echo ? el('input', { type: 'text', autocomplete: 'off' }) : secret()));
      /* Everything the server wrote stands in one box that says so. */
      spec = {
        title: `Sign in to ${data.name}`,
        body: [line(target, 'hint'), el('div', { class: 'from-server' },
          el('p', { class: 'hint', text: 'Message from the server' }),
          data.title ? line(data.title, 'strong server-text') : null,
          data.instructions ? line(data.instructions, 'server-text') : null,
          data.prompts.map((p, i) => labelled(p.prompt, p.echo ? inputs[i] : secretField(inputs[i]))))],
        buttons: cancelOk('Continue'),
      };
      answer = (v) => (v ? inputs.map((i) => i.value) : null);
    } else if (kind === 'hostkey') {
      spec = {
        title: 'Trust this server?',
        wide: true,
        body: [
          line(`This is the first connection to ${data.host}:${data.port}. Compare the fingerprint with one from the server administrator.`),
          el('div', { class: 'fingerprint' }, el('span', { text: data.type }), el('code', { text: data.fingerprint })),
        ],
        buttons: [{ label: 'Cancel', value: false }, { label: 'Trust', value: true, primary: true }],
        focus: null,
      };
      answer = (v) => v === true;
    } else if (kind === 'hostkey-changed') {
      spec = {
        title: '⚠ The host key has changed',
        tone: 'alarm',
        /* Enter must never remove the saved key. */
        focus: 'primary',
        wide: true,
        body: [
          line(`The connection to ${data.host}:${data.port} was refused. Someone may be intercepting it, or the server was reinstalled. Check with the administrator before going on.`),
          el('div', { class: 'fingerprint' }, el('span', { text: `Saved ${data.oldType}` }), el('code', { text: data.oldFingerprint })),
          el('div', { class: 'fingerprint' }, el('span', { text: `Received ${data.type}` }), el('code', { text: data.fingerprint })),
          line('Only if the change is expected: remove the saved key, then press Reconnect.', 'hint'),
        ],
        buttons: [{ label: 'Remove saved key', value: true, danger: true }, { label: 'Close', value: false, primary: true }],
      };
      answer = (v) => ({ remove: v === true });
    } else if (kind === 'wsl-install') {
      spec = {
        title: 'Install openssh-server?',
        wide: true,
        focus: null,
        body: [
          line(`The terminal and files of "${data.distro}" need the package openssh-server, which is not installed there.`),
          line('It is installed with apt-get inside the distribution, which needs an internet connection.'),
          line('The ssh service is switched off again afterwards, only if it was not there before, so no network port stays open.'),
        ],
        buttons: cancelOk('Install'),
      };
      answer = (v) => v === true;
    } else if (kind === 'conflict') {
      const all = el('input', { type: 'checkbox' });
      spec = {
        title: 'File already exists',
        wide: true,
        body: [line(Panel.clean(data.name), 'strong'), line(Panel.clean(data.path), 'hint'),
          data.info ? el('div', { class: 'compare' }, fileFacts('New file', data.info.source), fileFacts('Existing file', data.info.target)) : null,
          el('label', { class: 'check' }, all, el('span', { text: 'Apply to all' }))],
        buttons: [{ label: 'Cancel transfer', value: false }, { label: 'Skip', value: 'skip', primary: true }, { label: 'Overwrite', value: 'overwrite', danger: true }],
      };
      answer = (v) => (v ? { action: v, all: all.checked } : null);
    } else if (kind === 'links') {
      const rest = data.count - data.examples.length;
      spec = {
        title: 'Links to files in the folder',
        wide: true,
        focus: 'primary',
        /* Esc cancels the whole transfer. */
        cancelValue: null,
        body: [
          line(`The folders to ${data.dir === 'up' ? 'upload' : 'download'} hold ${data.count} link${data.count === 1 ? '' : 's'} to files. A link can point to a file outside these folders.`),
          el('ul', { class: 'names' }, data.examples.map((x) => el('li', { text: Panel.clean(`${x.path} → ${x.target}`) }))),
          rest > 0 ? line(`…and ${rest} more.`, 'hint') : null,
          line('Press Esc to cancel the transfer.', 'hint'),
        ],
        buttons: [{ label: 'Copy what they point to', value: 'follow' }, { label: 'Skip links', value: 'skip', primary: true }],
      };
      answer = (v) => v || null;
    } else if (kind === 'network-key') {
      spec = {
        title: 'Open a key file on another computer?',
        wide: true,
        /* Enter must not contact that computer. */
        focus: 'primary',
        body: [
          line(`The key file for "${data.name}" is on the computer "${data.computer}".`),
          line(data.path, 'hint'),
          line('Windows may send your sign-in to that computer. Go on only if you trust it.'),
        ],
        buttons: [{ label: 'Open key file', value: true, danger: true }, { label: 'Cancel', value: false, primary: true }],
      };
      answer = (v) => v === true;
    } else if (kind === 'edit-conflict') {
      spec = {
        title: data.deleted ? 'The file is no longer on the server' : 'The file was changed on the server',
        wide: true,
        focus: 'primary',
        body: [line(Panel.clean(data.name), 'strong'), line(Panel.clean(data.path), 'hint'),
          data.server ? el('div', { class: 'compare' }, fileFacts('Server version now', data.server)) : null,
          line(data.deleted ? 'It was removed or renamed after you opened it.' : 'Someone or something changed it after you opened it. Overwriting replaces those changes.')],
        buttons: [{ label: 'Keep server version', value: 'keep', primary: true }, { label: 'Save as copy', value: 'copy' }, { label: 'Overwrite', value: 'overwrite', danger: true }],
      };
      answer = (v) => v || null;
    } else if (kind === 'edit-empty') {
      spec = {
        title: 'Upload an empty file?',
        wide: true,
        focus: null,
        body: [line(Panel.clean(data.name), 'strong'), line(Panel.clean(data.path), 'hint'), line('The saved file is empty, but the file on the server is not.')],
        buttons: [{ label: 'Do not upload', value: false }, { label: 'Upload empty file', value: true, danger: true }],
      };
      answer = (v) => v === true;
    } else if (kind === 'edit-open') {
      const why = [data.large ? `it is large (${formatSize(data.size)})` : '', data.binary ? 'it does not look like a text file' : ''].filter(Boolean).join(' and ');
      spec = { title: 'Edit this file?', focus: null, body: [line(data.name, 'strong'), line(`Please confirm: ${why}.`)], buttons: cancelOk('Edit') };
      answer = (v) => v === true;
    } else return api.promptReply(id, null);

    const box = modal({ cancelValue: false, ...spec });
    openPrompts.set(id, box);
    return box.promise.then((value) => {
      if (!openPrompts.delete(id)) return;
      api.promptReply(id, answer(value));
    });
  }

  function cancelPrompt(id) {
    const box = openPrompts.get(id);
    if (!box) return;
    openPrompts.delete(id);
    box.close(false);
  }

  /* Ctrl+K searches the servers. In the terminal it stays the shell's own key. */
  async function findServer() {
    if (App.settings.sidebarCollapsed) await toggleSidebar();
    $('#search').focus();
    $('#search').select();
  }

  /* Until there is a Settings page, its button shows About. */
  const openSettings = () => Settings.show();

  /* The digit row only, with Alt alone: AltGr and the number pad type characters. */
  function tabNumber(e) {
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (!digit || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.getModifierState('AltGraph')) return false;
    if (App.settings.altTabs === false || document.querySelector('dialog')) return false;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) Tabs.jump(Number(digit[1]));
    return true;
  }

  function shortcuts(e) {
    if (tabNumber(e)) return;
    if (!e.ctrlKey || e.altKey || e.metaKey || document.querySelector('dialog')) return;
    if (e.code === 'Comma' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) openSettings();
      return;
    }
    if (e.code === 'KeyK' && !e.shiftKey && !document.activeElement?.closest('.term-pane')) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) findServer();
      return;
    }
    if (e.code === 'KeyL' && !e.shiftKey && !document.activeElement?.closest('.term-pane') && App.settings.panelOpen) {
      e.preventDefault();
      e.stopPropagation();
      if (noSide()) return;
      if (App.localTab() || (App.localMode() && document.activeElement?.closest('#localpanel'))) Local.editPath();
      else Files.editPath();
      return;
    }
    const run = e.code === 'Tab' ? () => Tabs.cycle(e.shiftKey ? -1 : 1) : e.shiftKey && {
      KeyD: () => Tabs.splitMenu(),
      KeyO: Tabs.focusOther,
      PageUp: () => Tabs.shift(-1),
      PageDown: () => Tabs.shift(1),
      KeyT: () => Tabs.openLocal(),
      KeyW: () => { const t = Tabs.current(); if (t) Tabs.close(t.id); },
      KeyF: Tabs.openFind,
      KeyE: togglePanel,
      KeyB: toggleSidebar,
      KeyC: document.activeElement?.closest('.term-pane') ? Tabs.copySelection : null,
      KeyV: document.activeElement?.closest('.term-pane') ? Tabs.pasteClipboard : null,
    }[e.code];
    if (!run) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) run();
  }

  /*
   * One bar. start() is called on press and returns { move(event), end() }; keys are the
   * arrow keys with the step they stand for; reset() is the double click.
   */
  function splitter(bar, { axis: way = 'col', enabled = () => true, start, keys, reset }) {
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target !== bar || !enabled()) return;
      /* No text selection and no rubber band in the list beside the bar. */
      e.preventDefault();
      const axis = typeof way === 'function' ? way() : way;
      const drag = start();
      const begin = axis === 'col' ? e.clientX : e.clientY;
      let moved = false;
      bar.setPointerCapture(e.pointerId);
      document.body.classList.add(`resizing-${axis}`);
      const move = (ev) => {
        /* A press with a little shake is still a click, and two of them a double click. */
        if (!moved && Math.abs((axis === 'col' ? ev.clientX : ev.clientY) - begin) < 3) return;
        moved = true;
        drag.move(ev);
        applyLayout();
      };
      const done = () => {
        bar.removeEventListener('pointermove', move);
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.removeEventListener(type, done);
        document.body.classList.remove(`resizing-${axis}`);
        if (moved) drag.end();
      };
      bar.addEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) bar.addEventListener(type, done);
    });
    bar.addEventListener('dblclick', (e) => { if (e.target === bar && enabled()) reset(); });
    bar.addEventListener('keydown', (e) => {
      const step = keys[e.key];
      if (!step || e.ctrlKey || e.altKey || e.metaKey || !enabled()) return;
      e.preventDefault();
      step(e.shiftKey ? 5 : 1);
    });
  }

  App.splitter = splitter;

  const set = async (patch) => {
    await App.save(patch);
    applyLayout();
  };

  function splitters() {
    const left = $('.splitter[data-side=left]');
    const right = $('.splitter[data-side=right]');
    splitter(left, {
      start: () => {
        const width = App.settings.sidebarWidth;
        return {
          move: (e) => {
            const collapsed = e.clientX < SIDEBAR.min - PAST;
            App.settings.sidebarCollapsed = collapsed;
            /* Collapsing keeps the width it had before this drag. */
            App.settings.sidebarWidth = collapsed ? width : clamp(e.clientX, SIDEBAR);
          },
          end: () => App.save({ sidebarWidth: App.settings.sidebarWidth, sidebarCollapsed: !!App.settings.sidebarCollapsed }),
        };
      },
      keys: Object.fromEntries([['ArrowLeft', -10], ['ArrowRight', 10]].map(([key, by]) => [key, (times) => {
        if (App.settings.sidebarCollapsed) return by > 0 ? set({ sidebarCollapsed: false }) : undefined;
        return set({ sidebarWidth: clamp(App.settings.sidebarWidth + by * times, SIDEBAR) });
      }])),
      reset: () => set({ sidebarWidth: SIDEBAR.default, sidebarCollapsed: false }),
    });

    splitter(right, {
      start: () => {
        const width = App.settings.panelWidth;
        let collapse = false;
        return {
          move: (e) => {
            const wanted = innerWidth - e.clientX;
            collapse = wanted < PANEL.min - PAST;
            App.settings.panelWidth = collapse ? width : clamp(wanted, PANEL);
            for (const p of [$('#panel'), $('#localpanel')]) p.classList.toggle('will-collapse', collapse);
          },
          end: () => {
            for (const p of [$('#panel'), $('#localpanel')]) p.classList.remove('will-collapse');
            App.save({ panelWidth: App.settings.panelWidth });
            if (collapse) togglePanel();
          },
        };
      },
      keys: Object.fromEntries([['ArrowLeft', 10], ['ArrowRight', -10]].map(([key, by]) => [key, (times) => set({ panelWidth: clamp(App.settings.panelWidth + by * times, PANEL) })])),
      reset: () => set({ panelWidth: PANEL.default }),
    });

    splitter($('#gutter'), {
      enabled: () => !$('#app').classList.contains('narrow'),
      start: () => ({
        move: (e) => {
          const from = $('#localpanel').getBoundingClientRect().left;
          const to = $('#panel').getBoundingClientRect().right;
          App.settings.localSplit = clamp((e.clientX - from) / (to - from), SPLIT);
        },
        end: () => App.save({ localSplit: App.settings.localSplit }),
      }),
      keys: Object.fromEntries([['ArrowLeft', -0.02], ['ArrowRight', 0.02]].map(([key, by]) => [key, (times) => set({ localSplit: clamp(App.settings.localSplit + by * times, SPLIT) })])),
      reset: () => set({ localSplit: SPLIT.default }),
    });

    const tallest = () => $('#app').clientHeight + Activity.docked() - TABBAR - 4 - PANELS_MIN;
    const taller = (by) => (times) => set({ termHeight: Math.round(Math.max(0, Math.min(tallest(), App.settings.termHeight + by * times))) });
    splitter($('#hsplit'), {
      axis: 'row',
      start: () => ({
        move: (e) => {
          const height = e.clientY - $('#app').getBoundingClientRect().top - TABBAR;
          /* Close to the top snaps shut. */
          App.settings.termHeight = height < 40 ? 0 : Math.round(Math.min(height, tallest()));
        },
        end: () => App.save({ termHeight: App.settings.termHeight }),
      }),
      keys: { ArrowUp: taller(-10), ArrowLeft: taller(-10), ArrowDown: taller(10), ArrowRight: taller(10) },
      reset: () => set({ termHeight: TERM_DEFAULT }),
    });
    for (const [bar, text] of [[left, 'Sidebar width'], [right, 'File panel width'], [$('#gutter'), 'Width of the two file panels'], [$('#hsplit'), 'Terminal height']]) {
      bar.title = `${text}: drag, or use the arrow keys; double-click for the default`;
      bar.setAttribute('aria-description', bar.title);
    }
  }

  async function start() {
    api.onStatus(Tabs.setStatus);
    /* Only a program that can ask a server which system it runs says this. */
    api.onSystem?.(({ serverId, kind, name }) => {
      if (!Systems.found(serverId, kind, name)) return;
      Sidebar.render();
      Tabs.render();
      Tabs.renderEmpty();
      Files.renderHead();
    });
    api.onData(Tabs.data);
    api.onTransfers(Transfers.update);
    api.onPrompt(showPrompt);
    api.onPromptCancel(cancelPrompt);
    api.onNotice((message) => toast(message));
    api.onUpdate(Update.show);
    api.onUpdateProgress(Update.progress);
    App.info = await api.info();
    App.settings = App.info.settings;
    for (const feature of App.info.missing || []) document.documentElement.classList.add(`no-${feature}`);
    for (const button of document.querySelectorAll('[data-icon]')) button.prepend(icon(button.dataset.icon));
    /* The count stands before its arrow. */
    $('#btn-tabs').append($('#btn-tabs .icon-svg'));
    document.title = BRAND.name;
    $('#brand-name').textContent = BRAND.name;
    Activity.init();
    Update.init();
    applyLayout();
    Files.init();
    Local.init();
    listsReady = true;
    App.syncTransfer();
    Transfers.init();
    Tabs.init();
    splitters();
    addEventListener('resize', applyLayout);
    /* The activity panel changes the height that is left. */
    new ResizeObserver(applyLayout).observe($('#app'));
    $('#tab-local').addEventListener('click', () => showSide('local'));
    $('#tab-remote').addEventListener('click', () => showSide('remote'));
    addEventListener('keydown', shortcuts, true);
    addEventListener('focus', () => Local.refreshOnFocus());
    /* A file dropped outside the file panel must not replace the page. */
    for (const type of ['dragover', 'drop']) {
      addEventListener(type, (e) => {
        if (e.target.closest?.('#panel, #localpanel')) return;
        e.preventDefault();
        if (type === 'dragover') e.dataTransfer.dropEffect = 'none';
      });
    }
    Sidebar.init();
    $('#btn-add').addEventListener('click', () => Sidebar.edit(null));
    $('#btn-new').addEventListener('click', (e) => newMenu(e.currentTarget));
    $('#btn-folder').addEventListener('click', () => Sidebar.newGroup());
    $('#btn-import').addEventListener('click', (e) => Sidebar.importMenu(e.currentTarget));
    $('#btn-settings').addEventListener('click', openSettings);
    $('#btn-panel').addEventListener('click', togglePanel);
    $('#btn-collapse').addEventListener('click', toggleSidebar);
    $('#btn-expand').addEventListener('click', toggleSidebar);
    $('#btn-find').addEventListener('click', Tabs.openFind);
    $('#btn-smaller').addEventListener('click', () => fontSize(-1));
    $('#btn-larger').addEventListener('click', () => fontSize(1));
    $('#find-next').addEventListener('click', () => Tabs.find(false));
    $('#find-prev').addEventListener('click', () => Tabs.find(true));
    $('#find-close').addEventListener('click', Tabs.closeFind);
    $('#find-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); Tabs.find(e.shiftKey); }
      if (e.key === 'Escape') Tabs.closeFind();
    });
    Files.show(null);
    Local.show(null);
    await Sidebar.reload();
    api.startupUsable();
    guard(Reopen.init());
    App.secretsReady = api.secretsAvailable().then((available) => { App.info.secretsAvailable = available; }).catch((e) => toast(e.message));
    if (App.has('editing')) Editing.init().catch((e) => toast(e.message));
    for (const message of App.info.notices) toast(message);
    if (App.info.oldDermagaOffer) Sidebar.offerImport();
  }

  start().catch((e) => toast(e.message));
})();
