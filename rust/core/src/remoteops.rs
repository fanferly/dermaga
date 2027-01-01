// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Duplicate and Move To on the server, as `src/core/remoteops.js`. Commands keep file
//! contents on the server; nothing is replaced without an explicit "overwrite".

use crate::bulk::{remove_tree, sftp_copy, Report};
use crate::server::Server;
use crate::sftp::{self, Attrs, Code, Sftp};
use crate::ssh::Prompter;
use crate::{paths, Result};
use serde_json::json;
use tokio_util::sync::CancellationToken;

const UNKNOWN_OPTION: [&str; 4] = ["invalid option", "unrecognized option", "illegal option", "unknown option"];

pub enum Stop {
    /// Stopped; `partial` is a copy that was left unfinished and is named to the user.
    Cancelled {
        partial: String,
        still_running: bool,
    },
    Failed(String),
}

impl From<String> for Stop {
    fn from(e: String) -> Stop {
        Stop::Failed(e)
    }
}

impl From<&str> for Stop {
    fn from(e: &str) -> Stop {
        Stop::Failed(e.into())
    }
}

impl From<sftp::Fail> for Stop {
    fn from(e: sftp::Fail) -> Stop {
        Stop::Failed(e.message)
    }
}

impl From<crate::exec::ExecError> for Stop {
    fn from(e: crate::exec::ExecError) -> Stop {
        Stop::Failed(e.into())
    }
}

fn cancelled() -> Stop {
    Stop::Cancelled { partial: String::new(), still_running: false }
}

pub type Step<'a> = &'a (dyn Fn(usize, usize, &str) + Send + Sync);
pub type Blocked<'a> = &'a (dyn Fn(&str) -> Result<()> + Send + Sync);

pub struct Work<'a> {
    pub server: &'a Server,
    pub ask: Prompter,
    pub cancel: &'a CancellationToken,
    pub progress: Step<'a>,
    pub blocked: Blocked<'a>,
}

struct Full<'a> {
    work: Work<'a>,
    warnings: Vec<String>,
    /* The answer given "for all". */
    always: Option<bool>,
}

fn first_line(text: &str) -> String {
    let line = text.trim().split('\n').next().unwrap_or("");
    crate::js::head(line, 300).to_string()
}

pub fn copy_name(name: &str, is_dir: bool, n: usize) -> String {
    let ext = if is_dir { "" } else { paths::extension(name) };
    let number = if n > 1 { format!(" {n}") } else { String::new() };
    format!("{} - copy{number}{ext}", &name[..name.len() - ext.len()])
}

fn temporary_name(path: &str) -> Result<String> {
    let suffix = format!(".dermaga-partial-{}", crate::bulk::hex(&crate::js::random::<4>()));
    let mut base = paths::base_name(path).to_string();
    while base.len() > 255 - suffix.len() {
        base.pop();
    }
    paths::join_remote(paths::parent(path), &(base + &suffix))
}

/// A typed destination: absolute and normalised.
pub fn destination(input: &str) -> Result<String> {
    Ok(paths::normalize(paths::command_path(input)?))
}

/* What is at the destination: nothing, a folder (also a link to one) or something else. */
async fn occupant(sftp: &Sftp, path: &str) -> std::result::Result<Option<(bool, Attrs)>, sftp::Fail> {
    let Some(st) = sftp.exists(path).await? else { return Ok(None) };
    let folder = sftp::is_dir_mode(&st) || (sftp::is_link_mode(&st) && sftp.stat(path).await.is_ok_and(|t| sftp::is_dir_mode(&t)));
    Ok(Some((folder, st)))
}

/* Compare real folders, so that a link cannot hide that both are the same place. */
async fn real(sftp: &Sftp, path: &str) -> std::result::Result<String, Stop> {
    let folder = sftp.realpath(paths::parent(path)).await?;
    Ok(paths::join_remote(&folder, paths::base_name(path))?)
}

