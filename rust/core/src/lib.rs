// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What the program does without a window, so that it can be tested alone.

pub mod api;
pub mod conpty;
pub mod cwd;
pub mod exchange;
pub mod files;
pub mod flow;
pub mod hostkeys;
pub mod importers;
pub mod js;
pub mod local;
pub mod natural;
pub mod oldimport;
pub mod paths;
pub mod ptree;
pub mod report;
pub mod secrets;
pub mod session;
pub mod sftp;
pub mod shells;
pub mod ssh;
pub mod store;

pub type Result<T> = std::result::Result<T, String>;
