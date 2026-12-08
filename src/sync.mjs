import { join, dirname, relative, sep } from 'node:path'
import { mkdir, readdir, copyFile, lstat, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'
import { findDeletedLocally, localSessionStates, planSessionImports } from './reconcile-sessions.mjs'
import { sessionBusy, replaceLocalSession } from './local-writer.mjs'
import { compareSnapshots } from './session-comparison.mjs'
import { agentHomes, checkoutRoot, conflictPathFor, dataRoot, isTranscriptName, parseBackupPath, restoreDestination, sourceRoots, stripConflictSuffix, trackedBackups, REPOSITORY_PATTERN } from './backup-paths.mjs'
import { decodeTranscript, encodeLike } from './transcript-file.mjs'
import { COMMIT_IDENTITY, atomicBackupWrite, integrateRemote, openCheckout, run, validateMachine, validateRepository } from './repo-checkout.mjs'
import { ensureOutgoingHonorsExclusions, readExclusions, unresolvedExclusionSources } from './exclusions.mjs'
import { readResolutions } from './conflicts.mjs'
import { updateOwnCatalog } from './catalog.mjs'
import { readBackupSnapshot, scanLocalSessions, snapshotIdentity, stableRead, walk } from './snapshots.mjs'
import { prepareImportDirectory, readJson, writeJsonAtomic, writeNewFile } from './local-files.mjs'

export const DEFAULT_IDLE_MINUTES = 5
export const idleMilliseconds = config => Math.max(1, Number(config?.idleMinutes) || DEFAULT_IDLE_MINUTES) * 60000

// Local, uncommitted files next to the checkout: sessions this machine imported (so a session
// deleted before its next backup is still recognised as deleted here) and each session's local state.
export const ledgerPath = repository => `${checkoutRoot(repository)}.imported.json`
export const localStatePath = repository => `${checkoutRoot(repository)}.local-state.json`

// `busy` reasons from sessionBusy, mapped to what the status card shows.
function busyReason(text) {
  if (/recently modified/.test(text)) return 'not-idle'
  if (/open|references/.test(text)) return 'open'
  return 'other'
}

async function copyTranscripts(source, destination, decide, atomicRoot) {
  let entries
  try { entries = await readdir(source, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return 0; throw error }
  let count = 0
  for (const entry of entries) {
    const from = join(source, entry.name), to = join(destination, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) count += await copyTranscripts(from, to, decide, atomicRoot)
    else if (entry.isFile() && isTranscriptName(entry.name)) {
      const decision = await decide(to, from)
      if (decision === true) continue
      await mkdir(dirname(to), { recursive: true })
      if (Buffer.isBuffer(decision)) await atomicBackupWrite(atomicRoot, to, decision)
      else await copyFile(from, to)
      count++
    }
  }
  return count
}

export async function syncBackup(config) {
  const repository = validateRepository(config.repository)
  const machine = validateMachine(config.machine)
  const { root, git } = await openCheckout(repository, { machine })
  const branch = await git('branch', '--show-current')
  if (!branch) throw new Error('Backup repository has no checked-out branch.')
  const hasHead = await git('rev-parse', '--verify', 'HEAD').then(() => true, () => false)
  if (hasHead) await integrateRemote(git, root, machine)
  const dest = join(root, 'machines', machine)
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(machine)) throw new Error('This machine backup was removed. Choose a new machine name to resume backups.')
  const excluded = new Set(exclusions.files)
  const unresolved = unresolvedExclusionSources(exclusions)
  let deferredBackups = 0, excludedBackups = 0
  const deferredReasons = []
  const defer = (reason, source, path, detail, sessionId = null) => { deferredBackups++; deferredReasons.push({ sessionId, source, path, reason, detail }) }
  // Decide what to write to the backup for one local transcript: true skips it, bytes are written.
  const decide = async (path, sourcePath) => {
    const backupPath = relative(root, path).split(sep).join('/')
    if (excluded.has(backupPath)) return true
    const source = backupPath.split('/')[2]
    if (unresolved.has(source)) { defer('other', source, sourcePath, 'An older deletion could not be matched to a session, so new backups of this agent wait.'); return true }
    const raw = await stableRead(sourcePath).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!raw) { defer('not-idle', source, sourcePath, 'The file changed while it was being read.'); return true }
    const bytes = decodeTranscript(raw, sourcePath)
    const identity = bytes && sessionIdentity(source, bytes)
    if (exclusions.sessions.length && !identity) { defer('unidentifiable', source, sourcePath, 'The transcript has no complete session identity.'); return true }
    if (identity && exclusions.sessions.includes(sessionIdentityHash(identity))) { excludedBackups++; return true }
    await prepareImportDirectory(root, path)
    let previousRaw
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Backup destination is not a regular file.')
      previousRaw = await readFile(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const previous = previousRaw && decodeTranscript(previousRaw, path)
    if (previous && bytes && compareSnapshots(previous, previous) !== 'incomplete') {
      const relation = compareSnapshots(previous, bytes)
      if (relation === 'incomplete') { defer('not-idle', source, sourcePath, 'The last record is incomplete; an agent is probably still writing it.', identity?.id); return true }
      if (relation === 'local-extends-remote') { defer('other', source, sourcePath, 'The local file is shorter than its backup.', identity?.id); return true }
      if (relation === 'conflict') {
        const preserved = conflictPathFor(path, createHash('sha256').update(previous).digest('hex'))
        try { await atomicBackupWrite(root, preserved, previousRaw, true) }
        catch (error) { if (error.code !== 'EEXIST' || !(await lstat(preserved)).isFile() || !(await readFile(preserved)).equals(previousRaw)) throw error }
      }
    }
    return raw
  }
  const missingSources = []
  let count = 0
  for (const { source, folder, root: from } of sourceRoots(config)) {
    try { if (!(await lstat(from)).isDirectory()) missingSources.push(from) }
    catch (error) { if (error.code === 'ENOENT') missingSources.push(from); else throw error }
    count += await copyTranscripts(from, join(dest, source, folder), decide, root)
  }
  if (count) await git('add', '--', `machines/${machine}`)
  await updateOwnCatalog(root, git, machine)
  if (await git('status', '--porcelain')) await git(...COMMIT_IDENTITY, 'commit', '-m', `Backup sessions from ${machine}`)
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureOutgoingHonorsExclusions(git, root)
      await git('push', '--set-upstream', 'origin', branch); break
    }
    catch (error) {
      if (attempt >= 2 || !/non-fast-forward|fetch first|rejected/i.test(error.stderr || '')) throw error
      await integrateRemote(git, root, machine)
    }
  }
  const incoming = await importSessions(config, { repository, root, git, machine, exclusions: await readExclusions(root), resolutions: await readResolutions(root) })
  return {
    ...incoming,
    count, root, missingSources, excluded: excludedBackups,
    deferred: incoming.deferred + deferredBackups,
    deferredReasons: [...deferredReasons, ...incoming.deferredReasons]
  }
}

