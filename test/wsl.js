// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * A stand-in for wsl.exe on Linux. It accepts the same argument lists, answers in UTF-16LE
 * where the real one does, and runs the app's real scripts and a real "sshd -i". Only the
 * fixed system paths in the scripts are pointed into a private state folder. Run as root.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const WIN_PATH = '/usr/local/bin:/usr/bin:/bin:/mnt/c/Program Files (x86)/Example Tool/bin:/mnt/c/Windows/System32:/mnt/c/Users/me/AppData/Local/Programs/Microsoft VS Code/bin';

const FAKE = (s) => `#!/bin/bash
S='${s}'
printf '%q ' "$@" >> "$S/log"; echo >> "$S/log"
say() { printf '\\xff\\xfe'; printf '%s\\r\\n' "$@" | iconv -f utf-8 -t utf-16le; }
if [ -e "$S/not-installed" ]; then say 'Windows Subsystem for Linux is not installed. Install it with: wsl.exe --install'; exit 1; fi
if [ "$1" = -l ]; then
  if [ "$2" = --running ]; then list=$S/running; else list=$S/distros; fi
  mapfile -t names < <(cut -d'|' -f1 "$list")
  if [ \${#names[@]} = 0 ]; then say 'There are no running distributions.'; exit 1; fi
  say "\${names[@]}"
  exit 0
fi
[ "$1" = -d ] || { echo "fake wsl: unexpected arguments" >&2; exit 64; }
distro=$2; shift 2
entry=$(grep -F -- "$distro|" "$S/distros" | head -n 1)
if [ "\${entry%%|*}" != "$distro" ]; then say 'There is no distribution with the supplied name.' 'Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND'; exit 1; fi
if [ -e "$S/broken" ]; then say 'The Windows Subsystem for Linux instance has terminated.'; exit 1; fi
# A local terminal of the program: a plain shell stands in for the one inside the distribution.
if [ "$1 $2" = '--cd ~' ] && [ $# = 2 ]; then cd "$S"; exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$S" TERM=xterm-256color WSL_DISTRO_NAME="$distro" PS1='$ ' bash --norc --noprofile -i; fi
if [ "$1 $2 $3" = '--exec /usr/bin/id -un' ]; then echo "\${entry#*|}"; exit 0; fi
[ "$1 $2 $3 $4 $5" = '-u root --exec /bin/sh -c' ] || { echo "fake wsl: unexpected arguments" >&2; exit 64; }
loader=$6; shift 6
pattern='echo ([A-Za-z0-9+/=]+)\\|base64'
[[ $loader =~ $pattern ]] || { echo "fake wsl: unexpected loader" >&2; exit 64; }
script=$(echo "\${BASH_REMATCH[1]}" | base64 -d)
script=\${script//\\/usr\\/sbin\\/sshd/$S/sshd/$distro/sshd}
script=\${script//\\/etc\\/os-release/$S/os/$distro}
script=\${script//PATH=\\/usr\\/local\\/sbin:/PATH=$S/bin:/usr/local/sbin:}
script=\${script//\\/run\\/systemd\\/system/$S/systemd}
if [ -e "$S/tamper" ]; then script=\${script//'"$dir/host_key.pub"'/$S/other_key.pub}; fi
loader="\${loader/\${BASH_REMATCH[1]}/$(printf '%s' "$script" | base64 -w0)}"
# Warnings of the real wsl.exe arrive on the same pipe as the script's messages.
if [ -e "$S/warning" ]; then say 'wsl: A localhost proxy configuration was detected.' >&2; fi
exec env -i PATH="$(cat "$S/winpath")" HOME=/root WSL_DISTRO_NAME="$distro" WSL_INTEROP=/run/WSL/42_interop /bin/sh -c "$loader" "$@"
`;

const APT = (s) => `#!/bin/sh
printf 'apt-get %s frontend=%s\\n' "$*" "$DEBIAN_FRONTEND" >> '${s}/calls'
case " $* " in *" update "*) echo 'Reading package lists...'; exit 0 ;; esac
mode=$(cat '${s}/apt-mode')
echo 'Reading package lists...'
case $mode in
  fail) echo 'E: Unable to locate package openssh-server' >&2; exit 100 ;;
  slow) sleep 3 ;;
esac
echo 'Setting up openssh-server (1:9.6p1) ...'
mkdir -p "${s}/sshd/$WSL_DISTRO_NAME" && ln -sfn /usr/sbin/sshd "${s}/sshd/$WSL_DISTRO_NAME/sshd"
`;
const record = (s, name, extra = '') => `#!/bin/sh\nprintf '${name} %s\\n' "$*" >> '${s}/calls'\n${extra}`;

