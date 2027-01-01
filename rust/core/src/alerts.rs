// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! When to tell the person that transfers have ended, and in which words, as
//! `src/core/notify.js`. Only names of files and of the server are ever shown.

use serde_json::Value;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// A batch shorter than this needs no notification.
pub const LONG: Duration = Duration::from_secs(30);
const MAX_NAME: usize = 80;

/* No controls and nothing that turns text round. */
fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn plain(text: &str) -> String {
    let chars: Vec<char> = text.chars().map(|c| if unsafe_char(c) { '\u{fffd}' } else { c }).collect();
    if chars.len() > MAX_NAME {
        format!("{}…", chars[..MAX_NAME - 1].iter().collect::<String>())
    } else {
        chars.into_iter().collect()
    }
}

/// `(title, body)`. Many Linux desktops read the body as markup.
pub fn text(done: &[String], failed: &[String], server: &str, markup: bool) -> (String, String) {
    let total = done.len() + failed.len();
    let one = total == 1;
    let title = if failed.is_empty() {
        if one {
            "Transfer finished"
        } else {
            "Transfers finished"
        }
    } else if done.is_empty() {
        if one {
            "Transfer failed"
        } else {
            "Transfers failed"
        }
    } else {
        "Transfers finished with errors"
    };
    let what = if one {
        plain(done.iter().chain(failed).next().map_or("", String::as_str))
    } else if !failed.is_empty() && !done.is_empty() {
        format!("{} of {total} files failed", failed.len())
    } else {
        format!("{total} files")
    };
    let mut body = format!("{what} — {}", plain(server));
    if markup {
        body = body.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    }
    (title.into(), body)
}

/* When the batch began, and each job of it with its state. */
type Batch = (Instant, BTreeMap<u64, (String, bool)>);

/// Follows the batches of one queue: from the moment it has work until it has none.
#[derive(Default)]
pub struct Watch {
    batch: Option<Batch>,
}

impl Watch {
    /// The names done and failed, once a batch that took at least `long` has ended.
    pub fn update(&mut self, jobs: &[Value], busy: bool, long: Duration) -> Option<(Vec<String>, Vec<String>)> {
        if self.batch.is_none() && !busy && jobs.is_empty() {
            return None;
        }
        let (_, over) = self.batch.get_or_insert_with(|| (Instant::now(), BTreeMap::new()));
        for job in jobs {
            let id = job["id"].as_u64().unwrap_or(0);
            let name = || job["name"].as_str().unwrap_or("").to_string();
            match job["state"].as_str() {
                Some("done") => over.insert(id, (name(), true)),
                Some("failed" | "incomplete") => over.insert(id, (name(), false)),
                /* Taken up again. */
                _ => over.remove(&id),
            };
        }
        if busy {
            return None;
        }
        let (since, over) = self.batch.take()?;
        if over.is_empty() || since.elapsed() < long {
            return None;
        }
        let names = |ok: bool| over.values().filter(|j| j.1 == ok).map(|j| j.0.clone()).collect();
        Some((names(true), names(false)))
    }
}
