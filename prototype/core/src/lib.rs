// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What the prototype does without a window, so that it can be tested alone.

pub mod flow;
pub mod knownhosts;
pub mod local;
pub mod report;
pub mod sftp;
pub mod ssh;
pub mod transfer;
pub mod validate;

pub type Result<T> = std::result::Result<T, String>;