async function readLedger(repository) {
  const { value, error } = await readJson(ledgerPath(repository), { sessions: {} })
  const valid = value && typeof value === 'object' && value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)
  return valid && !error ? { sessions: value.sessions } : { sessions: {}, error: error || `${ledgerPath(repository)} has an unexpected shape.` }
}

// Remember sessions written to this machine outside a sync (restores), like sync imports.
export async function recordImports(repository, entries) {
  if (!Object.keys(entries).length) return
  repository = validateRepository(repository)
  const ledger = await readLedger(repository)
  await writeJsonAtomic(ledgerPath(repository), { version: 1, sessions: { ...ledger.sessions, ...entries } })
}

// Bring sessions from other machines' backups to this machine: import the ones missing here and
// replace idle local copies that a backup extends. `only` restricts the writes to one session.
async function importSessions(config, { repository, root, git, machine, exclusions, resolutions, only = null }) {
  // Unidentified path-only exclusions make imports for that source unsafe.
  const unresolved = unresolvedExclusionSources(exclusions)
  const homes = agentHomes(config)
  const { snapshots: local, present } = await scanLocalSessions(config)
  const own = [], remote = []
  for (const path of await trackedBackups(git)) {
    const parsed = parseBackupPath(path)
    if (exclusions.machines.includes(parsed.machine) || exclusions.files.includes(path)) continue
    const snapshot = await readBackupSnapshot(root, path)
    if (snapshot) (parsed.machine === machine ? own : remote).push(snapshot)
  }
  const ledger = await readLedger(repository)
  const deleted = findDeletedLocally(own, local, present, ledger.sessions)
  const placeholders = [...unresolved].map(source => ({ source, path: '', local: true, bytes: Buffer.alloc(0) }))
  const plan = planSessionImports([...placeholders, ...local, ...remote], exclusions.sessions, resolutions, new Set(deleted.keys()))
  const unknownLocal = local.filter(snapshot => !snapshotIdentity(snapshot))
  const deferredReasons = []
  for (const item of plan.deferred) {
    if (item.path) deferredReasons.push({ sessionId: null, source: item.source, path: item.path, reason: 'unidentifiable', detail: 'A backup has no complete session identity.' })
    else if (unresolved.has(item.source)) deferredReasons.push({ sessionId: item.id, source: item.source, path: null, reason: 'other', detail: 'An older deletion could not be matched to a session.' })
    else {
      const blocking = unknownLocal.find(snapshot => snapshot.source === item.source)
      deferredReasons.push(blocking
        ? { sessionId: item.id, source: item.source, path: blocking.path, reason: 'unidentifiable', detail: 'A local transcript of this agent cannot be identified, so updates wait. Fix or move that file.' }
        : { sessionId: item.id, source: item.source, path: null, reason: 'other', detail: 'More than one local copy, or an incomplete record.' })
    }
  }
  const wanted = snapshot => !only || snapshotIdentity(snapshot)?.hash === only
  let imported = 0, skipped = 0, updated = 0
  const importedNow = {}
  for (const snapshot of plan.imports.filter(wanted)) {
    const sourceMachine = snapshot.path.split('/')[1]
    const destination = restoreDestination(config, stripConflictSuffix(snapshot.path), sourceMachine)
    await prepareImportDirectory(homes[snapshot.source], destination)
    if (await writeNewFile(destination, snapshot.raw)) {
      imported++
      const known = snapshotIdentity(snapshot)
      importedNow[known.hash] = { source: known.identity.source, sessionId: known.identity.id }
    } else skipped++
  }
  // Existing transcripts are replaced only while no writer is detected; the replaced bytes are kept.
  const idleMs = idleMilliseconds(config)
  const recoveryRoot = join(dataRoot(), 'replaced')
  for (const { identity, local: target, remote: source } of plan.updates.filter(update => wanted(update.remote))) {
    const busy = await sessionBusy(target.path, identity.id, idleMs)
    if (busy) { skipped++; deferredReasons.push({ sessionId: identity.id, source: identity.source, path: target.path, reason: busyReason(busy), detail: busy }); continue }
    if (await replaceLocalSession(target.path, target.raw, encodeLike(source.bytes, target.path), recoveryRoot)) updated++
    else { skipped++; deferredReasons.push({ sessionId: identity.id, source: identity.source, path: target.path, reason: 'not-idle', detail: 'The file changed while it was being replaced.' }) }
  }
  // The ledger forgets a session once this machine's own backup holds it, or it was deleted from the backup.
  const ownHashes = new Set(own.map(snapshotIdentity).filter(Boolean).map(known => known.hash))
  const sessions = Object.fromEntries(Object.entries({ ...ledger.sessions, ...importedNow }).filter(([hash]) => !ownHashes.has(hash) && !exclusions.sessions.includes(hash)))
  if (JSON.stringify(sessions) !== JSON.stringify(ledger.sessions) || ledger.error) await writeJsonAtomic(ledgerPath(repository), { version: 1, sessions })
  await writeJsonAtomic(localStatePath(repository), { version: 1, updatedAt: new Date().toISOString(), sessions: localSessionStates(local, [...own, ...remote], resolutions) })
  return {
    imported, updated,
    conflicts: plan.conflicts.length,
    deferred: plan.deferred.length + skipped + unresolved.size,
    deferredReasons,
    deletedLocally: [...deleted.values()].filter(entry => !exclusions.sessions.includes(entry.hash)),
    warnings: ledger.error ? [`The import ledger could not be read and was reset: ${ledger.error}`] : []
  }
}

