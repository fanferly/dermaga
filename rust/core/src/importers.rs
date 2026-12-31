// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The readers of `src/core/importers.js`. Passwords found in any source are never read.

use crate::js;
use crate::paths::is_network_path;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub struct Imported {
    pub items: Vec<Value>,
    pub skipped: usize,
    /// PuTTY sessions by name, for MTPuTTY entries that point at one.
    pub by_name: HashMap<String, Value>,
    /// MTPuTTY entries seen, folders included.
    pub nodes: usize,
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

pub fn decode_session_name(raw: &str) -> String {
    static ESCAPE: LazyLock<Regex> = LazyLock::new(|| regex("%([0-9a-fA-F]{2})"));
    let strict = || -> Option<String> {
        let mut out = Vec::new();
        let mut bytes = raw.bytes();
        while let Some(b) = bytes.next() {
            if b != b'%' {
                out.push(b);
                continue;
            }
            let pair = [bytes.next()?, bytes.next()?];
            if !pair.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
        }
        String::from_utf8(out).ok()
    };
    strict().unwrap_or_else(|| {
        ESCAPE.replace_all(raw, |c: &regex::Captures| char::from(u8::from_str_radix(&c[1], 16).unwrap_or(b'?')).to_string()).into_owned()
    })
}

fn split_user_host(host: &str, username: &str) -> (String, String) {
    match host.rfind('@') {
        None => (host.into(), username.into()),
        Some(at) => (host[at + 1..].into(), if username.is_empty() { &host[..at] } else { username }.into()),
    }
}

/// `parseInt(s, radix)`
fn parse_int(s: &str, radix: u32) -> Option<i64> {
    let s = s.trim_start_matches(js::is_space);
    let (negative, s) = match s.strip_prefix(['-', '+']) {
        Some(rest) => (s.starts_with('-'), rest),
        None => (false, s),
    };
    let s = if radix == 16 { s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).unwrap_or(s) } else { s };
    let mut digits = s.chars().map_while(|c| c.to_digit(radix)).peekable();
    digits.peek()?;
    let n = digits.fold(0i64, |n, d| n.saturating_mul(radix.into()).saturating_add(d.into()));
    Some(if negative { -n } else { n })
}

fn port(n: Option<i64>) -> i64 {
    n.filter(|p| *p > 0 && *p < 65536).unwrap_or(22)
}

/// The output of `reg query HKCU\Software\SimonTatham\PuTTY\Sessions /s`.
pub fn parse_reg_query(text: &str) -> Imported {
    static KEY: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^HKEY_[^\r\n]*?\\PuTTY\\Sessions\\([^\\]+)\s*$"));
    static VALUE: LazyLock<Regex> =
        LazyLock::new(|| regex(r"^\s{2,}(HostName|PortNumber|UserName|PublicKeyFile|Protocol)\s+REG_[A-Z_]+(?:\s{4}(.*))?$"));
    let mut sessions: Vec<(String, HashMap<String, String>)> = Vec::new();
    let mut open = false;
    for line in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if let Some(key) = KEY.captures(line) {
            sessions.push((decode_session_name(&key[1]), HashMap::new()));
            open = true;
            continue;
        }
        if line.starts_with("HKEY_") {
            open = false;
            continue;
        }
        if let (Some(value), true, Some(current)) = (VALUE.captures(line), open, sessions.last_mut()) {
            current.1.insert(value[1].into(), js::trim(value.get(2).map_or("", |m| m.as_str())).into());
        }
    }
    let mut out = Imported { items: Vec::new(), skipped: 0, by_name: HashMap::new(), nodes: 0 };
    for (name, values) in sessions {
        let get = |k: &str| values.get(k).map_or("", String::as_str);
        let protocol = if get("Protocol").is_empty() { "ssh".to_string() } else { get("Protocol").to_lowercase() };
        let (host, username) = split_user_host(get("HostName"), get("UserName"));
        if host.is_empty() || protocol != "ssh" {
            out.skipped += 1;
            continue;
        }
        let number = get("PortNumber");
        let radix = if number.starts_with("0x") || number.starts_with("0X") { 16 } else { 10 };
        let key_path = get("PublicKeyFile");
        let item = json!({
            "name": name, "host": host, "port": port(parse_int(if number.is_empty() { "22" } else { number }, radix)), "username": username,
            "auth": if key_path.is_empty() { "password" } else { "key" }, "keyPath": key_path, "folderPath": [],
        });
        out.items.push(item.clone());
        out.by_name.insert(name, item);
    }
    out
}

