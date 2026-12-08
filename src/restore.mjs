import { readFile } from 'node:fs/promises'
import { compareSnapshots } from './session-comparison.mjs'
import { maximalBranches, resolvedTarget } from './reconcile-sessions.mjs'
import { agentHomes, parseBackupPath, restoreDestination, stripConflictSuffix, trackedBackups } from './backup-paths.mjs'
import { decodeTranscript } from './transcript-file.mjs'
import { openCheckout, validateMachine } from './repo-checkout.mjs'
import { readExclusions } from './exclusions.mjs'
import { readResolutions } from './conflicts.mjs'
import { readBackupSnapshot, scanLocalSessions, snapshotIdentity } from './snapshots.mjs'
import { prepareImportDirectory, writeNewFile } from './local-files.mjs'
import { recordImports } from './sync.mjs'

// Each backup of `machine` with its state on this machine. A session is `new` when no local file
// has its identity, wherever that file lives (archived, compressed or at another path), so a
// restore never creates a second local copy. Unidentifiable backups fall back to their path.
async function restoreItems(config, root, git, machine) {
  const paths = (await trackedBackups(git)).filter(path => path.startsWith(`machines/${machine}/`))
  const { snapshots: local } = await scanLocalSessions(config)
  const localByHash = new Map()
  for (const snapshot of local) {
    const known = snapshotIdentity(snapshot)
    if (known && !localByHash.has(known.hash)) localByHash.set(known.hash, snapshot)
  }
  const items = []
  for (const path of paths) {
    const snapshot = await readBackupSnapshot(root, path)
    if (!snapshot) continue
    const known = snapshotIdentity(snapshot)
    const destination = restoreDestination(config, stripConflictSuffix(path), machine)
    let localBytes = known && localByHash.get(known.hash)?.bytes, unreadable = false
    if (!localBytes) {
      try { localBytes = decodeTranscript(await readFile(destination), destination); unreadable = !localBytes }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    let state = unreadable ? 'conflict' : 'new'
    if (localBytes) {
      const relation = compareSnapshots(localBytes, snapshot.bytes)
      state = localBytes.equals(snapshot.bytes) ? 'identical' : relation === 'incomplete' ? 'conflict' : relation
    }
    items.push({ path, state, destination, snapshot, hash: known?.hash || null, sessionId: known?.identity.id || null, source: snapshot.source })
  }
  return items
}

const publicItem = ({ path, state, hash, sessionId, source }) => ({ path, state, hash, sessionId, source })

export async function previewRestore(config, machine) {
  machine = validateMachine(machine, 'Choose a source machine.')
  const { root, git } = await openCheckout(config.repository, { pull: true })
  return (await restoreItems(config, root, git, machine)).map(publicItem)
}

// Restore backups of `machine` to this machine without overwriting anything. `selection` is
// 'all-new' or a list of backup paths; sessions already on this machine are skipped.
export async function restoreSessions(config, machine, selection) {
  machine = validateMachine(machine, 'Choose a source machine.')
  if (selection !== 'all-new' && (!Array.isArray(selection) || !selection.length)) throw new Error('Select at least one session.')
  const { root, git } = await openCheckout(config.repository, { pull: true })
  const items = await restoreItems(config, root, git, machine)
  if (!items.length && selection === 'all-new') throw new Error('Source machine not found in backup.')
  const byPath = new Map(items.map(item => [item.path, item]))
  let chosen
  if (selection === 'all-new') chosen = items.filter(item => item.state === 'new')
  else {
    chosen = []
    for (const path of new Set(selection)) {
      if (typeof path !== 'string' || !byPath.has(path)) throw new Error('Selected backup is unavailable; refresh and retry.')
      chosen.push(byPath.get(path))
    }
  }
  // One file per session: the version every other copy of it on that machine leads to.
  const sessions = new Map(), unidentified = []
  for (const item of chosen) {
    if (!item.hash) { unidentified.push(item); continue }
    if (!sessions.has(item.hash)) sessions.set(item.hash, [])
    sessions.get(item.hash).push(item)
  }
  let restored = 0, skipped = 0
  const recorded = {}
  const homes = agentHomes(config)
  const write = async item => {
    if (item.state !== 'new' && item.hash) { skipped++; return }
    await prepareImportDirectory(homes[item.source], item.destination)
    if (await writeNewFile(item.destination, item.snapshot.raw)) {
      restored++
      if (item.hash) recorded[item.hash] = { source: item.source, sessionId: item.sessionId }
    } else skipped++
  }
  for (const versions of sessions.values()) {
    const branches = maximalBranches(versions.map(item => ({ ...item, bytes: item.snapshot.bytes })))
    if (branches.length > 1) { skipped += versions.length; continue }
    skipped += versions.length - 1
    await write(byPath.get(branches[0].path))
  }
  for (const item of unidentified) await write(item)
  await recordImports(config.repository, recorded)
  return { restored, skipped }
}

export async function restoreSelected(config, machine, selected) {
  if (!Array.isArray(selected) || !selected.length) throw new Error('Select at least one session.')
  return restoreSessions(config, machine, selected)
}

// Restore every session of `config.restoreMachine` that is not on this machine yet.
export async function restoreBackup(config) {
  const machine = validateMachine(config.restoreMachine, 'Configure the source machine to restore.')
  const { restored } = await restoreSessions(config, machine, 'all-new')
  return { count: restored }
}

// "Restore to this machine" for a session deleted here: write the newest complete version (the
// chosen branch when there is one) at its original path, never overwriting a file.
export async function restoreDeletedSession(config, hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Choose a session first.')
  const { root, git } = await openCheckout(config.repository, { pull: true })
  const exclusions = await readExclusions(root)
  if (exclusions.sessions.includes(hash)) throw new Error('This session was deleted from the backup.')
  const versions = []
  for (const path of await trackedBackups(git)) {
    const parsed = parseBackupPath(path)
    if (exclusions.machines.includes(parsed.machine) || exclusions.files.includes(path)) continue
    const snapshot = await readBackupSnapshot(root, path)
    if (snapshot && snapshotIdentity(snapshot)?.hash === hash) versions.push(snapshot)
  }
  if (!versions.length) throw new Error('This session is no longer in the backup. Refresh and try again.')
  let target = resolvedTarget(versions, (await readResolutions(root))[hash])
  if (!target) {
    const branches = maximalBranches(versions)
    target = branches.length > 1 ? 'conflict' : branches[0]
  }
  if (target === 'conflict') throw new Error('This session has divergent versions. Choose one under Conflicts first.')
  const known = snapshotIdentity(target)
  const destination = restoreDestination(config, stripConflictSuffix(target.path), target.machine)
  await prepareImportDirectory(agentHomes(config)[target.source], destination)
  if (!(await writeNewFile(destination, target.raw))) throw new Error(`A file already exists at ${destination}; nothing was overwritten.`)
  await recordImports(config.repository, { [hash]: { source: target.source, sessionId: known.identity.id } })
  return { restored: 1, path: destination }
}
