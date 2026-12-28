# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Lumiera (fanferly)
# Runs as root inside a Debian or Ubuntu distribution, only after the user pressed Install.
set +f
unset IFS
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
export DEBIAN_FRONTEND=noninteractive APT_LISTCHANGES_FRONTEND=none
# A closed window must not cut a package installation in half.
trap '' HUP INT PIPE
fail() { printf 'DERMAGA-ERR %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail notroot
command -v apt-get >/dev/null 2>&1 || fail noapt
had=
[ -x /usr/sbin/sshd ] && had=1
log=$(mktemp /run/dermaga-install.XXXXXXXX) || fail tmp
trap 'rm -f -- "$log"' EXIT

get() {
  apt-get -y -q -o DPkg::Lock::Timeout=60 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}
# The output goes through a file, so apt never writes to the pipe to the window.
( get install openssh-server || { get update && get install openssh-server; } ) >"$log" 2>&1 </dev/null &
job=$!
tail -n +1 -f --pid="$job" "$log" >&2
wait "$job"
status=$?

# The service this installation added is switched off again, so no port stays open.
if [ -z "$had" ]; then
  if [ -d /run/systemd/system ]; then
    for unit in ssh.socket ssh.service; do
      systemctl disable --now "$unit" </dev/null >&2 2>&1
    done
    for unit in ssh.socket ssh.service; do
      if systemctl is-active --quiet "$unit" </dev/null; then printf 'DERMAGA-WARN ssh-on\n' >&2; break; fi
    done
  else
    service ssh stop </dev/null >&2 2>&1
    update-rc.d ssh disable </dev/null >&2 2>&1
    if service ssh status </dev/null >/dev/null 2>&1; then printf 'DERMAGA-WARN ssh-on\n' >&2; fi
  fi
fi
[ "$status" = 0 ] || fail "install $status"
printf 'DERMAGA-DONE\n' >&2
