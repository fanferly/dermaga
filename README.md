# Dermaga

by Lumiera

Local terminals, SSH terminals and an SFTP file manager in one window, for Windows and Linux. One sign-in per server.

![Dermaga with a terminal above, files of this PC on the left and files of the server on the right](docs/screenshot.png)

- Terminals on this computer in tabs: PowerShell 7, Windows PowerShell, Command Prompt and every WSL distribution; on Linux your login shell. No server, port or password needed.
- Saved servers in folders, with search. Import from PuTTY and MTPuTTY, showing what each entry brings along; export and import connection files.
- Terminal tabs with find, copy and paste, and Reconnect. Reorder, duplicate or search them; two can be shown side by side or stacked.
- File panel for the server, optionally beside a panel for this PC. Upload, download, drag between the panels, permissions, Duplicate and Move to.
- A strip at the bottom shows transfers, edited files and messages. Its panel pauses, resumes, retries and cancels transfers; a notification can tell you when a long one ends.
- Edit server files in your own editor; each save is uploaded. Files on this PC open in the same editor.
- The file panel can follow the folder of the terminal.
- WSL distributions work as connections, with no password and no open port.
- Resizable panels; the server list and the file panel can be collapsed.
- Says when a newer version is out; nothing is installed without your click.

## Download

