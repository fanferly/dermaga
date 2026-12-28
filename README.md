# Dermaga

by Lumiera

SSH terminal and SFTP file manager in one window, for Windows. One sign-in per server.

![Dermaga with a terminal above, files of this PC on the left and files of the server on the right](docs/screenshot.png)

- Saved servers in folders, with search. Import from PuTTY and MTPuTTY; export and import connection files.
- Terminal tabs with find, copy and paste, and Reconnect.
- File panel for the server, optionally beside a panel for this PC. Upload, download, drag between the panels, a transfer queue, permissions, Duplicate and Move to.
- Edit server files in your own editor; each save is uploaded. Files on this PC open in the same editor.
- The file panel can follow the folder of the terminal (Linux servers).
- WSL distributions work as connections, with no password and no open port.

## Download

Get the latest `dermaga-v...` release from [lumiera-releases](https://github.com/fanferly/lumiera-releases/releases), where all Lumiera apps are published.

| File | Use |
| --- | --- |
| `Dermaga-Setup-<version>.exe` | Installer. |
| `Dermaga-<version>-win-x64.zip` | Portable. Unzip and run `Dermaga.exe`. |
| `SHA256SUMS.txt` | Checksums of the two files above. |

The files are not code-signed, so SmartScreen may show a warning the first time.

## Requirements

- Windows 10 or 11, 64-bit.
- A server with SSH; the file panel needs SFTP.
- For WSL connections, `openssh-server` inside the distribution. For Debian and Ubuntu the app offers to install it, and asks first.

## Passwords and host keys

- Saving a password or key passphrase is optional. Saved ones are encrypted with Electron `safeStorage` (Windows DPAPI, tied to your Windows account) and kept in `%APPDATA%\Dermaga\secrets.json`. If encryption is not available, nothing is saved; there is no plain text fallback.
- A saved password is only used by the main process to sign in. It is never sent back to the window.
- Other programs running under your Windows account can use DPAPI too. Saved passwords are only as safe as that account.
- A new server's host key is shown with its SHA256 fingerprint and must be trusted by you. If a known server's key changes, the connection is refused; you have to remove the saved key yourself before connecting again.
- Importing from PuTTY or MTPuTTY never imports passwords.
- Exported connection files have no passwords unless you ask for them; then they are encrypted with a file password (scrypt and AES-256-GCM), which cannot be recovered.

Data is kept in `%APPDATA%\Dermaga\`. To report a security problem, see [SECURITY.md](SECURITY.md).

## Known limits

- No split terminal, SSH agent, jump host, port forwarding or auto-update.
- `.ppk` keys work only in PPK version 2 format (RSA or DSS). Convert others in PuTTYgen with Conversions > Export OpenSSH key.
- Older servers may need the "legacy algorithms" option of the connection.
- Following the terminal folder needs Linux on the server and does not work inside `screen` or `tmux`.
- Editing a server file works through a local working copy in `%APPDATA%\Dermaga\edit\`. No editing with `sudo`.
- Folders are not synchronised or compared, and files are not transferred directly between two servers.

## Build

Needs Node.js 22.12 or newer.

```
git clone https://github.com/fanferly/dermaga.git
cd dermaga
npm ci
npm start          # run from source
npm run dist       # installer and zip in dist/
```

`npm run dist` also rewrites `THIRD_PARTY_NOTICES.txt`. It works on Windows and on Linux.

## Test

The full tests run on Linux **as root**: they start a private OpenSSH `sshd` on a random port of `127.0.0.1` with a temporary user, and remove both afterwards. Use a test machine or a container. They need `openssh-server`, `vim`, `screen` and `xvfb`.

```
npm test           # core tests
npm run test:ui    # the real app, under xvfb
```

To test a packaged build: `DERMAGA_APP=dist/win-unpacked/resources/app.asar npm run test:ui`.

On Windows, `npm test` runs the tests that do not need Linux and reports the others as skipped. `npm run test:windows` is a smoke test of the packaged app (run `npm run dist` first); it uses a temporary profile and temporary files.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 Lumiera (fanferly).

Dermaga is free software: you can redistribute it and/or modify it under the terms of the [GNU General Public License](LICENSE), either version 3 of the License, or (at your option) any later version. It comes with no warranty. Licenses of the included libraries are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

The Lumiera name and logo are not covered by the license.
