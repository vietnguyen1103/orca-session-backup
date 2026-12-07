import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const execute = promisify(execFile)

// A transcript may be replaced only when no process can be shown to be writing it:
// it has been quiet for the idle period, no process holds it open, and no process
// command line names the session. Unknown platforms are treated as busy.
export async function sessionBusy(path, sessionId, idleMs, now = Date.now()) {
  const info = await lstat(path)
  if (!info.isFile()) return 'not a regular file'
  if (now - info.mtimeMs < idleMs) return 'recently modified'
  if (process.platform === 'linux') {
    const real = await realpath(path)
    let pids
    try { pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name)) } catch { return 'process table unavailable' }
    for (const pid of pids) {
      if (Number(pid) === process.pid) continue
      try {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8')
        if (sessionId && command.includes(sessionId)) return `process ${pid} references the session`
      } catch {}
      let descriptors
      try { descriptors = await readdir(`/proc/${pid}/fd`) } catch { continue }
      for (const fd of descriptors) {
        try { if (await readlink(`/proc/${pid}/fd/${fd}`) === real) return `process ${pid} has the transcript open` } catch {}
      }
    }
    return null
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execute('lsof', ['-t', '--', path], { timeout: 30000 })
      if (stdout.trim()) return 'a process has the transcript open'
    } catch (error) { if (error.code !== 1) return 'open-file check failed' }
    try {
      const { stdout } = await execute('ps', ['-axww', '-o', 'command='], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 })
      if (sessionId && stdout.includes(sessionId)) return 'a process references the session'
    } catch { return 'process check failed' }
    return null
  }
  return 'writer detection is unsupported on this platform'
}

async function removeIfExists(path) {
  try { await unlink(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Replace a local transcript only if it still holds exactly `expected`. The previous
// bytes are first saved under `recoveryRoot`, so a replacement never loses data.
export async function replaceLocalSession(path, expected, next, recoveryRoot) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw new Error('Session destination is not a regular file.')
  const current = await readFile(path)
  if (!current.equals(expected)) return false
  await mkdir(recoveryRoot, { recursive: true, mode: 0o700 })
  const saved = join(recoveryRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}-${basename(path)}`)
  await writeFile(saved, current, { flag: 'wx', mode: 0o600 })
  const temporary = join(dirname(path), `.session-backup-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, next, { flag: 'wx', mode: Number(before.mode & 0o777n) })
    const after = await lstat(path, { bigint: true })
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      await unlink(saved)
      return false
    }
    await rename(temporary, path)
    return saved
  } finally { await removeIfExists(temporary) }
}
