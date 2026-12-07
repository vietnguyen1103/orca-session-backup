# Session Backup

If you find this plugin useful, please give the repository a star on GitHub. ⭐

This Orca plugin backs up local Codex and Claude Code JSONL transcripts to a private GitHub repository. It also imports unambiguous complete sessions missing locally from other machines. Existing sessions are never overwritten; restore can also copy missing transcripts from a selected machine.

Supported chat transcripts remain on your local machine and are backed up to the private GitHub repository you configure. The plugin does not encrypt or filter transcript contents; keep the repository private and restrict access to protect sensitive information.

Install from Orca Settings → Plugins by searching for Session Backup, or use `orca plugin install vietnguyen1103/orca-session-backup`. Review the requested full access before approving the plugin. Set the private GitHub repository (`owner/repo`), a unique machine name, and the interval under the plugin settings. Leave optional home paths empty for the default locations. The machine needs `git`, `gh`, GitHub authentication, and Git commit configuration. An empty repository is supported. Click the status bar item to sync immediately. Sync only runs while the plugin is enabled and Orca is running.

It copies `.jsonl` files from Codex `sessions` and `archived_sessions` and Claude `projects` into `machines/<machine>/`. After a successful push it imports missing sessions with identifiable, complete and mutually compatible snapshots. Divergent snapshots and remote extensions of existing local sessions are deferred. Unidentifiable local transcripts also defer imports for that agent, and older path-only exclusions defer all imports. Existing backups are retained when source files disappear. Other formats, additional account homes, remote machines, and Orca-native stores beyond these files are not discovered automatically. Configure alternate homes separately. Transcript contents can contain secrets; keep the repository private and restrict access. No filtering or encryption is applied.

The private visibility check uses `gh`; the repository remains private only as long as its GitHub settings do. Failed syncs are reported in the status bar and plugin logs. If an interrupted operation leaves uncommitted files in `~/.local/share/orca-session-backup/`, inspect and commit or remove them before retrying. Concurrent changes can require manual Git reconciliation; no force push is used. The plugin does not remove old backups.

To restore, set **Source machine name for restore** to the name used on the source computer, then run **Session Backup: Restore from another machine** from the command palette. Existing files are skipped, including newer versions, and source project paths may differ between machines; resume behavior is not guaranteed. Restore is manual.

## Manage backups

Open the **Session Backups** sidebar, select **Refresh**, select a machine, and filter/select a session. Choose **Delete session** or **Delete machine backup**, inspect the displayed target, and confirm. Only tracked session transcript backups are removed; local sessions remain unchanged. A shared exclusion list prevents updated plugins from re-uploading the selected session. A deleted machine name is excluded from future sync; choose a new name if needed. Upgrade every computer: older plugin versions do not honor exclusions and can re-upload deleted backups. A Git commit removes files from the current tree but older Git history still contains them. Removing those older copies requires a separate history rewrite.

When a deleted session has a complete, identifiable transcript, its exclusion also follows the session ID across paths and machines. Other existing backup copies are not deleted. Snapshots whose identity cannot be determined are deferred while identity exclusions exist, and pending offline commits containing excluded or unidentified transcripts stop rather than push. Existing path-only exclusions cannot retroactively identify a deleted session.

## Backup status and selective restore

In Session Backups, select Refresh to see the last sync result, missing source folders, and file counts per machine. Choose a machine and Preview restore to classify files as new, identical, or conflicting. Filter and page through sessions, then restore a selected new session; existing files are never overwritten.

Refresh also identifies divergent complete JSONL snapshots of the same Codex or Claude session across machines, including Codex archives. A warning lists the corresponding backup paths. Select a snapshot and choose **Prepare selected snapshot** to create a separate agent home with that snapshot and display a command for resuming it. The existing agent home and all backup branches are left intact. The separate home may need authentication and configuration; source project paths and agent indexes can differ, so resuming is not guaranteed. These separate homes are stored under `~/.local/share/orca-session-backup/branches/` and can be removed manually when no longer needed. Snapshots without a consistent session identifier or with incomplete or invalid records are not classified.

If a push fails, its local commit remains and the next scheduled sync retries. Concurrent changes to the exclusion list are merged. For complete, identifiable versions of the same session, conflicting backup updates retain both versions; other Git conflicts stop the sync and preserve the local commit for manual resolution. Uncommitted checkout changes still require manual inspection. Sync only runs while Orca and the plugin are running.
