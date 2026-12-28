// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Reads the folder of the terminal's shell. The command is a constant: it takes no
 * input and only reads /proc. It runs in its own channel, without a terminal.
 */
const SCRIPT = `
if [ -r /proc/$$/stat ]; then :; else printf '\\000DERMAGA\\000P\\000'; exit 0; fi
set -f
st() {
  line=
  read -r line 2>/dev/null < "/proc/$1/stat"
  comm=\${line#*\\(}
  comm=\${comm%\\)*}
  set -- \${line##*\\) }
  ppid=$2 tty=$5 fg=$6
}
p=$PPID top= n=0
while [ "$n" -lt 20 ] && [ "$p" -gt 1 ] 2>/dev/null; do
  st "$p"
  case $comm in sshd*) top=$p; break ;; esac
  p=$ppid n=$((n+1))
done
if [ -z "$top" ]; then printf '\\000DERMAGA\\000S\\000'; exit 0; fi
shell=
set +f
for d in /proc/[0-9]*; do
  set -f
  st "\${d#/proc/}"
  if [ "$ppid" = "$top" ] && [ -n "$tty" ] && [ "$tty" != 0 ]; then shell=\${d#/proc/}; break; fi
done
if [ -z "$shell" ]; then printf '\\000DERMAGA\\000-\\000'; exit 0; fi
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
  printf '\\000DERMAGA\\000C\\000'
  readlink "/proc/$found/cwd"
  printf '\\000'
else
  printf '\\000DERMAGA\\000-\\000'
fi
`;

/* The login shell only has to hand the script to sh, so it must not contain a single quote itself. */
const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const CWD_COMMAND = `exec sh -c ${quote(SCRIPT)}`;

const unknown = () => ({ supported: true, path: null });
const unsupported = (reason) => ({ supported: false, reason });

function parseCwd(output) {
  const m = /\0DERMAGA\0(?:C\0([^\0]*)\n\0|([PS-])\0)$/.exec(output.toString('utf8'));
  if (!m) return unsupported('the server did not answer the folder query');
  if (m[2] === 'P') return unsupported('the server has no /proc (not Linux)');
  if (m[2] === 'S') return unsupported('the terminal process could not be found');
  if (m[2] === '-') return unknown();
  const path = m[1].replace(/ \(deleted\)$/, '');
  if (!path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path)) return unknown();
  return { supported: true, path };
}

module.exports = { CWD_COMMAND, parseCwd, unknown, unsupported };
