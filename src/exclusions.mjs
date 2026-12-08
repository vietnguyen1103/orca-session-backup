import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'
import { backupPathSource, isTranscriptName, parseBackupPath } from './backup-paths.mjs'
import { decodeTranscript } from './transcript-file.mjs'
import { gitShow, run } from './repo-checkout.mjs'

export const EXCLUSIONS_FILE = '.session-backup-exclusions.json'
const HASH = /^[a-f0-9]{64}$/

export function parseExclusions(text) {
  const value = JSON.parse(text)
  if (!value || !Array.isArray(value.files) || value.files.some(path => typeof path !== 'string') || !Array.isArray(value.machines) || value.machines.some(machine => typeof machine !== 'string') || (value.sessions !== undefined && (!Array.isArray(value.sessions) || value.sessions.some(id => typeof id !== 'string' || !HASH.test(id)))) || (value.sessionFiles !== undefined && (!value.sessionFiles || typeof value.sessionFiles !== 'object' || Array.isArray(value.sessionFiles) || Object.values(value.sessionFiles).some(id => typeof id !== 'string' || !HASH.test(id))))) throw new Error('Invalid backup exclusion list.')
  value.sessions ??= []
  value.sessionFiles ??= {}
  return value
}

const emptyExclusions = () => ({ files: [], machines: [], sessions: [], sessionFiles: {} })

// The agents whose path-only exclusions could not be tied to a session identity.
export function unresolvedExclusionSources(exclusions) {
  const sources = new Set()
  for (const path of exclusions.files) {
    if (exclusions.sessionFiles[path] && exclusions.sessions.includes(exclusions.sessionFiles[path])) continue
    const source = backupPathSource(path)
    if (source) sources.add(source)
    else { sources.add('codex'); sources.add('claude') }
  }
  return sources
}

// The exclusion file as committed, without consulting Git history (used where no Git is run).
export async function readExclusionsFile(root) {
  try { return parseExclusions(await readFile(join(root, EXCLUSIONS_FILE), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return emptyExclusions(); throw error }
}

// The exclusion list, with legacy path-only entries tied to the session they held when deleted.
export async function readExclusions(root) {
  const value = await readExclusionsFile(root)
  for (const path of value.files) {
    if (value.sessionFiles[path] && value.sessions.includes(value.sessionFiles[path])) continue
    const parsed = parseBackupPath(path)
    if (!parsed) continue
    const parents = await run('git', ['-C', root, 'log', '-1', '--diff-filter=D', '--format=%P', 'HEAD', '--', `:(literal)${path}`])
    const parent = parents.split(/\s+/)[0]
    if (!/^[a-f0-9]{40,64}$/.test(parent)) continue
    if (!await run('git', ['-C', root, 'ls-tree', '-z', parent, '--', `:(literal)${path}`])) continue
    let stdout
    try { stdout = await gitShow(root, `${parent}:${path}`) }
    catch (error) { if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') continue; throw error }
    const bytes = decodeTranscript(stdout, path)
    const identity = bytes && sessionIdentity(parsed.source, bytes)
    if (!identity) continue
    const hash = sessionIdentityHash(identity)
    value.sessionFiles[path] = hash
    value.sessions = [...new Set([...value.sessions, hash])].sort()
  }
  return value
}

export async function writeExclusions(root, exclusions) {
  await writeFile(join(root, EXCLUSIONS_FILE), JSON.stringify(exclusions, null, 2) + '\n', { mode: 0o600 })
}

// Refuse to push a pending commit that would upload an excluded transcript again.
export async function ensureOutgoingHonorsExclusions(git, root) {
  const exclusions = await readExclusions(root)
  const unresolved = unresolvedExclusionSources(exclusions)
  if (!exclusions.files.length && !exclusions.machines.length && !exclusions.sessions.length) return
  const hasUpstream = await git('rev-parse', '--verify', '@{upstream}').then(() => true, () => false)
  if (!hasUpstream) return
  let blockedSession = false
  const commits = (await git('rev-list', '@{upstream}..HEAD')).split('\n').filter(Boolean)
  for (const commit of commits) {
    const paths = (await git('diff-tree', '-m', '--root', '--no-commit-id', '-r', '--name-only', '-z', commit)).split('\0').filter(Boolean)
    for (const path of paths) {
      const source = backupPathSource(path)
      if (!source || !isTranscriptName(path)) continue
      if (!(await git('ls-tree', '-z', commit, '--', path))) continue
      if (exclusions.files.includes(path) || exclusions.machines.some(machine => path.startsWith(`machines/${machine}/`))) { blockedSession = true; break }
      if (unresolved.has(source)) { blockedSession = true; break }
      if (!exclusions.sessions.length) continue
      const bytes = decodeTranscript(await gitShow(root, `${commit}:${path}`), path)
      const identity = bytes && sessionIdentity(source, bytes)
      if (!identity || exclusions.sessions.includes(sessionIdentityHash(identity))) { blockedSession = true; break }
    }
    if (blockedSession) break
  }
  if (blockedSession) throw new Error('Pending local commits include deleted backups or unidentified sessions. Sync stopped to preserve your deletion; inspect the local commits before retrying.')
}

// Push right after the caller's own commit. Older unpushed commits that would upload a deleted or
// unidentifiable session stop the push, and the caller's commit is undone so the checkout is left as
// it was; a push GitHub rejects keeps the commit for the next sync to retry.
export async function pushHonoringExclusions(git, root) {
  try { await ensureOutgoingHonorsExclusions(git, root) }
  catch (error) { await git('reset', '-q', '--hard', 'HEAD~1'); throw error }
  await git('push')
}
