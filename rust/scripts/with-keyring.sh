#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Lumiera (fanferly)
# Runs a command with an unlocked throwaway keyring, for the drive test on Linux:
#   dbus-run-session -- sh scripts/with-keyring.sh <command>...
dir=$(mktemp -d)
printf 'throwaway' | HOME=$dir XDG_DATA_HOME=$dir/share gnome-keyring-daemon --foreground --unlock --components=secrets >/dev/null 2>&1 &
daemon=$!
sleep 1
DERMAGA_KEYRING=1 "$@"
code=$?
kill "$daemon" 2>/dev/null
rm -rf "$dir"
exit $code