Get the latest `dermaga-v...` release from [lumiera-releases](https://github.com/fanferly/lumiera-releases/releases), where all Lumiera apps are published.

| File | Use |
| --- | --- |
| `Dermaga-Setup-<version>.exe` | Installer. |
| `Dermaga-<version>-win-x64.zip` | Portable. Unzip and run `Dermaga.exe`. |
| `Dermaga-<version>-linux-x64.deb` | Debian, Ubuntu and relatives: `sudo apt install ./Dermaga-<version>-linux-x64.deb` |
| `Dermaga-<version>-linux-x64.AppImage` | Other Linux systems. See [Linux](#linux). |
| `Dermaga-<version>-sbom.cdx.json` | List of the components used in the build (CycloneDX). |
| `SHA256SUMS.txt` | Checksums of the files above. |

The files are not code-signed, so SmartScreen may show a warning the first time. [SECURITY.md](SECURITY.md#checking-a-download) says how to check where a download was built.

## Requirements

- Windows 10 or 11, 64-bit (local terminals need Windows 10 version 1809 or newer), or 64-bit x86 Linux with a graphical desktop and glibc 2.34 or newer (Ubuntu 22.04, Debian 12 or later).
- A server with SSH; the file panel needs SFTP.
- For WSL connections, `openssh-server` inside the distribution. For Debian and Ubuntu the app offers to install it, and asks first.

## Local terminals

Press **+** beside the tabs to pick a shell, or Ctrl+Shift+T for the one used last (or the one chosen in Settings). **Pin This PC to the sidebar** in the same menu keeps a row for it among the servers. A local tab shows the files of this PC where a server tab shows the files of the server.

- Terminals run with your normal rights, never elevated, and your shell profiles are not changed.
- Environment variables starting with `ELECTRON_`, `NODE_`, `npm_` or `DERMAGA_` are not handed to terminals.
- Closing a tab or the app asks first while a program is running, then ends it. A program that detaches itself completely (a daemon, a `tmux` server) keeps running, as in other terminals.
- **Follow**: on Linux it works for your shell. On Windows it works only if the prompt of your PowerShell or Command Prompt already reports the folder (OSC 9;9 or OSC 7). It does not work for WSL tabs; for those, the places button of This PC offers the home folders of the distribution.

## Linux

The `.deb` is the simplest: it installs a menu entry and, on Ubuntu 24.04 and newer, the AppArmor profile that lets Chromium's sandbox start. Remove it with `sudo apt remove dermaga`.

The AppImage needs FUSE (`fusermount3` or `fusermount`). Chromium's sandbox is never switched off, so on systems that restrict unprivileged user namespaces (Ubuntu 23.10 and newer do) the AppImage says it cannot start until you allow it. Keep it at a fixed place, then create `/etc/apparmor.d/dermaga-appimage` with that path:

```
abi <abi/4.0>,
include <tunables/global>

profile dermaga-appimage "/home/you/Applications/Dermaga.AppImage" flags=(unconfined) {
  userns,
}
```

and load it with `sudo apparmor_parser -r /etc/apparmor.d/dermaga-appimage`.

Passwords can be saved only when a keyring (GNOME Keyring or KWallet) is running. Importing from PuTTY's registry and WSL connections are Windows features; importing an MTPuTTY file works everywhere. A new version is announced, and the button opens the release page.

## Updates

The installed app looks for a newer version a few seconds after its window appears, at most once a day. It asks `https://api.github.com/repos/fanferly/lumiera-releases/releases` for the list of releases. No data about you, your servers or your files is sent; GitHub sees an ordinary request from your network address, as for any web page, and applies its own privacy statement.

All releases so far are pre-releases. Settings > Updates has **Include pre-releases**, on by default; with it off, only full releases are offered.

To switch it off, open Settings > Updates and untick **Check for updates automatically**. **Check now** there asks at any time. A copy run from source does not check by itself.

When there is a newer version, **Update available** in the strip at the bottom offers **What's new**, **Update**, **Later** and **Skip this version**:

- Installed copy: Update downloads the installer from that release, checks its size and its SHA-256 against `SHA256SUMS.txt`, asks before closing open sessions, then installs and starts the app again. Downloads go over HTTPS to GitHub only.
- Portable copy and Linux: the button opens the release page in your browser.

The checksum catches a damaged or swapped download, but it comes from the same release as the installer, and the files are not code-signed: it is no protection if the release account itself is taken over.

## Shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+Shift+T | New local terminal (the shell used last) |
| Ctrl+Shift+W | Close tab |
| Ctrl+Tab, Ctrl+Shift+Tab | Next or previous tab |
| Alt+1 to Alt+8, Alt+9 | That tab; the last tab (can be turned off in Settings if a program in the terminal uses these keys) |
| Ctrl+Shift+F | Find in the terminal |
| Ctrl+Shift+PageUp, Ctrl+Shift+PageDown | Move the tab left or right |
| Ctrl+Shift+D | Split the terminal (menu) |
| Ctrl+Shift+O | Go to the other pane |
| Ctrl+, | Settings |
| Ctrl+Shift+C, Ctrl+Shift+V | Copy and paste in the terminal |
| Ctrl+Shift+B | Collapse or expand the server list |
| Ctrl+Shift+E | Show or hide the file panel |
| Arrows, Home, End, Enter, Del, Shift+F10 | Choose, open, close and menu of a tab (on the tab bar) |
| Enter, Backspace | Open; up one folder (file lists) |
| F2, F4, F5, Del | Rename, edit, refresh, delete (file lists) |
| Shift+F5, Shift+F6 | Duplicate, move on the server |

A bar between two areas can be dragged, moved with the arrow keys once it has the focus (Tab), and double-clicked for its default size.

## Passwords and host keys

- Saving a password or key passphrase is optional. Saved ones are encrypted with Electron `safeStorage` (Windows DPAPI tied to your Windows account, or the key in your Linux keyring) and kept in `secrets.json` in the data folder. If encryption is not available, nothing is saved; there is no plain text fallback.
- A saved password is only used by the main process to sign in. It is never sent back to the window.
- Other programs running under your Windows account can use DPAPI too. Saved passwords are only as safe as that account.
- A new server's host key is shown with its SHA256 fingerprint and must be trusted by you. If a known server's key changes, the connection is refused; you have to remove the saved key yourself (Settings > Security) before connecting again.
- Importing from PuTTY or MTPuTTY never imports passwords.
- The import preview shows each entry's sign-in method, key file, legacy algorithms and start folder. Key files and legacy settings from a file are only taken over when you tick the box for it (it is ticked for your own PuTTY sessions). A key file on a network path is never imported.
- On Windows, before a key file on a network path is opened the app asks, because Windows may send your sign-in to that computer. The answer is remembered for that exact path.
- A link to a file inside a folder that is uploaded or downloaded is only followed when you say so.
- Sign-in questions from a server are marked as its message, and limited in number and length.
- Exported connection files have no passwords unless you ask for them; then they are encrypted with a file password (scrypt and AES-256-GCM), which cannot be recovered.

Data is kept in `%APPDATA%\Dermaga\` on Windows and `~/.config/Dermaga/` on Linux. To report a security problem, see [SECURITY.md](SECURITY.md).

## Known limits

- Two terminal panes at most. No SSH agent, jump host or port forwarding.
- Updates are offered, not installed on their own; a portable copy has to be replaced by hand.
- Starting can take long on some computers for reasons outside the app, such as virus scanning. Settings > About > Startup times shows where the time went.
- `.ppk` keys work only in PPK version 2 format (RSA or DSS). Convert others in PuTTYgen with Conversions > Export OpenSSH key.
- Older servers may need the "legacy algorithms" option of the connection.
- Following the terminal folder of a server needs Linux on the server and does not work inside `screen` or `tmux`.
- Editing a server file works through a local working copy in the `edit` folder of the data folder, for files up to 100 MB. No editing with `sudo`.
- Folders are not synchronised or compared, and files are not transferred directly between two servers.

## Build

Needs Node.js 22.12 or newer.

```
git clone https://github.com/fanferly/dermaga.git
cd dermaga
npm ci
npm start          # run from source
npm run dist       # Windows installer and zip in dist/
npm run dist:linux # AppImage and .deb in dist/ (on Linux)
```

On Linux, `npm ci` compiles the terminal library (`node-pty`) and needs `python3`, `make` and a C++ compiler.

Both also rewrite `THIRD_PARTY_NOTICES.txt`. `npm run dist` works on Windows and on Linux. The icons in `src/renderer/icons.js` are written by `npm run icons` from the `lucide-static` package.

## Test

The full tests run on Linux **as root**: they start a private OpenSSH `sshd` on a random port of `127.0.0.1` with a temporary user, and remove both afterwards. Use a test machine or a container. They need `openssh-server`, `vim`, `screen` and `xvfb`.

```
npm test           # core tests
npm run test:ui    # the real app, under xvfb
```

To test a packaged build: `DERMAGA_APP=dist/win-unpacked/resources/app.asar npm run test:ui`.

On Windows, `npm test` runs the tests that do not need Linux and reports the others as skipped. `npm run test:windows` is a smoke test of the packaged app (run `npm run dist` first); it uses a temporary profile and temporary files.

`xvfb-run -a npm run test:linux -- /usr/bin/dermaga` starts an installed Linux package as a normal user and checks that the sandbox is on and a local terminal works. It takes the path of an AppImage too.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Dermaga Next

A second version of the same program, written with Rust and Tauri, is being built in `rust/` (branch `rust`). It shows the same window and keeps its own data; it can import from Dermaga, which it only reads. WSL connections, automatic updates and Linux packages are not in it yet. To build it: `npm ci`, `npm ci --prefix rust`, then `npx tauri build` in `rust/`.

## License

Copyright (C) 2026 Lumiera (fanferly).

Dermaga is free software: you can redistribute it and/or modify it under the terms of the [GNU General Public License](LICENSE), either version 3 of the License, or (at your option) any later version. It comes with no warranty. Licenses of the included libraries are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

The names and logos of Lumiera and Dermaga (including the files in `src/renderer/logos`) are not covered by the license.
