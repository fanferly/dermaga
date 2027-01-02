// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! When to tell the person that transfers have ended, and in which words, as
//! `src/core/notify.js`. Only names of files and of the server are ever shown.

use serde_json::Value;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// At most one notification in this time; what ends meanwhile is told together.
const GAP: Duration = Duration::from_secs(5);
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

/// Follows the batches of one queue: from the moment it has work until it has none.
#[derive(Default)]
pub struct Watch {
    /* Each job of the batch that has ended, with its state. */
    batch: Option<BTreeMap<u64, (String, bool)>>,
}

impl Watch {
    /// The names done and failed, once a batch has ended.
    pub fn update(&mut self, jobs: &[Value], busy: bool) -> Option<(Vec<String>, Vec<String>)> {
        if self.batch.is_none() && !busy && jobs.is_empty() {
            return None;
        }
        let over = self.batch.get_or_insert_default();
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
        let over = self.batch.take().filter(|o| !o.is_empty())?;
        let names = |ok: bool| over.values().filter(|j| j.1 == ok).map(|j| j.0.clone()).collect();
        Some((names(true), names(false)))
    }
}

/// What waits to be said, so that notifications do not follow each other closely.
#[derive(Default)]
pub struct Pace {
    done: Vec<String>,
    failed: Vec<String>,
    servers: Vec<String>,
    sent: Option<Instant>,
    waiting: bool,
}

impl Pace {
    /// Keeps the names; gives how long to wait before `take`, unless somebody already does.
    pub fn add(&mut self, done: &[String], failed: &[String], server: &str) -> Option<Duration> {
        self.done.extend_from_slice(done);
        self.failed.extend_from_slice(failed);
        if !self.servers.iter().any(|s| s == server) {
            self.servers.push(server.into());
        }
        if std::mem::replace(&mut self.waiting, true) {
            return None;
        }
        Some(self.sent.map_or(Duration::ZERO, |at| GAP.saturating_sub(at.elapsed())))
    }

    /// Everything kept: done, failed, and the server or how many of them.
    pub fn take(&mut self) -> (Vec<String>, Vec<String>, String) {
        self.waiting = false;
        self.sent = Some(Instant::now());
        let servers = std::mem::take(&mut self.servers);
        let server = match servers.as_slice() {
            [one] => one.clone(),
            many => format!("{} servers", many.len()),
        };
        (std::mem::take(&mut self.done), std::mem::take(&mut self.failed), server)
    }
}

#[cfg(test)]
mod tests {
    use super::{Pace, GAP};
    use std::time::Duration;

    #[test]
    fn what_ends_close_together_is_told_once() {
        let mut pace = Pace::default();
        let names = |n: &str| vec![n.to_string()];
        assert_eq!(pace.add(&names("a"), &[], "web-01"), Some(Duration::ZERO));
        assert_eq!(pace.take(), (names("a"), vec![], "web-01".into()));
        let wait = pace.add(&names("b"), &[], "web-01").unwrap();
        assert!(wait > GAP / 2 && wait <= GAP, "{wait:?}");
        assert_eq!(pace.add(&[], &names("c"), "db-01"), None);
        assert_eq!(pace.take(), (names("b"), names("c"), "2 servers".into()));
    }
}
