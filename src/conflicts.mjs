import { join } from 'node:path'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { findSessionConflicts } from './session-conflicts.mjs'
import { sessionIdentityHash } from './session-identity.mjs'
import { resolvedTarget } from './reconcile-sessions.mjs'
import { SESSION_UUID_PATTERN, dataRoot, parseBackupPath, restoreDestination, stripConflictSuffix, trackedBackups } from './backup-paths.mjs'
import { COMMIT_IDENTITY, openCheckout } from './repo-checkout.mjs'
import { pushHonoringExclusions, readExclusions } from './exclusions.mjs'
import { readBackupSnapshot, snapshotIdentity } from './snapshots.mjs'
import { prepareImportDirectory } from './local-files.mjs'

export const RESOLUTIONS_FILE = '.session-backup-resolutions.json'

export function parseResolutions(text) {
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([key, entry]) => !/^[a-f0-9]{64}$/.test(key) || !entry || typeof entry !== 'object' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size <= 0)) throw new Error('Invalid backup resolution list.')
  return value
}

export async function readResolutions(root) {
  try { return parseResolutions(await readFile(join(root, RESOLUTIONS_FILE), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}

// Divergent sessions in a checkout: every maximal branch, and the one chosen to continue, if any.
export async function findConflicts(root, files) {
  const snapshots = []
  for (const path of files) {
    const snapshot = await readBackupSnapshot(root, path)
    if (snapshot?.bytes.length) snapshots.push(snapshot)
  }
  const resolutions = await readResolutions(root)
  return findSessionConflicts(snapshots).map(({ identity, branches }) => {
    const target = resolvedTarget(branches, resolutions[sessionIdentityHash(identity)])
    return { identity, hash: sessionIdentityHash(identity), paths: branches.map(branch => branch.path), chosen: target && target !== 'conflict' ? target.path : null }
  })
}

export async function listBackups(repository) {
  const { root, git } = await openCheckout(repository, { pull: true })
  const files = await trackedBackups(git)
  return { files, conflicts: await findConflicts(root, files) }
}

// A snapshot of one tracked, non-excluded backup that names a complete session.
async function selectedSnapshot(root, git, path) {
  if (typeof path !== 'string' || !(await trackedBackups(git)).includes(path)) throw new Error('Selected backup is unavailable; refresh and retry.')
  const parsed = parseBackupPath(path)
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(parsed.machine) || exclusions.files.includes(path)) throw new Error('Selected backup is excluded.')
  const snapshot = await readBackupSnapshot(root, path)
  const known = snapshot && snapshotIdentity(snapshot)
  if (known && exclusions.sessions.includes(known.hash)) throw new Error('Selected session is excluded.')
  return { parsed, snapshot, known }
}

// Write one branch into a separate agent home so it can be continued without touching the others.
export async function prepareConflictBranch(repository, path) {
  const { root, git } = await openCheckout(repository, { pull: true })
  const { parsed, snapshot, known } = await selectedSnapshot(root, git, path)
  if (!known || !SESSION_UUID_PATTERN.test(known.identity.id)) throw new Error('Selected snapshot does not contain a complete session UUID.')
  const parent = join(dataRoot(), 'branches')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const branchHome = await mkdtemp(join(parent, `${parsed.source}-`))
  const destination = restoreDestination({ codexHome: branchHome, claudeHome: branchHome }, stripConflictSuffix(path), parsed.machine)
  await prepareImportDirectory(branchHome, destination)
  await writeFile(destination, snapshot.raw, { flag: 'wx', mode: 0o600 })
  const quotedHome = `'${branchHome.replace(/'/g, "'\\''")}'`
  const id = known.identity.id
  const command = parsed.source === 'codex' ? `CODEX_HOME=${quotedHome} codex resume ${id}` : `CLAUDE_CONFIG_DIR=${quotedHome} claude --resume ${id}`
  return { branchHome, command, source: parsed.source, sessionId: id }
}

// Record the selected snapshot as the branch every machine continues; other branches stay in the backup.
export async function resolveConflict(repository, path) {
  const { root, git } = await openCheckout(repository, { pull: true })
  const { parsed, snapshot, known } = await selectedSnapshot(root, git, path)
  if (!known) throw new Error('Selected snapshot does not contain a complete, identifiable session.')
  const resolutions = await readResolutions(root)
  resolutions[known.hash] = { sha256: createHash('sha256').update(snapshot.bytes).digest('hex'), size: snapshot.bytes.length }
  await writeFile(join(root, RESOLUTIONS_FILE), JSON.stringify(resolutions, null, 2) + '\n', { mode: 0o600 })
  await git('add', '--', RESOLUTIONS_FILE)
  if (await git('status', '--porcelain')) {
    await git(...COMMIT_IDENTITY, 'commit', '-m', 'Choose session branch')
    await pushHonoringExclusions(git, root)
  }
  return { source: parsed.source, sessionId: known.identity.id }
}
