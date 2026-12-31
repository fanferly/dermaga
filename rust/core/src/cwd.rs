// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The folder of the terminal's shell on a server, as in `src/core/cwd.js`. The command is a
//! constant: it takes no input and only reads /proc. A parity test compares it.

use serde_json::{json, Value};

const SCRIPT: &str = r##"
if [ -r /proc/$$/stat ]; then :; else printf '\000DERMAGA\000P\000'; exit 0; fi
set -f
st() {
  line=
  read -r line 2>/dev/null < "/proc/$1/stat"
  comm=${line#*\(}
  comm=${comm%\)*}
  set -- ${line##*\) }
  ppid=$2 tty=$5 fg=$6
}
p=$PPID top= n=0
while [ "$n" -lt 20 ] && [ "$p" -gt 1 ] 2>/dev/null; do
  st "$p"
  case $comm in sshd*) top=$p; break ;; esac
  p=$ppid n=$((n+1))
done
if [ -z "$top" ]; then printf '\000DERMAGA\000S\000'; exit 0; fi
shell=
set +f
for d in /proc/[0-9]*; do
  set -f
  st "${d#/proc/}"
  if [ "$ppid" = "$top" ] && [ -n "$tty" ] && [ "$tty" != 0 ]; then shell=${d#/proc/}; break; fi
done
if [ -z "$shell" ]; then printf '\000DERMAGA\000-\000'; exit 0; fi
st "$shell"
found=$shell p=$fg n=0
while [ "$n" -lt 20 ] && [ "$p" -gt 1 ] 2>/dev/null && [ "$p" != "$shell" ]; do
  st "$p"
  case $comm in
    bash|sh|dash|zsh|ksh|ksh93|mksh|ash|fish|csh|tcsh)
      if readlink "/proc/$p/cwd" >/dev/null 2>&1; then found=$p; break; fi ;;
  esac
  p=$ppid n=$((n+1))
done
if readlink "/proc/$found/cwd" >/dev/null 2>&1; then
  printf '\000DERMAGA\000C\000'
  readlink "/proc/$found/cwd"
  printf '\000'
else
  printf '\000DERMAGA\000-\000'
fi
"##;

/// The login shell only has to hand the script to sh.
pub fn command() -> String {
    format!("exec sh -c '{}'", SCRIPT.replace('\'', "'\\''"))
}

pub fn unknown() -> Value {
    json!({ "supported": true, "path": null })
}

pub fn unsupported(reason: &str) -> Value {
    json!({ "supported": false, "reason": reason })
}

pub fn parse(output: &[u8]) -> Value {
    let text = String::from_utf8_lossy(output);
    let no_answer = || unsupported("the server did not answer the folder query");
    /* The answer is what follows the last marker, up to the end. */
    let Some((_, rest)) = text.rsplit_once("\0DERMAGA\0") else { return no_answer() };
    match rest {
        "P\0" => unsupported("the server has no /proc (not Linux)"),
        "S\0" => unsupported("the terminal process could not be found"),
        "-\0" => unknown(),
        _ => {
            let Some(path) = rest.strip_prefix("C\0").and_then(|r| r.strip_suffix("\n\0")).filter(|p| !p.contains('\0')) else {
                return no_answer();
            };
            let path = path.strip_suffix(" (deleted)").unwrap_or(path);
            if !path.starts_with('/') || path.chars().any(|c| c < ' ' || c == '\u{7f}') {
                return unknown();
            }
            json!({ "supported": true, "path": path })
        }
    }
}
