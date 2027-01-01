// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A signed-in server as file work sees it: its files and, where allowed, its commands.

use crate::exec::{self, ExecError, Output};
use crate::sftp::Sftp;
use crate::ssh::Connection;
use crate::Result;
use std::sync::Arc;
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Server {
    pub sftp: Sftp,
    pub connection: Arc<Connection>,
    /* Asked once for each connection. */
    pub commands: Arc<OnceCell<bool>>,
}

impl Server {
    pub async fn can_exec(&self) -> Result<bool> {
        self.commands.get_or_try_init(|| exec::probe(&self.connection)).await.copied()
    }

    pub async fn run(&self, command: &str, cancel: &CancellationToken) -> std::result::Result<Output, ExecError> {
        exec::exec(&self.connection, command, cancel, false).await
    }
}
