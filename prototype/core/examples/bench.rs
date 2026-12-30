// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! One transfer, timed, for scripts/bench-transfer.js:
//! bench <port> <user> <key> <known hosts file> up|down <local file> <remote file>

use dermaga_proto_core::knownhosts::KnownHosts;
use dermaga_proto_core::ssh::{self, Asker, Auth};
use dermaga_proto_core::transfer;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;
use zeroize::Zeroizing;

#[tokio::main]
async fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [port, user, key, known, direction, local, remote] = args.as_slice() else { return Err("wrong arguments".into()) };
    let auth = Auth::Key { path: PathBuf::from(key), passphrase: Zeroizing::new(String::new()) };
    let target = ssh::target("127.0.0.1", port.parse().map_err(|_| "port")?, user, auth)?;
    let ask: Asker = Arc::new(|_| Box::pin(async { Some(vec![]) }));
    let connection = ssh::connect(target, Arc::new(KnownHosts::open(known.into())?), ask).await?;
    let sftp = connection.sftp().await?;
    let stop = AtomicBool::new(false);
    let mut quiet = |_: transfer::Progress| {};
    let start = Instant::now();
    match direction.as_str() {
        "up" => transfer::upload(&sftp, local.as_ref(), remote, &stop, &mut quiet).await?,
        _ => transfer::download(&sftp, remote, local.as_ref(), false, &stop, &mut quiet).await?,
    }
    println!("{:.3}", start.elapsed().as_secs_f64());
    connection.close().await;
    Ok(())
}
