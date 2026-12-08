import zlib from 'node:zlib'
import { lstat } from 'node:fs/promises'
import { syncBackup, syncSession, latestTranscriptChange, remoteHasChanges, previewRestore, restoreSessions, restoreSelected, restoreDeletedSession, listBackups, prepareConflictBranch, resolveConflict, deleteBackup, deleteSessions, localSessionFiles } from './backup.mjs'
import { runPreflight } from './preflight.mjs'
import { createJobQueue } from './job-queue.mjs'
import { readCatalog } from './catalog.mjs'
import { checkoutRoot } from './backup-paths.mjs'
import { openCheckout, run, validateRepository } from './repo-checkout.mjs'
import { localStatePath } from './sync.mjs'
import { readJson } from './local-files.mjs'
import { cleanupDeleted, listRecentlyDeleted, restoreDeleted } from './deleted-store.mjs'
import { bulkDeleteRefusal, previewOldSessions } from './session-filters.mjs'

const SETTING_KEYS = ['repository', 'machine', 'interval', 'autoSyncQuietMinutes', 'idleMinutes', 'codexHome', 'claudeHome']
const WATCH_MS = 30000, REMOTE_CHECK_MS = 120000, MIN_AUTO_SYNC_GAP_MS = 120000, MAX_REASONS = 50
const queue = createJobQueue()
let api, timer, watcher, syncedChange = 0, lastRemoteCheck = 0, lastSyncStart = 0

const messageOf = error => error?.userMessage || (error instanceof Error ? error.message : String(error))
const log = message => { try { api?.log ? api.log(message) : console.error(message) } catch { console.error(message) } }

async function readConfig() {
  const values = await Promise.all(SETTING_KEYS.map(key => api.settings.get(key)))
  return Object.fromEntries(SETTING_KEYS.map((key, i) => [key, values[i] ?? '']))
}

async function setStatusBar(update) {
  try { await api.host.call('statusBar.update', { id: 'backup', ...update }) } catch (error) { log(`Session Backup: status bar update failed: ${messageOf(error)}`) }
}

// Older plugin versions stored `success` / `unconfigured`; the panel reads one shape.
function normalizeStatus(value) {
  if (!value || typeof value !== 'object') return { state: 'not-set-up', message: 'Backup has not run yet.' }
  const state = { success: 'ok', unconfigured: 'not-set-up', unknown: 'not-set-up' }[value.state] || value.state
  const counts = value.counts || { backedUp: value.fileCount || 0, imported: value.imported || 0, updated: value.updated || 0, conflicts: value.conflicts || 0, deferred: value.deferred || 0, excluded: 0, deletedLocally: 0 }
  return { ...value, state, counts }
}

async function readStatus() { return normalizeStatus(await api.storage.get('backupStatus')) }

async function publishActivity() {
  await api.storage.set('backupActivity', { busy: queue.busy, current: queue.current, pending: queue.pending }).catch(() => {})
}

// Run a job in the queue and tell open panels while it runs.
async function enqueue(name, job) {
  const result = queue.run(name, async () => { await publishActivity(); return job() })
  await publishActivity()
  try { return await result } finally { await publishActivity() }
}

function summary(result) {
  const parts = [`backed up ${result.count}`, `imported ${result.imported}`, `updated ${result.updated}`]
  if (result.conflicts) parts.push(`${result.conflicts} conflict${result.conflicts === 1 ? '' : 's'}`)
  if (result.deferred) parts.push(`${result.deferred} deferred`)
  if (result.deletedLocally.length) parts.push(`${result.deletedLocally.length} deleted on this machine`)
  return `Synced: ${parts.join(', ')}.`
}

