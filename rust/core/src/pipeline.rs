// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Moving a file as blocks, several on the way at once, as `pipeline` of src/core/transfers.js.

use futures::stream::{FuturesUnordered, StreamExt};
use std::future::Future;
use tokio::sync::Notify;

pub const CHUNK: usize = 32768;
pub const PARALLEL: usize = 32;

/// What the owner of the work says before more blocks are asked for.
#[derive(Clone, Copy, PartialEq)]
pub enum Gate {
    Go,
    /// Ask for no more; those on the way still arrive.
    Hold,
    Stop,
    Lost,
}

pub enum Ended<E> {
    Stopped,
    Lost,
    Failed(E),
}

/// Calls `block(position, length)` until `size` bytes are through. `parked` is told when a
/// held transfer has come to rest; `wake` is signalled when the gate may have changed.
pub async fn pipeline<E, F, Fut>(size: u64, gate: impl Fn() -> Gate, wake: &Notify, parked: impl Fn(), block: F) -> Result<(), Ended<E>>
where
    F: Fn(u64, usize) -> Fut,
    Fut: Future<Output = Result<(), E>>,
{
    let mut running = FuturesUnordered::new();
    let mut offset = 0;
    let mut failure: Option<Ended<E>> = None;
    loop {
        let now = gate();
        match now {
            Gate::Stop if failure.is_none() => failure = Some(Ended::Stopped),
            Gate::Lost if failure.is_none() => failure = Some(Ended::Lost),
            _ => {}
        }
        if running.is_empty() && (failure.is_some() || offset >= size) {
            return failure.map_or(Ok(()), Err);
        }
        if now == Gate::Hold && failure.is_none() {
            if running.is_empty() {
                parked();
            }
        } else {
            while failure.is_none() && running.len() < PARALLEL && offset < size {
                let length = (size - offset).min(CHUNK as u64) as usize;
                running.push(block(offset, length));
                offset += length as u64;
            }
        }
        tokio::select! {
            Some(done) = running.next(), if !running.is_empty() => {
                if let Err(e) = done {
                    failure.get_or_insert(Ended::Failed(e));
                }
            }
            _ = wake.notified() => {}
        }
    }
}
