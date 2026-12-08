import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { isTranscriptName } from './transcript-file.mjs'

export { isTranscriptName }

export const MACHINE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/
export { SESSION_UUID_PATTERN } from './session-filters.mjs'

// Every folder the plugin backs up, relative to its agent home and to `machines/<machine>/<source>/`.
export const SOURCE_FOLDERS = [
  { source: 'codex', folder: 'sessions' },
  { source: 'codex', folder: 'archived_sessions' },
  { source: 'claude', folder: 'projects' }
]

const BACKUP_PATH = /^machines\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(codex\/(?:sessions|archived_sessions)|claude\/projects)\/(.+)$/
const CONFLICT_SUFFIX = /\.conflict-[a-f0-9]{64}(\.jsonl(?:\.zst)?)$/

// `{ machine, source, folder, rest }` for a safe transcript path in the backup, otherwise null.
export function parseBackupPath(path) {
  if (typeof path !== 'string') return null
  const match = BACKUP_PATH.exec(path)
  if (!match || !isTranscriptName(path)) return null
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\'))) return null
  const [source, folder] = match[2].split('/')
  return { machine: match[1], source, folder, rest: match[3] }
}

export const isBackupPath = path => parseBackupPath(path) !== null

// The agent a path under `machines/<machine>/` belongs to, by prefix only; null for anything else.
export function backupPathSource(path) {
  const match = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(codex|claude)\//.exec(path)
  return match ? match[1] : null
}

export function agentHomes(config = {}) {
  return {
    codex: resolve(config.codexHome || join(homedir(), '.codex')),
    claude: resolve(config.claudeHome || join(homedir(), '.claude'))
  }
}

// `[{ source, folder, root }]`: the local folders that hold transcripts.
export function sourceRoots(config = {}) {
  const homes = agentHomes(config)
  return SOURCE_FOLDERS.map(({ source, folder }) => ({ source, folder, root: join(homes[source], folder) }))
}

export function dataRoot() {
  return join(homedir(), '.local', 'share', 'orca-session-backup')
}

export function checkoutKey(repository) {
  return createHash('sha256').update(String(repository).toLowerCase()).digest('hex').slice(0, 20)
}

export function checkoutRoot(repository) {
  return join(dataRoot(), checkoutKey(repository))
}

// The conflict copy keeps the transcript's extension: `x.conflict-<sha256>.jsonl[.zst]`.
export function conflictPathFor(path, digest) {
  return path.replace(/(\.jsonl(?:\.zst)?)$/, `.conflict-${digest}$1`)
}

export function stripConflictSuffix(path) {
  return path.replace(CONFLICT_SUFFIX, '$1')
}

// Local destination of a backup path that belongs to `machine`.
export function restoreDestination(config, path, machine) {
  const prefix = `machines/${machine}/`
  if (typeof path !== 'string' || !path.startsWith(prefix)) throw new Error('Session does not belong to the selected machine.')
  const rest = path.slice(prefix.length).split('/')
  if (rest.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('Invalid session path.')
  const home = rest.shift()
  if (!['codex', 'claude'].includes(home)) throw new Error('Unsupported session source.')
  const allowed = home === 'codex' ? ['sessions', 'archived_sessions'] : ['projects']
  if (!allowed.includes(rest[0]) || !isTranscriptName(rest.at(-1))) throw new Error('Invalid session path.')
  return join(agentHomes(config)[home], ...rest)
}

export async function trackedBackups(git) {
  const listing = await git('ls-files', '-z', '--', 'machines/')
  return listing.split('\0').filter(isBackupPath)
}
