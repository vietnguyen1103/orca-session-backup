import { createHash, randomUUID } from 'node:crypto'
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const markerName = 'session-backup-integration.json'
const execute = promisify(execFile)

async function removeIfExists(path) {
  try { await unlink(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function writeMarker(root, state, create = false) {
  const gitDir = join(root, '.git'), marker = join(gitDir, markerName)
  const temp = join(gitDir, `session-backup-marker-${randomUUID()}`)
  let created = false
  try {
    await writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    created = true
    if (create) await link(temp, marker)
    else await rename(temp, marker)
  } finally { if (created) await removeIfExists(temp) }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { if (error.code === 'ESRCH') return false; return true }
}

async function isRebasing(root) {
  for (const path of ['rebase-merge', 'rebase-apply']) {
    try { if ((await lstat(join(root, '.git', path))).isDirectory()) return true }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return false
}

function validPath(path) {
  return typeof path === 'string' && /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(?:codex\/(?:sessions|archived_sessions)|claude\/projects)\/.+\.jsonl$/.test(path) && !path.split('/').some(part => part === '.' || part === '..' || part.includes('\\'))
}

export async function recoverIntegration(root, git, force = false) {
  const marker = join(root, '.git', markerName)
  let state
  try { state = JSON.parse(await readFile(marker, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!state || !Number.isSafeInteger(state.pid) || state.pid <= 0 || !Array.isArray(state.files) || state.files.some(entry => !entry || !validPath(entry.path) || typeof entry.temp !== 'string' || !/^session-backup-preserve-[0-9a-f-]+$/.test(entry.temp) || !/^[a-f0-9]{64}$/.test(entry.hash))) throw new Error('Invalid integration recovery record; inspect the backup checkout.')
  if (!force && isAlive(state.pid)) throw new Error('Another backup integration is still running.')
  if (await isRebasing(root)) {
    const diffPaths = async (...args) => (await execute('git', ['-C', root, 'diff', ...args, '--name-only', '-z'], { timeout: 120000, maxBuffer: 1024 * 1024 })).stdout.split('\0')
    const changed = new Set([
      ...await diffPaths(),
      ...await diffPaths('--cached')
    ].filter(Boolean))
    if (changed.size) {
      const recoveryRoot = join(root, '.git', 'session-backup-recovery')
      await mkdir(recoveryRoot, { recursive: true, mode: 0o700 })
      const saved = await mkdtemp(join(recoveryRoot, 'interrupted-'))
      const status = await execute('git', ['-C', root, 'status', '--porcelain=v1', '-z'], { timeout: 120000, maxBuffer: 1024 * 1024, encoding: 'buffer' })
      await writeFile(join(saved, 'worktree-status.z'), status.stdout, { mode: 0o600 })
      for (const path of changed) {
        if (path.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('Unsafe changed path in interrupted integration.')
        const source = join(root, ...path.split('/'))
        let info
        try { info = await lstat(source) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
        if (!info.isFile()) throw new Error('Cannot safely preserve an interrupted integration; inspect the backup checkout.')
        const destination = join(saved, 'files', ...path.split('/'))
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await copyFile(source, destination)
      }
    }
    await git('rebase', '--abort')
  }
  for (const entry of state.files) {
    const temp = join(root, '.git', entry.temp), target = join(root, ...entry.path.split('/'))
    try {
      const [a, b] = await Promise.all([lstat(temp, { bigint: true }), lstat(target, { bigint: true })])
      const tracked = await git('ls-files', '--', entry.path)
      if (!tracked && a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && createHash('sha256').update(await readFile(target)).digest('hex') === entry.hash) await unlink(target)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    await removeIfExists(temp)
  }
  await removeIfExists(marker)
}

export async function beginIntegration(root) {
  const state = { pid: process.pid, files: [] }
  try { await writeMarker(root, state, true) }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Another backup integration is still running.'); throw error }
  return state
}

export async function preserveIntegrationFile(root, state, path, bytes) {
  if (!validPath(path)) throw new Error('Invalid preserved backup path.')
  const temp = `session-backup-preserve-${randomUUID()}`
  const tempPath = join(root, '.git', temp), target = join(root, ...path.split('/'))
  await writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 })
  state.files.push({ path, temp, hash: createHash('sha256').update(bytes).digest('hex') })
  await writeMarker(root, state)
  try { await link(tempPath, target) }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await lstat(target)).isFile() || !(await readFile(target)).equals(bytes)) throw error
  }
}