// One full sync. Called only from inside a queued job.
async function runSync() {
  lastSyncStart = Date.now()
  await cleanupDeleted({ log }).catch(error => log(`Session Backup cleanup: ${messageOf(error)}`))
  const config = await readConfig()
  const previous = await readStatus()
  const attemptAt = new Date().toISOString()
  const preflight = await runPreflight(config)
  if (!preflight.ok) {
    const { message, fix } = preflight.firstFailure
    const status = { ...previous, state: 'not-set-up', lastAttempt: attemptAt, preflight: preflight.checks, message, fix }
    await api.storage.set('backupStatus', status)
    await setStatusBar({ text: 'Set up Session Backup', tone: 'warning', tooltip: `${message}${fix ? ` Fix: ${fix}` : ''}` })
    return status
  }
  await setStatusBar({ text: 'Backing up…', tone: 'neutral', tooltip: 'Session Backup is syncing.' })
  try {
    const change = await latestTranscriptChange(config)
    const result = await syncBackup(config)
    // Files this sync imported or replaced are not new local activity.
    syncedChange = Math.max(syncedChange, result.imported || result.updated ? await latestTranscriptChange(config) : change)
    const counts = { backedUp: result.count, imported: result.imported, updated: result.updated, conflicts: result.conflicts, deferred: result.deferred, excluded: result.excluded, deletedLocally: result.deletedLocally.length }
    const attention = result.conflicts || result.deferred || result.deletedLocally.length
    const message = summary(result)
    for (const warning of result.warnings) log(`Session Backup: ${warning}`)
    const status = {
      state: attention ? 'attention' : 'ok', lastSuccess: attemptAt, lastAttempt: attemptAt, counts,
      deferredReasons: result.deferredReasons.slice(0, MAX_REASONS), missingSources: result.missingSources,
      deletedLocally: result.deletedLocally, warnings: result.warnings, preflight: preflight.checks, message, fix: null
    }
    await api.storage.set('backupStatus', status)
    await api.storage.set('lastResult', `${message} ${attemptAt}`)
    await setStatusBar({ text: attention ? 'Sync needs attention' : 'Backup synced', tone: attention ? 'warning' : 'success', tooltip: message })
    return status
  } catch (error) {
    const message = messageOf(error)
    if (error?.cause) log(`Session Backup: ${error.cause.message}`)
    log(`Session Backup: ${message}`)
    const status = { ...previous, state: 'error', lastAttempt: attemptAt, message, fix: error?.fix || null, preflight: preflight.checks }
    await api.storage.set('backupStatus', status)
    await api.storage.set('lastResult', `Backup failed: ${message}`)
    await setStatusBar({ text: 'Backup failed', tone: 'danger', tooltip: `${message}${error?.fix ? ` Fix: ${error.fix}` : ''}` })
    return status
  }
}

const sync = () => enqueue('sync', runSync)

// Sync soon after a local session stops being written, and when another machine pushed changes.
async function watch() {
  if (queue.busy || Date.now() - lastSyncStart < MIN_AUTO_SYNC_GAP_MS) return
  try {
    const config = await readConfig()
    const quietMinutes = Number(config.autoSyncQuietMinutes === '' ? 2 : config.autoSyncQuietMinutes)
    if (!config.repository || !config.machine || !(quietMinutes > 0)) return
    const latest = await latestTranscriptChange(config)
    if (latest > syncedChange && Date.now() - latest >= quietMinutes * 60000) return void await sync()
    if (Date.now() - lastRemoteCheck >= REMOTE_CHECK_MS) {
      lastRemoteCheck = Date.now()
      if (await remoteHasChanges(config.repository)) await sync()
    }
  } catch (error) { log(`Session Backup auto sync: ${messageOf(error)}`) }
}

async function schedule() {
  clearInterval(timer)
  clearInterval(watcher)
  watcher = setInterval(() => void watch(), WATCH_MS)
  const interval = Number(await api.settings.get('interval')) || 30
  timer = setInterval(() => void sync(), Math.max(1, interval) * 60000)
  void sync()
}

// The status bar item: sync, or explain what is missing. Orca shows the returned text.
async function statusBarCommand() {
  if (queue.busy) {
    await setStatusBar({ tooltip: 'Syncing, please wait.' })
    return 'Session Backup is syncing, please wait.'
  }
  const status = await sync()
  if (status.state === 'not-set-up') return `Set up Session Backup: ${status.message}${status.fix ? ` Fix: ${status.fix}` : ''} Open the Session Backups panel for the full checklist.`
  if (status.state === 'error') return `Session Backup failed: ${status.message}${status.fix ? ` Fix: ${status.fix}` : ''}`
  return status.message
}

async function openPanelCommand() {
  const status = await readStatus()
  const line = status.state === 'ok' || status.state === 'attention' ? status.message : `${status.message || ''}${status.fix ? ` Fix: ${status.fix}` : ''}`
  return `Open the Session Backups panel (database icon) in Orca's right sidebar. ${line}`.trim()
}

async function projectExistence(rows) {
  const known = new Map()
  for (const row of rows) {
    if (!row.project || known.has(row.project)) continue
    known.set(row.project, await lstat(row.project).then(info => info.isDirectory(), () => false))
  }
  return known
}

// Session rows from every machine's catalog, with this machine's local state. When the pull fails,
// the last checkout is read and marked stale.
async function listSessions(config) {
  const repository = validateRepository(config.repository)
  let root, git, stale = false, error = null
  try { ({ root, git } = await openCheckout(repository, { pull: true, machine: config.machine || null })) }
  catch (failure) {
    root = checkoutRoot(repository)
    const hasCheckout = await lstat(`${root}/.git`).then(() => true, () => false)
    if (!hasCheckout) throw failure
    git = (...args) => run('git', ['-C', root, ...args])
    stale = true; error = messageOf(failure)
  }
  const catalog = await readCatalog(root, git)
  const status = await readStatus()
  if (status.state === 'error') { stale = true; error ??= status.message }
  const { value: local } = await readJson(localStatePath(repository), { sessions: {} })
  const states = local?.sessions && typeof local.sessions === 'object' ? local.sessions : {}
  const deleted = new Set((status.deletedLocally || []).map(entry => entry.hash))
  const exists = await projectExistence(catalog.rows)
  const rows = catalog.rows.map(row => ({ ...row, state: deleted.has(row.hash) ? 'deleted-locally' : states[row.hash]?.state || (row.machine === config.machine ? 'identical' : 'only-remote'), projectExists: exists.get(row.project) || false }))
  const localLastAt = Object.fromEntries(Object.entries(states).filter(([, entry]) => entry.localMtime).map(([hash, entry]) => [hash, entry.localMtime]))
  return { rows, unidentifiable: catalog.unidentifiable, machines: catalog.machines, thisMachine: config.machine, stale, error, deletedLocally: status.deletedLocally || [], localLastAt }
}

