Local terminals, SSH terminals and SFTP file manager in one window, for Windows 10 and 11 and for Linux (64-bit).

New in 0.5.1:

- **Import**: the preview shows each entry's sign-in method, key file, legacy algorithms and start folder. Key files and legacy settings from a file are only imported when you tick the box; network key files never are.
- **Key files on network paths** (Windows): the app asks before opening one.
- **Links in folders**: before uploading or downloading a folder with links to files, the app asks whether to skip them or copy what they point to.
- **Updates**: About has **Include pre-releases**.
- **Server sign-in questions** are marked as the server's message and limited in number and length.
- **Editing** is limited to files up to 100 MB.
- **Duplicate** says when a saved password or passphrase was copied too.
- **Transfers** stay in the order they were added, with separate Cancel and Retry buttons and a steadier speed.
- Long context menus scroll; messages in the corner are stacked, counted and kept above the bottom bars.
- New icon.
- Releases now have build provenance attestations and a CycloneDX component list; see SECURITY.md.

Downloads:

- **Dermaga-Setup-0.5.1.exe**: Windows installer.
- **Dermaga-0.5.1-win-x64.zip**: Windows portable. Unzip the whole folder first, then run `Dermaga.exe`.
- **Dermaga-0.5.1-linux-x64.deb**: Debian, Ubuntu and relatives.
- **Dermaga-0.5.1-linux-x64.AppImage**: other Linux systems. On Ubuntu 23.10 and newer it needs an AppArmor profile; see the README.

The files are not code-signed, so SmartScreen may show a warning the first time. `SHA256SUMS.txt` lists their checksums.

Source code: https://github.com/fanferly/dermaga
