# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Lumiera (fanferly)
# Runs as root inside the distribution. Arguments: user, key type, key.
# stdin and stdout are the SSH connection: everything said here goes to stderr.
set +f
unset IFS
orig_path=$PATH
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 022
user=$1
key="$2 $3"
fail() { printf 'DERMAGA-ERR %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail notroot
uid=$(id -u "$user" 2>/dev/null) || fail nouser
sshd=/usr/sbin/sshd
if [ ! -x "$sshd" ] || ! command -v ssh-keygen >/dev/null 2>&1; then
  ID= ID_LIKE=
  [ -r /etc/os-release ] && . /etc/os-release
  fail "nosshd ${ID:-unknown} $ID_LIKE"
fi

# Start time of a process, so that a reused process number is not taken for the old one.
started() {
  line=
  read -r line 2>/dev/null < "/proc/$1/stat" || return 1
  set -- ${line##*\) }
  echo "${20}"
}
# Folders of sessions that were killed before they could remove their own.
for old in /run/dermaga.*; do
  [ -d "$old" ] && [ ! -L "$old" ] || continue
  rest=${old#/run/dermaga.}
  pid=${rest%%.*}
  rest=${rest#*.}
  born=${rest%%.*}
  case "$pid.$born" in *[!0-9.]*|.*|*.) continue ;; esac
  [ "$(started "$pid")" = "$born" ] || rm -rf -- "$old"
done

dir=$(mktemp -d "/run/dermaga.$$.$(started $$).XXXXXXXX") || fail tmp
trap 'rm -rf -- "$dir"' EXIT
trap 'exit 1' HUP INT TERM PIPE
chmod 0755 "$dir" || fail tmp
ssh-keygen -q -t ed25519 -N '' -C dermaga -f "$dir/host_key" </dev/null >&2 || fail keygen
printf '%s\n' "$key" > "$dir/authorized_keys" || fail tmp
chmod 0644 "$dir/authorized_keys"
[ -d /run/sshd ] || mkdir -m 0755 /run/sshd

# What Windows programs need to be started from the shell.
nl='
'
env_line=
add_env() {
  case $2 in ''|*'"'*|*'\'*|*"$nl"*) return ;; esac
  env_line="$env_line \"$1=$2\""
}
add_env PATH "$orig_path"
add_env WSL_DISTRO_NAME "$WSL_DISTRO_NAME"
add_env WSL_INTEROP "$WSL_INTEROP"
# pam_motd shows the welcome text at sign-in, but sshd does not pass on the MOTD_SHOWN
# it sets, so a script in /etc/profile.d (Ubuntu's show-motd) would show it a second time.
grep -Eqs '^[[:space:]]*session[[:space:]].*pam_motd\.so' /etc/pam.d/sshd && add_env MOTD_SHOWN pam

root_login=no
[ "$uid" = 0 ] && root_login=prohibit-password

write_config() {
  printf '%s\n' \
    "HostKey $dir/host_key" \
    "AuthorizedKeysFile $dir/authorized_keys" \
    "PidFile none" \
    "StrictModes yes" \
    "UsePAM yes" \
    "PubkeyAuthentication yes" \
    "PasswordAuthentication no" \
    "KbdInteractiveAuthentication no" \
    "HostbasedAuthentication no" \
    "AuthenticationMethods publickey" \
    "PermitRootLogin $root_login" \
    "AllowUsers $user" \
    "AllowAgentForwarding no" \
    "AllowTcpForwarding no" \
    "X11Forwarding no" \
    "PrintMotd no" \
    "Subsystem sftp internal-sftp" > "$dir/config"
  if [ -n "$1" ]; then printf 'SetEnv%s\n' "$1" >> "$dir/config"; fi
}
write_config "$env_line"
if ! "$sshd" -t -f "$dir/config" </dev/null >/dev/null 2>&1; then
  # Old versions have no SetEnv: the connection works without it.
  write_config ''
  "$sshd" -t -f "$dir/config" </dev/null >&2 || fail config
fi

printf 'DERMAGA-READY %s\n' "$(cat "$dir/host_key.pub")" >&2
"$sshd" -i -e -f "$dir/config"