/* Refuses impossible pairs before anything is changed. */
async fn check_pair(sftp: &Sftp, source: &str, target: &str) -> std::result::Result<Attrs, Stop> {
    let st = sftp.lstat(source).await?;
    let parent = paths::parent(target);
    let folder = match sftp.stat(parent).await {
        Ok(folder) => folder,
        Err(e) if e.code == Code::NoFile => return Err(format!("The destination folder {parent} does not exist").into()),
        Err(e) => return Err(e.into()),
    };
    if !sftp::is_dir_mode(&folder) {
        return Err(format!("{parent} is not a folder").into());
    }
    let from = real(sftp, source).await?;
    let to = real(sftp, target).await?;
    if from == to {
        return Err("Source and destination are the same".into());
    }
    if sftp::is_dir_mode(&st) && to.starts_with(&format!("{from}/")) {
        return Err("A folder cannot be put inside itself".into());
    }
    Ok(st)
}

/* Whether to replace what is there; `None` to leave this one out. */
async fn settle(full: &mut Full<'_>, name: &str, source: &Attrs, target: &str) -> std::result::Result<Option<bool>, Stop> {
    let Some((folder, there)) = occupant(&full.work.server.sftp, target).await? else { return Ok(Some(false)) };
    let base = paths::base_name(target);
    if folder {
        return Err(format!("A folder named {base} already exists there").into());
    }
    if sftp::is_dir_mode(source) {
        return Err(format!("{base} already exists there; a folder never replaces it").into());
    }
    let overwrite = match full.always {
        Some(overwrite) => overwrite,
        None => {
            let info = json!({
                "source": { "size": source.size.unwrap_or(0), "mtime": source.mtime.unwrap_or(0) },
                "target": { "size": there.size.unwrap_or(0), "mtime": there.mtime.unwrap_or(0) },
            });
            let answer = (full.work.ask)("conflict", json!({ "name": name, "path": target, "info": info })).await;
            if !answer.is_object() {
                return Err(cancelled());
            }
            let overwrite = answer["action"] == "overwrite";
            if answer["all"] == true {
                full.always = Some(overwrite);
            }
            overwrite
        }
    };
    Ok(overwrite.then_some(true))
}

async fn run(full: &Full<'_>, command: &str) -> std::result::Result<crate::exec::Output, Stop> {
    let result = full.work.server.run(command, full.work.cancel).await?;
    if result.cancelled {
        /* The command has started: what it may have left is named by the caller. */
        return Err(Stop::Cancelled { partial: "?".into(), still_running: result.still_running });
    }
    Ok(result)
}

fn failure(result: &crate::exec::Output, what: &str) -> Stop {
    let said = first_line(&result.stderr);
    Stop::Failed(if !said.is_empty() {
        said
    } else {
        match (&result.signal, result.code) {
            (Some(signal), _) => format!("{what} ended with signal {signal}"),
            (None, None) => format!("{what} ended without reporting a result"),
            (None, Some(code)) => format!("{what} ended with exit status {code}"),
        }
    })
}

/* Put a finished copy in its place: replacing only when asked to. */
async fn place(full: &Full<'_>, temporary: &str, target: &str, overwrite: bool) -> std::result::Result<(), Stop> {
    let sftp = &full.work.server.sftp;
    let base = paths::base_name(target);
    if !overwrite {
        return sftp
            .rename(temporary, target)
            .await
            .map_err(|e| format!("{base} appeared meanwhile and was not replaced ({})", e.message).into());
    }
    if occupant(sftp, target).await?.is_some_and(|(folder, _)| folder) {
        return Err("A folder appeared at the destination".into());
    }
    match sftp.replace(temporary, target).await {
        Ok(()) => return Ok(()),
        Err(e) if e.code != Code::Unsupported => return Err(format!("Could not replace {base}: {}", e.message).into()),
        Err(_) => {}
    }
    /* -T never moves into a folder, or a link to one, that has taken the name. */
    let command =
        format!("exec mv -f -T -- {} {}", paths::quote(paths::command_path(temporary)?), paths::quote(paths::command_path(target)?));
    let result = run(full, &command).await?;
    if result.code != Some(0) {
        return Err(failure(&result, "mv"));
    }
    Ok(())
}

