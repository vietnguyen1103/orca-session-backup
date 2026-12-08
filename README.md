# Session Backup

![Two computers syncing AI chat sessions through a private repository](assets/hero.webp)

If you find this plugin useful, please give the repository a star on GitHub. ⭐

Session Backup copies your Codex and Claude Code chat transcripts to a private GitHub repository
and keeps every machine you use in step, so you can finish a conversation on one computer and
continue it on another.

It is not real-time: machines exchange sessions on a schedule and shortly after a session goes
quiet. Continue a session on one machine at a time. Using the same session on two machines at once
creates two branches that you then have to choose between.

## Quick start

1. Install the plugin: in Orca, open **Settings → Plugins**, search for **Session Backup** and
   approve the requested full access, or run `orca plugin install vietnguyen1103/orca-session-backup`.
2. Install [Git](https://git-scm.com/downloads) and [GitHub CLI](https://cli.github.com), then run
   `gh auth login`.
3. Create an empty private repository for the backups, for example
   `gh repo create me/agent-sessions --private`.
4. In **Settings → Session Backup**, set **Private GitHub repository (owner/repo)** and a
   **Unique machine name** for this computer (for example `laptop`). Leave the Codex and Claude
   homes empty unless they live somewhere other than `~/.codex` and `~/.claude`.
5. Open the **Session Backups** panel (database icon in the right sidebar) and select
   **Check setup**. Fix anything marked ✗ (each item shows the command or setting that fixes it)
   until every item is ✓.

The first sync starts automatically. Afterwards the status bar item shows the result; select it to
sync now. Repeat steps 1, 2, 4 and 5 on each other computer, with its own machine name and the
same repository. Sync only runs while Orca and the plugin are running.

## Continuing a session on another machine

![Finish the turn, wait for both machines to sync, then resume on the other machine](assets/continue.webp)

1. On the first machine, let the agent finish its turn and leave the session.
2. Wait until the status shows a successful sync on both machines. A sync runs a few minutes after
   a session goes quiet, when another machine has pushed (checked every two minutes), at the full
   sync interval, and when you select **Sync now**.
3. On the second machine, open **Sessions** in the panel, filter by machine, date or text, and find
   the session.
4. Select **Resume** on the session and run the command it shows in a terminal. It is
   `cd '<project>' && claude --resume <id>` or `codex resume <id>`; the `cd` is left out when the
   project folder does not exist on this machine.

Only transcripts are synced. Project code and worktrees move separately with Git; check out the
same branch on the second machine before resuming. Whether `claude --resume` finds a session whose
project folder has a different path on the second machine has not been verified for this release.

## Troubleshooting

The panel's setup checklist and the status bar tooltip show the first problem and its fix. Details
of failed commands are in the plugin log.

| Symptom | Cause | Fix |
|---|---|---|
| Git is not installed or not on PATH. | `git` is missing. | Install Git from https://git-scm.com/downloads, then restart Orca. |
| GitHub CLI (gh) is not installed or not on PATH. | `gh` is missing. | Install GitHub CLI from https://cli.github.com, then restart Orca. |
| GitHub CLI is not logged in. | `gh` has no login, or it expired. | `gh auth login` |
| No backup repository is set. / "…" is not an owner/repo name. | The repository setting is empty or malformed. | Set **Private GitHub repository (owner/repo)**, for example `me/agent-sessions`. |
| Repository … was not found, or this GitHub account cannot see it. | The repository does not exist, or `gh` is logged in as another account. | `gh repo create owner/repo --private`, or check `gh auth status`. |
| Repository … is public. Transcripts can contain secrets, so sync stays off. | The repository is not private. | `gh repo edit owner/repo --visibility private --accept-visibility-change-consequences` |
| No machine name is set. / "…" is not a valid machine name. | The machine setting is empty or has other characters. | Use up to 64 letters, numbers, hyphens or underscores, starting with a letter or number. |
| The backup of machine "…" was deleted, so that name cannot sync again. | That machine's backup was deleted from the panel. | Choose a new machine name. |
| Codex / Claude transcript folder … does not exist; … sessions are skipped. | That agent is not installed here, or uses another home. (Warning only.) | Set **Codex home** or **Claude home** if it lives elsewhere. |
| Neither Codex nor Claude transcript folders exist, so there is nothing to back up. | Neither agent home was found. | Set **Codex home** or **Claude home**. |
| `git …` timed out after 120 seconds. | The network to GitHub is slow or down. | Check the connection, then select **Sync now** again. |
| GitHub rejected the push of the backup. | Another machine pushed at the same moment, or this account cannot push. | Select **Sync now** again; if it keeps failing, check push access to the repository. |
| Deferred: … (in the status details) | A local session is still in use, or has changed within the idle period. | Nothing; the next sync after the session goes idle applies the update. |
| Conflicts section appears | The same session was continued on two machines. | Pick a branch to continue everywhere, or prepare an isolated snapshot (see Conflicts below). |

## Security

- Transcripts can contain secrets: API keys, file contents, command output. Nothing is filtered or
  encrypted. Keep the repository private and restrict who can access it.
- Sync refuses to run unless `gh` reports the repository as private. It stays private only as long
  as its GitHub settings do.
- The session catalog (`catalog/<machine>.json`: titles, project paths, dates) is as sensitive as
  the transcripts.
- Deleting a session removes it from the current files, but Git history still contains it. Removing
  old copies needs a separate history rewrite.
- No force push is ever used.

## Reference

### Settings

| Setting | Default | Meaning |
|---|---|---|
| Private GitHub repository (owner/repo) | — | Where backups go. |
| Unique machine name | — | Folder name for this computer's backup, `machines/<machine>/`. |
| Full sync every N minutes | 30 | Scheduled full sync. |
| Sync N minutes after a session goes quiet (0 = off) | 2 | Sync after local transcripts stop changing. |
| Only replace a local session after it has been idle for N minutes | 5 | See replacement rules below. |
| Codex home / Claude home (optional) | `~/.codex`, `~/.claude` | Alternate agent homes. |

Commands: **Session Backup: Sync now** (also the status bar item) and **Session Backup: Open
panel**, which explains where the panel is and shows the current status.

### What is backed up

Codex `sessions` and `archived_sessions` (`.jsonl`, and `.jsonl.zst` when the Node.js running Orca
supports zstd) and Claude `projects` (`.jsonl`). Files are stored as they are on disk; compressed
transcripts are decompressed only to compare them. Other formats, other account homes and
Orca-native stores are not discovered. A missing source folder is reported and never treated as
deleted sessions.

### Replacement rules

When another machine has a longer version of a session that begins with exactly the local
transcript, sync replaces the local file with it. This only happens when all of the following hold;
otherwise the update is deferred to a later sync and the reason is shown:

- the local file has not changed for the idle period;
- no process has the file open and no process command line contains the session ID (Linux reads
  `/proc`; macOS uses `lsof` and `ps`; other platforms always defer);
- the file still has exactly the compared bytes just before the atomic rename.

The previous local copy is saved under `~/.local/share/orca-session-backup/replaced/`. A local
transcript in use is never overwritten. An agent that keeps a session open without holding its
file or naming its ID on its command line cannot be detected; its later writes follow the replaced
transcript, and the earlier version stays in the two locations above.

### Conflicts

When two machines extend the same session differently, the **Conflicts** section lists each branch.
**Continue branch N everywhere** records that branch as chosen: every machine replaces its copy with
it (under the replacement rules), and the other branches stay in the backup as
`.conflict-<sha256>.jsonl` (or `.jsonl.zst`) files. **Prepare isolated snapshot of branch N**
creates a separate agent home under `~/.local/share/orca-session-backup/branches/` with that branch
and shows a command to resume it there, leaving everything else untouched; it may need its own
login. Remove those homes by hand when done.

### Restore

The **Restore** section previews another machine's backup and restores all new sessions, or the
ones you select. A session already present here is never overwritten, and one file is restored per
session. Rows in **Sessions** also offer **Restore** and **Sync** (sync this session now).

### Deleted on this machine

A session that this machine backed up or imported, and that is now gone from its local folders, is
treated as deleted here on purpose: it is not imported back. The panel lists these under **Deleted
on this machine** with a button to restore them. Imports are recorded in a ledger next to the
checkout (`<checkout>.imported.json`) so that sessions this machine never wrote are recognised too.

### Exclusions and deletion

**Manage and delete** removes a session's backups on every machine (all copies with the same
session ID, conflict branches and Claude subagent transcripts), a single unidentifiable file, a
whole machine's backup, or all sessions older than N months after you type the count to confirm.
Deletions are recorded in a shared exclusion list so that no machine uploads them again; a deleted
machine name cannot sync again. Every computer must run a version that honours exclusions.

With **Also delete the local transcripts on this machine** on, the local files are moved, after the deletion is pushed, to
`~/.local/share/orca-session-backup/deleted/` and kept for 7 days. **Recently deleted** in the panel
puts them back. Existing files are never overwritten, and a deleted copy that differs from the file
now at its path stays in the list. Entries older than 7 days are removed automatically.
Files in use are skipped.

### Data folders

Everything local lives in `~/.local/share/orca-session-backup/`:

| Folder | Contents |
|---|---|
| `<hash>/` | The checkout of the backup repository, one per repository. |
| `replaced/` | Local transcripts saved before a replacement. |
| `branches/` | Isolated agent homes prepared from a conflict branch. |
| `deleted/` | Local copies removed with a deletion, kept 7 days. |

If the plugin is interrupted during its own Git work, the next sync recovers it; copies of changed
checkout files are kept in the checkout's `.git/session-backup-recovery/`. Other uncommitted
changes in the checkout stop the sync until you inspect them. A failed push keeps its local commit,
and the next sync retries. Commits use the identity `Session Backup <session-backup@localhost>`, so
no Git configuration is needed.
