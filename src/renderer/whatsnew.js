// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* What About shows under "What's new": the list of RELEASE_NOTES.md, without the marks. */
const WHATS_NEW = [
  'Split terminal: two panes, side by side or stacked, each with its own session.',
  'Tabs: group colour line, tabs with the same name told apart, drag or keyboard reordering, a searchable tab list, a context menu and a mark for new output.',
  'Find says how many matches there are.',
  'Strip at the bottom with a panel for transfers, edited files and messages. It replaces the separate bars.',
  'Transfers: pause and resume, time left, filters, retry or cancel all, choose how many run at once, and a notification when a long one ends in the background.',
  'Settings (Ctrl+,): terminal, files and editor, transfers, trusted host keys, updates and About.',
  'Export all servers or only the ticked ones.',
  'Server list: colored groups, selection of several servers, dragging, favorites and a new server form with connection test and folder browsing.',
  'File panels: choose, sort and size columns; bookmarks and recent folders; Properties with folder size and SHA-256.',
  'Delete and permissions run with a count, Cancel and a report, including everything inside a folder.',
  'Transfers keep file dates.',
  'The icon has no background now.',
];
if (typeof module !== 'undefined') module.exports = { WHATS_NEW };