fn decode_xml(s: &str) -> String {
    static ENTITY: LazyLock<Regex> = LazyLock::new(|| regex("&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);"));
    ENTITY
        .replace_all(s, |c: &regex::Captures| {
            let e = &c[1];
            let fixed = match e {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                "apos" => "'",
                _ => "",
            };
            if !fixed.is_empty() {
                return fixed.to_string();
            }
            let code = match e.strip_prefix("#x") {
                Some(hex) => u32::from_str_radix(hex, 16),
                None => e[1..].parse(),
            };
            match code {
                Ok(code) if code <= 0x10ffff => char::from_u32(code).unwrap_or('\u{fffd}').to_string(),
                _ => c[0].to_string(),
            }
        })
        .into_owned()
}

#[derive(Default)]
struct Node {
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<usize>,
    text: String,
}

/// Deeper elements are kept as children of the one at this depth.
const MAX_DEPTH: usize = 512;

/// A small tolerant XML reader: unknown or unbalanced markup is ignored. Node 0 is the root.
fn parse_xml(source: &str) -> Vec<Node> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            r#"<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<[?!][^>]*>|</\s*([^\s>]+)\s*>|<([^\s/>!?<]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(/?)>|([^<]+)|<"#,
        )
    });
    static ATTRIBUTE: LazyLock<Regex> = LazyLock::new(|| regex(r#"([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')"#));
    let mut nodes = vec![Node::default()];
    let mut stack = vec![0usize];
    for m in TOKEN.captures_iter(source) {
        let top = *stack.last().expect("the root stays");
        if let Some(cdata) = m.get(1) {
            nodes[top].text.push_str(cdata.as_str());
        } else if let Some(end) = m.get(2) {
            if let Some(i) = stack.iter().rposition(|&n| nodes[n].tag == end.as_str()).filter(|&i| i > 0) {
                stack.truncate(i);
            }
        } else if let Some(tag) = m.get(3) {
            let mut node = Node { tag: tag.as_str().into(), ..Node::default() };
            for a in ATTRIBUTE.captures_iter(&m[4]) {
                let value = decode_xml(a.get(2).or_else(|| a.get(3)).map_or("", |v| v.as_str()));
                match node.attrs.iter_mut().find(|(k, _)| k == &a[1]) {
                    Some(have) => have.1 = value,
                    None => node.attrs.push((a[1].into(), value)),
                }
            }
            let at = nodes.len();
            nodes.push(node);
            nodes[top].children.push(at);
            if m[5].is_empty() && stack.len() < MAX_DEPTH {
                stack.push(at);
            }
        } else if let Some(text) = m.get(6) {
            let text = decode_xml(text.as_str());
            nodes[top].text.push_str(&text);
        }
    }
    nodes
}

fn field(nodes: &[Node], node: usize, name: &str) -> String {
    let lower = name.to_lowercase();
    if let Some((_, v)) = nodes[node].attrs.iter().find(|(k, _)| k.to_lowercase() == lower) {
        return js::trim(v).to_string();
    }
    nodes[node]
        .children
        .iter()
        .find(|&&c| nodes[c].tag.to_lowercase() == lower)
        .map_or(String::new(), |&c| js::trim(&nodes[c].text).to_string())
}

/// PuttyConType 4 is SSH. CLParams is only checked for the -ssh switch and is never kept.
fn is_ssh(nodes: &[Node], node: usize) -> bool {
    static SWITCH: LazyLock<Regex> = LazyLock::new(|| regex(r"(^|\s)-ssh(\s|$)"));
    let kind = field(nodes, node, "PuttyConType");
    kind.is_empty() || kind == "4" || SWITCH.is_match(&field(nodes, node, "CLParams"))
}

pub fn parse_mtputty(source: &str, putty: &HashMap<String, Value>) -> Imported {
    let nodes = parse_xml(source.strip_prefix('\u{feff}').unwrap_or(source));
    let mut out = Imported { items: Vec::new(), skipped: 0, by_name: HashMap::new(), nodes: 0 };
    let mut stack: Vec<(usize, Vec<String>)> = vec![(0, Vec::new())];
    let is_node = |i: usize| nodes[i].tag.to_lowercase() == "node";
    while let Some((node, folder_path)) = stack.pop() {
        let mut child_path = folder_path.clone();
        if is_node(node) {
            out.nodes += 1;
            let display = field(&nodes, node, "DisplayName");
            let kind = field(&nodes, node, "Type");
            let mut server = field(&nodes, node, "ServerName");
            let mut session = field(&nodes, node, "SavedSession");
            /* "Default Settings" is PuTTY's template, not a reference to a session. */
            if session == "Default Settings" {
                session.clear();
            }
            let has_children = nodes[node].children.iter().any(|&c| is_node(c));
            let is_folder = kind == "0" || (kind != "1" && (has_children || (server.is_empty() && session.is_empty())));
            if is_folder {
                if folder_path.len() < 8 {
                    child_path.push(if display.is_empty() { "Folder".into() } else { display });
                }
            } else if !is_ssh(&nodes, node) {
                out.skipped += 1;
            } else {
                let linked = putty.get(&session);
                let text = |key: &str| linked.and_then(|l| l[key].as_str()).unwrap_or("").to_string();
                let mut username = field(&nodes, node, "UserName");
                let mut number = parse_int(&field(&nodes, node, "Port"), 10).unwrap_or(0);
                let mut key_path = String::new();
                if server.is_empty() && linked.is_some() {
                    server = text("host");
                    if username.is_empty() {
                        username = text("username");
                    }
                    if number == 0 {
                        number = linked.and_then(|l| l["port"].as_i64()).unwrap_or(0);
                    }
                    key_path = text("keyPath");
                }
                let (host, username) = split_user_host(&server, &username);
                let host = js::trim(&host).to_string();
                if host.is_empty() || host.chars().any(js::is_space) {
                    out.skipped += 1;
                } else {
                    out.items.push(json!({
                        "name": if display.is_empty() { host.clone() } else { display }, "host": host, "port": port(Some(number)),
                        "username": js::trim(&username), "auth": if key_path.is_empty() { "password" } else { "key" }, "keyPath": key_path,
                        "folderPath": folder_path,
                    }));
                }
            }
        }
        for &c in nodes[node].children.iter().rev() {
            if !nodes[c].children.is_empty() || is_node(c) {
                stack.push((c, child_path.clone()));
            }
        }
    }
    out
}

fn utf16(data: &[u8], big_endian: bool) -> String {
    let units = data.as_chunks::<2>().0.iter().map(|&p| if big_endian { u16::from_be_bytes(p) } else { u16::from_le_bytes(p) });
    char::decode_utf16(units).map(|c| c.unwrap_or('\u{fffd}')).collect()
}

pub fn decode_text(data: &[u8]) -> String {
    static LATIN: LazyLock<Regex> = LazyLock::new(|| regex(r#"(?i)encoding\s*=\s*["'](windows-125[0-9]|iso-8859-1)["']"#));
    let latin1 = |d: &[u8]| d.iter().map(|&b| char::from(b)).collect::<String>();
    match data {
        [0xff, 0xfe, rest @ ..] => utf16(rest, false),
        [0xfe, 0xff, rest @ ..] => utf16(rest, true),
        _ if LATIN.is_match(&latin1(&data[..data.len().min(200)])) => latin1(data),
        _ => String::from_utf8_lossy(data).into_owned(),
    }
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_wsl(v: &Value) -> bool {
    text(v, "kind") == "wsl"
}

/// Marks items whose host, port and user name already exist.
pub fn mark_duplicates(items: &[Value], existing: &[Value]) -> Vec<Value> {
    let any_user = |s: &Value| format!("wsl\n{}", text(s, "distro").to_lowercase());
    /* A WSL connection is the same one by distribution and user; an unknown user matches any. */
    let key = |s: &Value| {
        if is_wsl(s) {
            format!("{}\n{}", any_user(s), text(s, "username"))
        } else {
            format!(
                "{}\n{}\n{}",
                text(s, "host").to_lowercase(),
                s.get("port").map_or_else(String::new, js::stringify),
                text(s, "username")
            )
        }
    };
    let mut seen = HashSet::new();
    let add = |s: &Value, seen: &mut HashSet<String>| {
        seen.insert(key(s));
        if is_wsl(s) {
            seen.insert(any_user(s));
        }
    };
    existing.iter().for_each(|s| add(s, &mut seen));
    items
        .iter()
        .map(|item| {
            let duplicate = seen.contains(&if is_wsl(item) && text(item, "username").is_empty() { any_user(item) } else { key(item) });
            add(item, &mut seen);
            let mut out = item.clone();
            out["duplicate"] = duplicate.into();
            out
        })
        .collect()
}

/// What of an imported server may be saved. Key files and legacy algorithms only when the
/// user allowed them; a key file on another computer never.
pub fn restrict_import(item: &Value, allow_keys: bool, windows: bool) -> Value {
    let mut out = item.clone();
    if is_wsl(item) {
        return out;
    }
    let key_path = text(item, "keyPath");
    if !allow_keys || (!key_path.is_empty() && is_network_path(key_path, windows)) {
        out["keyPath"] = "".into();
        if text(item, "auth") == "key" {
            out["auth"] = "ask".into();
        }
    }
    if !allow_keys {
        out["legacyAlgorithms"] = false.into();
    }
    out
}
