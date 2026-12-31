// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What the program does without a window, so that it can be tested alone.

pub mod files;
pub mod api;
pub mod exchange;
pub mod flow;
pub mod hostkeys;
pub mod importers;
pub mod js;
pub mod oldimport;
pub mod paths;
pub mod report;
pub mod secrets;
pub mod store;

pub type Result<T> = std::result::Result<T, String>;
