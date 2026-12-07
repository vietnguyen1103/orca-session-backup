# Session Backup

This Orca plugin backs up local Codex and Claude Code JSONL transcripts to a private GitHub repository. Restore copies missing transcripts from a selected machine into the local agent directories; existing files are never overwritten.

Install from Orca Settings → Plugins by searching for Session Backup, or use `orca plugin install vietnguyen1103/orca-session-backup`. Review the requested full access before approving the plugin. Set the private GitHub repository (`owner/repo`), a unique machine name, and the interval under the plugin settings. Leave optional home paths empty for the default locations. The machine needs `git`, `gh`, GitHub authentication, and Git commit configuration. An empty repository is supported. Click the status bar item to sync immediately. Sync only runs while the plugin is enabled and Orca is running.

It copies `.jsonl` files from Codex `sessions` and `archived_sessions` and Claude `projects` into `machines/<machine>/`. Existing backups are retained when source files disappear. Other formats, additional account homes, remote machines, and Orca-native stores beyond these files are not discovered automatically. Configure alternate homes separately. Transcript contents can contain secrets; keep the repository private and restrict access. No filtering or encryption is applied.

The private visibility check uses `gh`; the repository remains private only as long as its GitHub settings do. Failed syncs are reported in the status bar and plugin logs. If an interrupted operation leaves uncommitted files in `~/.local/share/orca-session-backup/`, inspect and commit or remove them before retrying. Concurrent changes can require manual Git reconciliation; no force push is used. The plugin does not remove old backups.

To restore, set **Source machine name for restore** to the name used on the source computer, then run **Session Backup: Restore from another machine** from the command palette. Existing files are skipped, including newer versions, and source project paths may differ between machines; resume behavior is not guaranteed. Restore is manual.
