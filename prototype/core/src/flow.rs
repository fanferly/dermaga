// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Terminal output on its way to the window: joined for a few milliseconds, and held back
//! while the window has not caught up.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;

pub const HIGH_WATER: usize = 1024 * 1024;
pub const LOW_WATER: usize = 256 * 1024;
const BATCH_TIME: Duration = Duration::from_millis(8);
const BATCH_MAX: usize = 64 * 1024;
/// The most a producer sends at once.
pub const PIECE: usize = 32 * 1024;

#[derive(Default)]
pub struct Flow {
    unacked: AtomicUsize,
    room: Notify,
}

impl Flow {
    /// The window has processed this many bytes.
    pub fn ack(&self, bytes: usize) {
        let _ = self.unacked.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| Some(n.saturating_sub(bytes)));
        self.room.notify_one();
    }

    pub fn unacked(&self) -> usize {
        self.unacked.load(Ordering::SeqCst)
    }

    async fn wait_room(&self) {
        if self.unacked() <= HIGH_WATER {
            return;
        }
        while self.unacked() >= LOW_WATER {
            self.room.notified().await;
        }
    }
}

/// Moves what arrives on `source` to `sink` until the source closes. A full source stops
/// its producer, so nothing piles up while the window is behind.
pub async fn pump(mut source: mpsc::Receiver<Vec<u8>>, flow: Arc<Flow>, mut sink: impl FnMut(Vec<u8>)) {
    let mut pending: Vec<u8> = Vec::new();
    loop {
        flow.wait_room().await;
        let Some(first) = source.recv().await else { return };
        pending.extend_from_slice(&first);
        let deadline = Instant::now() + BATCH_TIME;
        while pending.len() < BATCH_MAX {
            match tokio::time::timeout_at(deadline, source.recv()).await {
                Ok(Some(more)) => pending.extend_from_slice(&more),
                _ => break,
            }
        }
        let batch = std::mem::take(&mut pending);
        flow.unacked.fetch_add(batch.len(), Ordering::SeqCst);
        sink(batch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn holds_back_until_acknowledged() {
        let flow = Arc::new(Flow::default());
        let (tx, rx) = mpsc::channel(4);
        let got = Arc::new(Mutex::new(0usize));
        let (f, g) = (flow.clone(), got.clone());
        let task = tokio::spawn(pump(rx, f, move |b| *g.lock().unwrap() += b.len()));
        let producer = tokio::spawn(async move {
            for _ in 0..1000 {
                tx.send(vec![0; 32 * 1024]).await.unwrap();
            }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let held = *got.lock().unwrap();
        assert!(held > HIGH_WATER && held < HIGH_WATER + 2 * BATCH_MAX, "{held}");
        assert!(!producer.is_finished());
        while !task.is_finished() {
            flow.ack(flow.unacked());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(*got.lock().unwrap(), 1000 * 32 * 1024);
    }
}