function makeWsl() {
  if (process.getuid() !== 0) throw new Error('The WSL tests must run as root');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dermaga-wsl-'));
  fs.chmodSync(dir, 0o755);
  const user = `dw${crypto.randomBytes(4).toString('hex')}`;
  const home = path.join(dir, 'home');
  /* The account keeps its locked password: signing in must not depend on one. */
  run('useradd', ['-m', '-d', home, '-s', '/bin/bash', user]);
  fs.appendFileSync(path.join(home, '.bashrc'), '\\nexport LANG=C.UTF-8 LC_ALL=C.UTF-8\\nPS1="\\\\$ "\\n');
  const uid = Number(run('id', ['-u', user]));
  const file = (name) => path.join(dir, name);
  for (const d of ['sshd', 'os', 'bin']) fs.mkdirSync(file(d));
  run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file('other_key')]);
  const exe = file('wsl.exe');
  fs.writeFileSync(exe, FAKE(dir), { mode: 0o755 });
  const bin = (name, text) => fs.writeFileSync(file(`bin/${name}`), text, { mode: 0o755 });
  bin('apt-get', APT(dir));
  bin('systemctl', record(dir, 'systemctl', `case "$1" in is-active) [ -e '${dir}/stays-on' ] ;; esac\n`));
  bin('service', record(dir, 'service', `case "$2" in status) exit 3 ;; esac\n`));
  bin('update-rc.d', record(dir, 'update-rc.d'));

  const flags = ['not-installed', 'broken', 'tamper', 'warning', 'stays-on', 'systemd'];
  const api = {
    dir, exe, user, home, uid, winPath: WIN_PATH,
    /* distros: [{name, user?, sshd?, os?}] */
    set(distros) {
      fs.writeFileSync(file('distros'), distros.map((d) => `${d.name}|${d.user || user}\n`).join(''));
      fs.writeFileSync(file('running'), distros.map((d) => `${d.name}\n`).join(''));
      for (const d of distros) {
        fs.rmSync(file(`sshd/${d.name}`), { recursive: true, force: true });
        fs.mkdirSync(file(`sshd/${d.name}`));
        if (d.sshd !== false) fs.symlinkSync('/usr/sbin/sshd', file(`sshd/${d.name}/sshd`));
        fs.writeFileSync(file(`os/${d.name}`), d.os || 'ID=ubuntu\nID_LIKE=debian\n');
      }
    },
    flag(name, on = true) {
      if (!flags.includes(name)) throw new Error(name);
      if (on) fs.mkdirSync(file(name), { recursive: true });
      else fs.rmSync(file(name), { recursive: true, force: true });
    },
    apt: (mode) => fs.writeFileSync(file('apt-mode'), mode),
    stopped(name) {
      fs.writeFileSync(file('running'), fs.readFileSync(file('running'), 'utf8').split('\n').filter((l) => l && l !== name).map((l) => `${l}\n`).join(''));
    },
    reset() {
      for (const f of flags) api.flag(f, false);
      for (const f of ['calls', 'log']) fs.writeFileSync(file(f), '');
      fs.writeFileSync(file('winpath'), WIN_PATH);
      api.apt('ok');
      api.set([{ name: 'Ubuntu' }]);
    },
    calls: () => fs.readFileSync(file('calls'), 'utf8'),
    log: () => fs.readFileSync(file('log'), 'utf8'),
    own: (p) => run('chown', ['-R', '-h', `${uid}:${uid}`, p]),
    /* Temporary folders of connections that are still there. */
    folders: () => fs.readdirSync('/run').filter((n) => n.startsWith('dermaga.')),
    /* Every process that belongs to a connection through this stand-in. */
    processes() {
      const out = [];
      for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
        if (Number(pid) === process.pid) continue;
        try {
          const line = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          const owner = fs.statSync(`/proc/${pid}`).uid;
          if (owner === uid || line.includes('set -f;IFS=;eval') || line.includes(user) || line.includes(exe)) out.push(`${pid} ${line.slice(0, 80)}`);
        } catch { /* ended meanwhile */ }
      }
      return out;
    },
    destroy() {
      try { run('pkill', ['-KILL', '-u', user]); } catch { /* none left */ }
      try { run('userdel', ['-f', user]); } catch (e) { process.stderr.write(`userdel: ${e.message}\n`); }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  api.reset();
  return api;
}

module.exports = { makeWsl };
