import { defineCheck } from 'orca/testing'
import { okStatus, notSetUpChecks, sessionsList, conflict } from './panel-fixtures.mjs'

export default defineCheck({
  notSetUp: { storage: { backupStatus: { state: 'not-set-up', message: notSetUpChecks[3].message, fix: notSetUpChecks[3].fix, preflight: notSetUpChecks } }, requests: { 'preflight.run': { ok: false, checks: notSetUpChecks }, 'deleted.list': [] } },
  healthy: { storage: { backupStatus: okStatus }, requests: { 'sessions.list': sessionsList, 'backups.list': { files: [], conflicts: [] }, 'deleted.list': [] } },
  conflict: { storage: { backupStatus: { ...okStatus, state: 'attention', counts: { ...okStatus.counts, conflicts: 1 } } }, requests: { 'sessions.list': sessionsList, 'backups.list': { files: [], conflicts: [conflict] }, 'deleted.list': [] } }
})
