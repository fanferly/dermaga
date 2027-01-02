// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What the program does without a window, so that it can be tested alone.

pub mod alerts;
pub mod api;
pub mod bulk;
pub mod conpty;
pub mod cwd;
pub mod disk;
pub mod edit;
pub mod editors;
pub mod exchange;
pub mod exec;
pub mod files;
pub mod flow;
pub mod hostkeys;
pub mod importers;
pub mod js;
pub mod local;
pub mod localfs;
pub mod natural;
pub mod oldimport;
pub mod paths;
pub mod pipeline;
pub mod ptree;
pub mod remoteops;
pub mod report;
pub mod secrets;
pub mod server;
pub mod session;
pub mod sftp;
pub mod shells;
pub mod ssh;
pub mod store;
pub mod system;
pub mod transfers;

pub type Result<T> = std::result::Result<T, String>;