// Pull now and bring one session to this machine, with every safety condition of a full sync.
export async function syncSession(config, hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Choose a session first.')
  const repository = validateRepository(config.repository)
  const machine = validateMachine(config.machine)
  const { root, git } = await openCheckout(repository, { pull: true, machine })
  const result = await importSessions(config, { repository, root, git, machine, exclusions: await readExclusions(root), resolutions: await readResolutions(root), only: hash })
  const deleted = result.deletedLocally.some(entry => entry.hash === hash)
  return { imported: result.imported, updated: result.updated, deletedLocally: deleted, deferredReasons: result.deferredReasons }
}

// Newest modification time (ms) of any local transcript; used to sync once sessions go quiet.
export async function latestTranscriptChange(config) {
  let latest = 0
  for (const { root } of sourceRoots(config)) {
    await walk(root, async path => {
      try { latest = Math.max(latest, (await lstat(path)).mtimeMs) } catch (error) { if (error.code !== 'ENOENT') throw error }
    })
  }
  return latest
}

// True when the backup repository has commits this machine has not fetched yet.
export async function remoteHasChanges(repository) {
  repository = String(repository || '').trim()
  if (!REPOSITORY_PATTERN.test(repository)) return false
  const root = checkoutRoot(repository)
  const git = (...args) => run('git', ['-C', root, ...args])
  let upstream, branch
  try { upstream = await git('rev-parse', '@{upstream}'); branch = await git('branch', '--show-current') } catch { return false }
  const remote = (await git('ls-remote', 'origin', `refs/heads/${branch}`)).split(/\s+/)[0]
  return !!remote && remote !== upstream
}

