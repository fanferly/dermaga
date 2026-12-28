// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/* Backpressure between a session and the terminal in the window, in unprocessed bytes. */
module.exports = { HIGH_WATER: 1024 * 1024, LOW_WATER: 256 * 1024 };