async function previewOld(config, input) {
  const list = await listSessions(config)
  const preview = previewOldSessions(list.rows, { months: input?.months ?? 2, machines: Array.isArray(input?.machines) ? input.machines : [], sources: Array.isArray(input?.sources) ? input.sources : [], localLastAt: list.localLastAt })
  if (preview.error) throw new Error(preview.error)
  const targets = new Map(list.rows.filter(row => preview.hashes.includes(row.hash)).map(row => [row.hash, { source: row.source, id: row.sessionId }]))
  const localPaths = input?.localToo ? (await localSessionFiles(config, targets)).map(file => file.path) : []
  return { ...preview, localPaths }
}

export default function activate(orca) {
  api = orca
  log(`Session Backup: Node ${process.version}, zstd ${typeof zlib.zstdDecompressSync === 'function' ? 'available' : 'unavailable (.jsonl.zst transcripts are skipped)'}`)
  void cleanupDeleted({ log }).catch(error => log(`Session Backup cleanup: ${messageOf(error)}`))
  const handle = (name, job, queued = true) => orca.panels.handle(name, async input => {
    const config = await readConfig()
    return queued ? enqueue(name, () => job(config, input || {})) : job(config, input || {})
  })
  orca.panels.handle('backups.status', async () => ({ ...(await readStatus()), busy: queue.busy, current: queue.current, pending: queue.pending }))
  handle('preflight.run', config => runPreflight(config), false)
  // A full sync can outlast a panel request, so it is started here and reported through storage.
  orca.panels.handle('sync.now', async () => { void sync(); return { started: true, queuedBehind: queue.pending - 1 } })
  handle('backups.list', config => listBackups(config.repository))
  handle('sessions.list', config => listSessions(config))
  handle('restore.preview', (config, input) => previewRestore(config, input.machine))
  handle('restore.selected', (config, input) => restoreSelected(config, input.machine, input.selected))
  handle('restore.sessions', (config, input) => restoreSessions(config, input.machine, input.selection === 'all-new' ? 'all-new' : input.selected))
  handle('session.sync', (config, input) => syncSession(config, input.hash))
  handle('conflicts.prepare', (config, input) => {
    if (typeof input.path !== 'string') throw new Error('Choose a backup first.')
    return prepareConflictBranch(config.repository, input.path)
  })
  handle('conflicts.resolve', async (config, input) => {
    if (typeof input.path !== 'string') throw new Error('Choose a backup first.')
    const result = await resolveConflict(config.repository, input.path)
    return { ...result, status: await runSync() }
  })
  handle('backups.delete', (config, input) => {
    if (typeof input.target !== 'string') throw new Error('Choose a backup first.')
    return deleteBackup(config.repository, input.target)
  })
  handle('sessions.previewDelete', async (config, input) => {
    const list = await listSessions(config)
    const targets = new Map(list.rows.filter(row => input.hashes?.includes(row.hash)).map(row => [row.hash, { source: row.source, id: row.sessionId }]))
    return { hashes: [...targets.keys()], localPaths: input.localToo ? (await localSessionFiles(config, targets)).map(file => file.path) : [] }
  })
  handle('sessions.previewOld', (config, input) => previewOld(config, input))
  // Deletion re-checks what the person confirmed: the typed count and the exact previewed sessions
  // (and local files), so a list that changed in between is refused.
  handle('sessions.delete', async (config, input) => {
    const hashes = Array.isArray(input.hashes) ? input.hashes : []
    const localToo = input.localToo === true
    if (input.old) {
      const refusal = bulkDeleteRefusal(await previewOld(config, { ...input.old, localToo }), { typedCount: input.typedCount, hashes, localToo, localPaths: input.localPaths || [] })
      if (refusal) throw new Error(refusal)
    }
    return deleteSessions(config, hashes, { localToo, expected: { hashes, localPaths: localToo ? input.localPaths || [] : null } })
  })
  handle('deleted.list', () => listRecentlyDeleted(), false)
  handle('deleted.restore', (config, input) => restoreDeleted(input.folder, { config }))
  handle('deletedLocally.restore', (config, input) => restoreDeletedSession(config, input.hash))
  orca.commands.register('sync', () => statusBarCommand())
  orca.commands.register('open-panel', () => openPanelCommand())
  orca.settings.onDidChange(() => void schedule())
  void schedule()
}

export function deactivate() { clearInterval(timer); clearInterval(watcher) }