async fn copy_into(full: &mut Full<'_>, source: &str, temporary: &str, st: &Attrs) -> std::result::Result<(), Stop> {
    let server = full.work.server;
    if !server.can_exec().await? {
        if !sftp_copy(&server.sftp, source, temporary, st, full.work.cancel).await? {
            return Err(Stop::Cancelled { partial: "?".into(), still_running: false });
        }
        return Ok(());
    }
    let result = run(full, &format!("exec cp -pR -- {} {}", paths::quote(source), paths::quote(temporary))).await?;
    if result.code != Some(0) {
        return Err(failure(&result, "cp"));
    }
    if server.sftp.exists(temporary).await?.is_none() {
        return Err("The server reported success but no copy was made".into());
    }
    let warning = first_line(&result.stderr);
    if !warning.is_empty() {
        full.warnings.push(format!("{}: {warning}", paths::base_name(source)));
    }
    Ok(())
}

async fn copy_one(full: &mut Full<'_>, source: &str, target: &str, overwrite: bool, st: &Attrs) -> std::result::Result<(), Stop> {
    paths::command_path(source)?;
    let temporary = temporary_name(paths::command_path(target)?)?;
    if !full.work.server.can_exec().await? {
        if sftp::is_dir_mode(st) {
            return Err("This server does not allow commands, so folders cannot be duplicated".into());
        }
        if !sftp::is_file_mode(st) {
            return Err("This server does not allow commands, so only regular files can be duplicated".into());
        }
    }
    let done = match copy_into(full, source, &temporary, st).await {
        Ok(()) => place(full, &temporary, target, overwrite).await,
        Err(e) => Err(e),
    };
    match done {
        Ok(()) => Ok(()),
        /* The command may still be writing, so the unfinished copy is left and named. */
        Err(Stop::Cancelled { partial, still_running }) => {
            let partial = if partial.is_empty() { partial } else { temporary };
            Err(Stop::Cancelled { partial, still_running })
        }
        Err(e) => {
            let _ = remove_tree(&full.work.server.sftp, &temporary).await;
            Err(e)
        }
    }
}

async fn move_across(full: &Full<'_>, source: &str, target: &str, st: &Attrs) -> std::result::Result<(), Stop> {
    let server = full.work.server;
    if !server.can_exec().await? {
        return Err("The destination is on another filesystem and this server does not allow commands".into());
    }
    let taken = || format!("{} appeared meanwhile and was not replaced", paths::base_name(target));
    if server.sftp.exists(target).await?.is_some() {
        return Err(taken().into());
    }
    let args = format!("-- {} {}", paths::quote(paths::command_path(source)?), paths::quote(paths::command_path(target)?));
    let named = |e: Stop| match e {
        Stop::Cancelled { still_running, .. } => Stop::Cancelled { partial: target.to_string(), still_running },
        other => other,
    };
    let mut result = run(full, &format!("exec mv -n -T {args}")).await.map_err(named)?;
    if result.code != Some(0) && UNKNOWN_OPTION.iter().any(|o| result.stderr.to_lowercase().contains(o)) {
        if server.sftp.exists(target).await?.is_some() {
            return Err(taken().into());
        }
        result = run(full, &format!("exec mv -n {args}")).await.map_err(named)?;
    }
    if result.code != Some(0) {
        return Err(failure(&result, "mv"));
    }
    /* "mv -n" says nothing when it skips, so look. */
    let left = server.sftp.exists(source).await?;
    let arrived = server.sftp.exists(target).await?;
    match (left, arrived) {
        (None, Some(a)) if sftp::is_dir_mode(&a) == sftp::is_dir_mode(st) => Ok(()),
        _ => Err("The server did not move it. Check both folders.".into()),
    }
}

async fn move_one(full: &mut Full<'_>, source: &str, target: &str, overwrite: bool, st: &Attrs) -> std::result::Result<(), Stop> {
    let sftp = &full.work.server.sftp;
    if !overwrite {
        /* OpenSSH refuses to rename onto an existing name. */
        return match sftp.rename(source, target).await {
            Ok(()) => Ok(()),
            Err(e) if e.code == Code::Failure => move_across(full, source, target, st).await,
            Err(e) => Err(e.into()),
        };
    }
    if occupant(sftp, target).await?.is_some_and(|(folder, _)| folder) {
        return Err("A folder appeared at the destination".into());
    }
    match sftp.replace(source, target).await {
        Ok(()) => return Ok(()),
        Err(e) if !matches!(e.code, Code::Unsupported | Code::Failure) => return Err(e.into()),
        Err(_) => {}
    }
    /* Another filesystem: copy next to the target, swap, and only then remove the source. */
    if !full.work.server.can_exec().await? {
        return Err("The file cannot be replaced by a move on this server".into());
    }
    copy_one(full, source, target, true, st).await?;
    full.work.server.sftp.unlink(source).await.map_err(|e| format!("Copied, but the original could not be removed: {}", e.message).into())
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Copy,
    Move,
}

