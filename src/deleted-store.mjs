import { dirname, join, relative, resolve, sep } from 'node:path'
import { constants, copyFile, link, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { agentHomes, dataRoot, sourceRoots } from './backup-paths.mjs'
import { prepareImportDirectory, writeJsonAtomic } from './local-files.mjs'
import { stableRead } from './snapshots.mjs'

// Local transcripts deleted through the plugin are moved here first and kept for 7 days, so a
// local delete has an undo window even after the backup copy is gone.
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const FOLDER = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{12}$/
export const deletedRoot = (base = dataRoot()) => join(base, 'deleted')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function parseManifest(text) {
  const value = JSON.parse(text)
  const valid = value && typeof value === 'object' && typeof value.sessionId === 'string' && ['codex', 'claude'].includes(value.source) &&
    /^[a-f0-9]{64}$/.test(value.hash) && Number.isFinite(Date.parse(value.deletedAt)) && Array.isArray(value.files) &&
    value.files.every(file => file && typeof file.original === 'string' && typeof file.stored === 'string' && /^[a-f0-9]{64}$/.test(file.sha256) &&
      file.stored.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\')))
  if (!valid) throw new Error('Invalid manifest.')
  return value
}

// The manifest of a folder directly under deleted/, or null unless both are what the plugin wrote:
// a real directory (not a link) holding a regular manifest.json.
async function readFolder(base, name) {
  if (!FOLDER.test(name)) return null
  const folder = join(deletedRoot(base), name)
  try {
    const info = await lstat(folder)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    const manifest = join(folder, 'manifest.json')
    if (!(await lstat(manifest)).isFile()) return null
    return { folder, manifest: parseManifest(await readFile(manifest, 'utf8')) }
  } catch { return null }
}

// Move one session's local files into a new folder. Rename keeps it atomic on one filesystem;
// otherwise the copy is synced and verified, and the original is removed only if it is unchanged.
export async function moveToDeleted({ hash, sessionId, source, files }, { config = {}, base = dataRoot(), now = new Date() } = {}) {
  const home = agentHomes(config)[source]
  const name = `${now.toISOString().replace(/[:.]/g, '-')}-${hash.slice(0, 12)}`
  const folder = join(deletedRoot(base), name)
  await mkdir(deletedRoot(base), { recursive: true, mode: 0o700 })
  await mkdir(folder, { mode: 0o700 })
  const moved = [], skipped = []
  for (const original of files) {
    const rel = relative(home, original)
    if (!rel || rel.startsWith('..') || resolve(home, rel) !== resolve(original)) { skipped.push({ path: original, reason: 'outside the agent home' }); continue }
    const stored = ['files', ...rel.split(sep)].join('/')
    const target = join(folder, ...stored.split('/'))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const bytes = await stableRead(original).catch(() => null)
    if (!bytes) { skipped.push({ path: original, reason: 'the file changed while it was being read' }); continue }
    try { await rename(original, target) }
    catch (error) {
      if (error.code !== 'EXDEV') throw error
      await copyFile(original, target)
      const handle = await open(target, 'r+')
      try { await handle.sync() } finally { await handle.close() }
      const current = await stableRead(original).catch(() => null)
      if (sha256(await readFile(target)) !== sha256(bytes) || !current || !current.equals(bytes)) {
        await unlink(target)
        skipped.push({ path: original, reason: 'the file changed while it was being moved' })
        continue
      }
      await unlink(original)
    }
    moved.push({ original, stored, sha256: sha256(bytes) })
  }
  if (!moved.length) { await rm(folder, { recursive: true, force: true }); return { folder: null, moved, skipped } }
  await writeJsonAtomic(join(folder, 'manifest.json'), { version: 1, sessionId, source, hash, deletedAt: now.toISOString(), files: moved })
  return { folder: name, moved, skipped }
}

export async function listRecentlyDeleted({ base = dataRoot(), now = Date.now() } = {}) {
  let names
  try { names = await readdir(deletedRoot(base)) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  const items = []
  for (const name of names.sort().reverse()) {
    const found = await readFolder(base, name)
    if (!found) continue
    const { manifest } = found
    items.push({ folder: name, sessionId: manifest.sessionId, source: manifest.source, hash: manifest.hash, deletedAt: manifest.deletedAt, expiresAt: new Date(Date.parse(manifest.deletedAt) + RETENTION_MS).toISOString(), files: manifest.files.map(file => file.original), expired: now - Date.parse(manifest.deletedAt) >= RETENTION_MS })
  }
  return items
}

// Put a folder's files back at their original paths. A path that already has a file is skipped; a
// path outside this machine's transcript folders is refused. The folder is removed only when every
// file was restored or already exists with the same bytes, so a stored copy that differs from the
// file now at its path (an agent recreated it) is never discarded.
export async function restoreDeleted(name, { config = {}, base = dataRoot() } = {}) {
  const found = typeof name === 'string' ? await readFolder(base, name) : null
  if (!found) throw new Error('That deleted session is no longer available.')
  const roots = sourceRoots(config).filter(entry => entry.source === found.manifest.source).map(entry => entry.root)
  const homes = agentHomes(config)
  let restored = 0
  const skipped = [], refused = [], kept = []
  for (const file of found.manifest.files) {
    const original = resolve(file.original)
    if (original !== file.original || !roots.some(root => original.startsWith(root + sep))) { refused.push(file.original); continue }
    try { await prepareImportDirectory(homes[found.manifest.source], original) }
    catch { refused.push(file.original); continue }
    const stored = join(found.folder, ...file.stored.split('/'))
    try {
      try { await link(stored, original) }
      catch (error) { if (error.code === 'EXDEV') await copyFile(stored, original, constants.COPYFILE_EXCL); else throw error }
      restored++
    } catch (error) {
      if (error.code === 'EEXIST') {
        skipped.push(file.original)
        if (!(await sameBytes(stored, original))) kept.push(file.original)
      }
      else if (error.code === 'ENOENT') refused.push(file.original)
      else throw error
    }
  }
  if (!refused.length && !kept.length) await rm(found.folder, { recursive: true, force: true })
  return { restored, skipped, refused, kept }
}

async function sameBytes(a, b) {
  try { return (await readFile(a)).equals(await readFile(b)) } catch { return false }
}

// Remove folders whose manifest says they were deleted 7 or more days ago. Only folders with a
// valid manifest directly under deleted/ are touched, links are never followed, and one failure
// never stops the others; failures are logged and returned.
export async function cleanupDeleted({ base = dataRoot(), now = Date.now(), log = message => console.error(message) } = {}) {
  let names
  try { names = await readdir(deletedRoot(base)) } catch (error) { if (error.code === 'ENOENT') return { removed: [], failed: [] }; log(`Session Backup cleanup: ${error.message}`); return { removed: [], failed: [] } }
  const removed = [], failed = []
  for (const name of names) {
    try {
      const found = await readFolder(base, name)
      if (!found || now - Date.parse(found.manifest.deletedAt) < RETENTION_MS) continue
      await rm(found.folder, { recursive: true })
      removed.push(name)
    } catch (error) {
      failed.push(name)
      log(`Session Backup cleanup: could not remove deleted/${name}: ${error.message}`)
    }
  }
  return { removed, failed }
}
