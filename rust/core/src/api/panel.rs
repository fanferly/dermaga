// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The file panel of a server tab, which only looks: folders, their entries, bookmarks.

use super::sessions::{Status, Tab};
use super::{lock, object, text, App, UNAVAILABLE};
use crate::sftp::Sftp;
use crate::ssh::Connection;
use crate::Result;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::OnceCell;

type Kept = Arc<OnceCell<Sftp>>;

/* The connection of the tab and the place its file channel is kept in. */
fn connected(tab: &Tab) -> Result<(Arc<Connection>, Kept)> {
    let mut state = lock(&tab.state);
    let connection = match (&state.status, &state.connection) {
        (Status::Connected, Some(c)) => c.clone(),
        _ => return Err("Not connected".into()),
    };
    Ok((connection, state.sftp.get_or_insert_default().clone()))
}

/* A channel the server has closed is opened again the next time. */
async fn forget_if_closed(tab: &Tab, kept: &Kept, sftp: &Sftp) {
    if sftp.alive().await {
        return;
    }
    let mut state = lock(&tab.state);
    if state.sftp.as_ref().is_some_and(|k| Arc::ptr_eq(k, kept)) {
        state.sftp = None;
    }
}

impl App {
    /// `files:list`. A folder of null is where the panel starts.
    pub(super) async fn list_files(&self, id: &Value, dir: &Value, options: &Value) -> Result<Value> {
        let tab = self.tab(id)?;
        let asked = match dir {
            Value::Null => None,
            v => Some(text(v, 4096)?),
        };
        let links = !options.is_null() && object(options)?.get("links") == Some(&Value::Bool(true));
        let (connection, kept) = connected(&tab)?;
        let sftp = kept.get_or_try_init(|| Sftp::open(&connection)).await?;

        let listed = async {
            let resolved = match asked {
                Some(dir) => sftp.resolve_dir(dir).await?,
                None => {
                    let start = lock(&tab.state).server.get("startDir").and_then(Value::as_str).unwrap_or("").to_string();
                    match sftp.resolve_dir(&start).await {
                        Ok(dir) => dir,
                        Err(_) => sftp.resolve_dir(".").await?,
                    }
                }
            };
            let entries = sftp.list(&resolved, links).await?;
            Ok::<_, String>((resolved, entries))
        }
        .await;
        let (resolved, entries) = match listed {
            Ok(listed) => listed,
            Err(e) => {
                forget_if_closed(&tab, &kept, sftp).await;
                return Err(e);
            }
        };

        /* The tab may have been closed meanwhile. */
        self.tab(id)?;
        if let Some(server) = &tab.server_id {
            lock(&self.store).add_recent(server, &resolved)?;
        }
        Ok(json!({ "path": resolved, "entries": entries, "links": links }))
    }

    /// What the bookmarks of a tab are kept under. The panel of this computer is not here yet.
    pub(super) fn place_key(&self, id: &Value) -> Result<String> {
        if id.is_null() {
            return Err(UNAVAILABLE.into());
        }
        self.tab(id)?.server_id.clone().ok_or_else(|| super::INVALID.into())
    }
}