/* Where one source goes. */
async fn target_for(full: &Full<'_>, action: Action, source: &str, dest: &str, many: bool) -> std::result::Result<String, Stop> {
    let sftp = &full.work.server.sftp;
    let name = paths::base_name(source);
    if action == Action::Move {
        return Ok(paths::join_remote(dest, name)?);
    }
    paths::command_path(source)?;
    if !many {
        return Ok(dest.to_string());
    }
    if !sftp.stat(dest).await.is_ok_and(|a| sftp::is_dir_mode(&a)) {
        return Err(format!("The destination folder {dest} does not exist").into());
    }
    if sftp.realpath(dest).await? != sftp.realpath(paths::parent(source)).await? {
        return Ok(paths::join_remote(dest, name)?);
    }
    let is_dir = sftp::is_dir_mode(&sftp.lstat(source).await?);
    let mut n = 1;
    loop {
        let candidate = paths::join_remote(dest, &copy_name(name, is_dir, n))?;
        if sftp.exists(&candidate).await?.is_none() {
            return Ok(candidate);
        }
        n += 1;
    }
}

async fn one(full: &mut Full<'_>, action: Action, source: &str, dest: &str, many: bool) -> std::result::Result<bool, Stop> {
    let target = target_for(full, action, source, dest, many).await?;
    if action == Action::Move {
        (full.work.blocked)(source)?;
    }
    let st = check_pair(&full.work.server.sftp, source, &target).await?;
    let Some(overwrite) = settle(full, paths::base_name(source), &st, &target).await? else { return Ok(false) };
    if full.work.cancel.is_cancelled() {
        return Err(cancelled());
    }
    match action {
        Action::Copy => copy_one(full, source, &target, overwrite, &st).await?,
        Action::Move => move_one(full, source, &target, overwrite, &st).await?,
    }
    Ok(true)
}

async fn each_item(work: Work<'_>, action: Action, sources: Vec<String>, dest: String) -> Report {
    let mut report = Report { total: sources.len(), skipped: Some(0), ..Report::default() };
    let mut full = Full { work, warnings: Vec::new(), always: None };
    let many = sources.len() > 1;
    for (index, source) in sources.iter().enumerate() {
        let name = paths::base_name(source);
        (full.work.progress)(index, sources.len(), name);
        if full.work.cancel.is_cancelled() {
            report.cancelled = true;
            break;
        }
        match one(&mut full, action, source, &dest, many).await {
            Ok(true) => report.done += 1,
            Ok(false) => *report.skipped.get_or_insert(0) += 1,
            Err(Stop::Cancelled { partial, still_running }) => {
                report.cancelled = true;
                report.partial = if partial == "?" { String::new() } else { partial };
                report.still_running = still_running;
                break;
            }
            Err(Stop::Failed(error)) => report.failed.push((name.to_string(), error)),
        }
    }
    report.warnings = full.warnings;
    report
}

/// `dest` is the new path for one item, or the target folder for several.
pub async fn duplicate(work: Work<'_>, dir: &str, names: &[String], dest: &str) -> Result<Report> {
    let sources = names.iter().map(|n| paths::join_remote(dir, n)).collect::<Result<Vec<_>>>()?;
    let dest = destination(dest)?;
    Ok(each_item(work, Action::Copy, sources, dest).await)
}

pub async fn move_to(work: Work<'_>, dir: &str, names: &[String], folder: &str) -> Result<Report> {
    let sources = names.iter().map(|n| paths::join_remote(dir, n)).collect::<Result<Vec<_>>>()?;
    let folder = destination(folder)?;
    Ok(each_item(work, Action::Move, sources, folder).await)
}
