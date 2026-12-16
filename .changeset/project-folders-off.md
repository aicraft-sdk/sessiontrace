---
"sessiontrace": minor
---

Privacy: sessiontrace no longer looks inside your project folders by default, so the Mac app stops triggering macOS folder-access prompts for Documents, Desktop and Downloads. A project is now the folder the session ran in. The new "Look inside project folders" setting (Settings, `projectFolders.read`, or `SESSIONTRACE_READ_PROJECT_FOLDERS`) brings back git worktree folding in the Work Log, project names for Cursor CLI sessions and Craftflow discovery. Scan roots you name for Craftflow keep working either way. The welcome screen explains this.
