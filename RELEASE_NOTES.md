SSH terminal and SFTP file manager in one window, for Windows 10 and 11 (64-bit).

New in 0.4.0:

- **Update notice**: the app says when a newer version is out. An installed copy can download, check and install it after you click Update; a portable copy opens the release page. The check can be switched off in About.
- **Easier resizing**: the bars between areas are caught over 12 px, work with the arrow keys, and a double click restores the default size. A double click on the terminal bar now restores its default height; drag the bar to the top to close the terminal.
- **Collapse** the server list to a narrow strip (Ctrl+Shift+B) or the file panel, by button or by dragging.
- **Icon buttons** with tooltips in the toolbars.
- **Startup**: the window appears as soon as it is created. About shows how long each step of starting took, with a button to copy it.
- Smaller downloads: only the English language files of the runtime are included.
- Fixed: a folder list arriving late could put the typed path after the old one.

Also new since 0.3.0 (version 0.3.1 was not published):

- **Edit files on this PC**: double-click, F4 or the right-click menu (Edit, Edit with) opens the file itself in your editor. Files are opened as text, never run; large or binary files ask first.
- The This PC list is read again when you return to the window.
- Dermaga is now open source under GPL-3.0-or-later.

Downloads:

- **Dermaga-Setup-0.4.0.exe**: installer.
- **Dermaga-0.4.0-win-x64.zip**: portable. Unzip the whole folder first, then run `Dermaga.exe`.

The files are not code-signed, so SmartScreen may show a warning the first time. `SHA256SUMS.txt` lists their checksums.

Source code: https://github.com/fanferly/dermaga
