// Public engine API. The implementation lives in job-based modules; this facade keeps one import path.
export { syncBackup, syncSession, latestTranscriptChange, remoteHasChanges, DEFAULT_IDLE_MINUTES, idleMilliseconds } from './sync.mjs'
export { restoreBackup, previewRestore, restoreSelected, restoreSessions, restoreDeletedSession } from './restore.mjs'
export { listBackups, prepareConflictBranch, resolveConflict } from './conflicts.mjs'
export { deleteBackup, deleteSessions, localSessionFiles } from './delete-backups.mjs'
