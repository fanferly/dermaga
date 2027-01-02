# Dermaga Next: what changed

Dermaga Next is the new build of Dermaga, made to start quickly and use less memory. It is installed
beside Dermaga 0.6.0 and does not change its data.

## 0.3.0 (in progress)

- A Delete button on both file panels.
- The cursor of a terminal with nothing going on stops blinking after 15 seconds, so an idle window
  does less work. It blinks again when you type or when there is new output.
- "Full details on GitHub" under "What's new".
- The welcome page lists favorites first, then the servers you use often, then the ones used last.
- "Reopen tabs from last time" on the welcome page: each tab connects when you first open it, with
  the folders and the split as they were.
- A small picture of the system on tabs, server rows and panel heads. A server's system is found
  out once you connect.
- One message when an upload, a download or the saving of an edited file is done or fails; what has
  arrived lights up in the file list. A notification also comes for these while the window is not in
  front.
- Copy files from one server to another: Ctrl+C and Ctrl+V, "Copy to server" in the menu, or "This PC"
  switched to another open server, with arrows and dragging between the two. The files pass through the
  app's memory only, nothing is saved on your computer, and the servers never log in to each other.

## 0.2.0

- Transfers with pause, resume and retry, both ways: by buttons, by dragging between the panels or
  by dropping from Explorer.
- New folder, rename, delete, permissions, duplicate, move and Properties on the server.
- The This PC panel, and editing server files in your own editor with the saved changes uploaded.
- A welcome page, Alt+1 to Alt+9 for the tabs, and the Local button that stays on a narrow toolbar.
- A small window with the logo while a slow first start has nothing else to show.

## 0.1.0

- SSH terminals in tabs and side by side, with saved servers in groups and favorites.
- Terminals of this computer: PowerShell and Command Prompt.
- A file panel for the server.
- Import of the servers and passwords saved by Dermaga 0.6.0.
