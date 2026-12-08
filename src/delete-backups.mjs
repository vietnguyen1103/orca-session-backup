import { MACHINE_PATTERN, parseBackupPath, trackedBackups } from './backup-paths.mjs'
import { COMMIT_IDENTITY, openCheckout } from './repo-checkout.mjs'
import { pushHonoringExclusions, readExclusions, writeExclusions, EXCLUSIONS_FILE } from './exclusions.mjs'
import { catalogFile, removeCatalogEntries } from './catalog.mjs'
import { readBackupSnapshot, scanLocalSessions, snapshotIdentity } from './snapshots.mjs'
import { sessionBusy } from './local-writer.mjs'
import { moveToDeleted } from './deleted-store.mjs'
import { idleMilliseconds } from './sync.mjs'

const HASH = /^[a-f0-9]{64}$/
const belongsTo = (identity, target) => identity.source === target.source && (identity.id === target.id || identity.id.startsWith(`${target.id}/agent-`))

// Tracked backups of the given sessions: every copy on every machine, in any format, including
// conflict branches and Claude subagent transcripts. Returns path → identity hash, and the sessions.
async function sessionBackups(root, git, hashes) {
  const snapshots = []
  for (const path of await trackedBackups(git)) {
    const snapshot = await readBackupSnapshot(root, path)
    const known = snapshot && snapshotIdentity(snapshot)
    if (known) snapshots.push({ path, ...known })
  }
  const targets = new Map()
  for (const { hash, identity } of snapshots) if (hashes.has(hash)) targets.set(hash, identity)
  const matches = new Map()
  for (const { path, hash, identity } of snapshots) {
    if ([...targets.values()].some(target => belongsTo(identity, target))) matches.set(path, hash)
  }
  return { matches, targets }
}

// Local files of the given sessions on this machine (any format or folder, subagents included).
export async function localSessionFiles(config, targets) {
  const { snapshots } = await scanLocalSessions(config)
  const files = []
  for (const snapshot of snapshots) {
    const known = snapshotIdentity(snapshot)
    if (!known) continue
    for (const [hash, target] of targets) {
      if (belongsTo(known.identity, target)) files.push({ path: snapshot.path, hash, sessionId: known.identity.id, source: target.source, parentId: target.id })
    }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : 1)
}

async function commitRemoval(root, git, paths, exclusions, message) {
  await writeExclusions(root, exclusions)
  for (const path of paths) await git('rm', '-q', '--', path)
  await removeCatalogEntries(root, git, paths)
  await git('add', '--', EXCLUSIONS_FILE)
  await git(...COMMIT_IDENTITY, 'commit', '-m', message)
  await pushHonoringExclusions(git, root)
}

function excludeSessionFiles(exclusions, matches) {
  exclusions.files = [...new Set([...exclusions.files, ...matches.keys()])].sort()
  exclusions.sessions = [...new Set([...exclusions.sessions, ...matches.values()])].sort()
  for (const [path, hash] of matches) exclusions.sessionFiles[path] = hash
}

// Delete sessions from the backup on every machine in one commit and one push, and exclude them so
// no machine uploads them again. With `localToo`, this machine's local files of those sessions are
// then moved to the 7-day deleted/ store, only after the push succeeded and only when idle and
// closed. `expected` lets a caller refuse when the session or local file set changed since its
// preview.
export async function deleteSessions(config, hashes, { localToo = false, expected = null } = {}) {
  const wanted = new Set(Array.isArray(hashes) ? hashes : [])
  if (!wanted.size || [...wanted].some(hash => typeof hash !== 'string' || !HASH.test(hash))) throw new Error('Choose at least one session.')
  const { root, git } = await openCheckout(config.repository, { pull: true })
  const { matches, targets } = await sessionBackups(root, git, wanted)
  if (!matches.size) throw new Error('The selected sessions are no longer in the backup. Refresh and try again.')
  const local = localToo ? await localSessionFiles(config, targets) : []
  if (expected) {
    const same = (a, b) => a.length === b.length && [...a].sort().every((value, i) => value === [...b].sort()[i])
    if (expected.hashes && !same([...targets.keys()], expected.hashes)) throw new Error('The list of sessions changed since the preview. Preview again.')
    if (localToo && expected.localPaths && !same(local.map(file => file.path), expected.localPaths)) throw new Error('The local files changed since the preview. Preview again.')
  }
  const exclusions = await readExclusions(root)
  excludeSessionFiles(exclusions, matches)
  await commitRemoval(root, git, [...matches.keys()], exclusions, targets.size === 1 ? 'Remove session backup' : `Remove ${targets.size} session backups`)
  const result = { removed: matches.size, sessions: targets.size, local: { moved: [], skipped: [] } }
  if (!localToo) return result
  const idleMs = idleMilliseconds(config)
  const bySession = new Map()
  for (const file of local) {
    const busy = await sessionBusy(file.path, file.sessionId, idleMs).catch(error => error.message)
    if (busy) { result.local.skipped.push({ path: file.path, reason: busy }); continue }
    if (!bySession.has(file.hash)) bySession.set(file.hash, { hash: file.hash, sessionId: file.parentId, source: file.source, files: [] })
    bySession.get(file.hash).files.push(file.path)
  }
  for (const session of bySession.values()) {
    const moved = await moveToDeleted(session, { config })
    result.local.moved.push(...moved.moved.map(file => file.original))
    result.local.skipped.push(...moved.skipped)
  }
  return result
}

// Delete one backup path or a whole machine (`machines/<machine>`). A path that names a session
// removes that session everywhere; an unidentifiable path is removed on its own.
export async function deleteBackup(repository, target) {
  const isMachine = typeof target === 'string' && target.startsWith('machines/') && MACHINE_PATTERN.test(target.slice(9))
  if (!isMachine && !parseBackupPath(target)) throw new Error('The selected backup no longer exists. Refresh and try again.')
  const { root, git } = await openCheckout(repository, { pull: true })
  const files = await trackedBackups(git)
  if (isMachine) {
    const machine = target.slice(9)
    const matches = files.filter(file => file.startsWith(target + '/'))
    if (!matches.length) throw new Error('The selected backup no longer exists. Refresh and try again.')
    const exclusions = await readExclusions(root)
    exclusions.machines = [...new Set([...exclusions.machines, machine])].sort()
    await writeExclusions(root, exclusions)
    for (const file of matches) await git('rm', '-q', '--', file)
    await git('rm', '-q', '--ignore-unmatch', '--', catalogFile(machine))
    await git('add', '--', EXCLUSIONS_FILE)
    await git(...COMMIT_IDENTITY, 'commit', '-m', 'Remove machine backup')
    await pushHonoringExclusions(git, root)
    return { removed: matches.length }
  }
  if (!files.includes(target)) throw new Error('The selected backup no longer exists. Refresh and try again.')
  const known = snapshotIdentity(await readBackupSnapshot(root, target))
  if (known) {
    const { matches } = await sessionBackups(root, git, new Set([known.hash]))
    const exclusions = await readExclusions(root)
    excludeSessionFiles(exclusions, matches)
    await commitRemoval(root, git, [...matches.keys()], exclusions, 'Remove session backup')
    return { removed: matches.size }
  }
  const exclusions = await readExclusions(root)
  exclusions.files = [...new Set([...exclusions.files, target])].sort()
  await commitRemoval(root, git, [target], exclusions, 'Remove session backup')
  return { removed: 1 }
}
