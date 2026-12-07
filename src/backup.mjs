import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { mkdir, readdir, copyFile, lstat }  from 'node:fs/promises'
import { createHash } from 'node:crypto'
const execute = promisify(execFile)
async function run(command, args, cwd) {
  const { stdout } = await execute(command, args, { cwd, timeout: 120000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout.trim()
}
async function copyTranscripts(source, destination, preserve = false) {
  let entries
  try { entries = await readdir(source, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return 0; throw error }
  let count = 0
  for (const entry of entries) {
    const from = join(source, entry.name), to = join(destination, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) count += await copyTranscripts(from, to, preserve)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      await mkdir(dirname(to), { recursive: true }); try { await copyFile(from, to, preserve ? 1 : 0); count++ } catch (e) { if (!(preserve && e.code === 'EEXIST')) throw e }
    }
  }
  return count
}
export async function syncBackup(config) {
  const repository = String(config.repository || '').trim(), machine = String(config.machine || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repository)) throw new Error('Configure a GitHub repository as owner/repo.')
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(machine)) throw new Error('Configure a unique machine name using letters, numbers, hyphens or underscores.')
  const visibility = await run('gh', ['repo', 'view', repository, '--json', 'visibility', '--jq', '.visibility'])
  if (visibility !== 'PRIVATE') throw new Error('Repository must be private; sync stopped.')
  const home = homedir(), key = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 20)
  const root = join(home, '.local', 'share', 'orca-session-backup', key)
  await mkdir(dirname(root), { recursive: true, mode: 0o700 })
  let exists = false
  try { exists = (await lstat(join(root, '.git'))).isDirectory() } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (!exists) await run('gh', ['repo', 'clone', repository, root], dirname(root))
  const git = (...args) => run('git', ['-C', root, ...args])
  const expectedUrl = `https://github.com/${repository}.git`
  const origin = await git('remote', 'get-url', 'origin')
  const normalized = origin.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '').toLowerCase()
  if (normalized !== expectedUrl.replace(/\.git$/, '').toLowerCase()) throw new Error('Backup checkout origin does not match the configured GitHub repository.')
  const dirty = await git('status', '--porcelain')
  if (dirty) throw new Error('Backup checkout has uncommitted changes. Resolve them before syncing.')
  const branch = await git('branch', '--show-current')
  if (!branch) throw new Error('Backup repository has no checked-out branch.')
  const hasHead = await git('rev-parse', '--verify', 'HEAD').then(() => true, () => false)
  if (hasHead) await git('pull', '--ff-only')
  const dest = join(root, 'machines', machine)
  const codex = resolve(config.codexHome || join(home, '.codex')), claude = resolve(config.claudeHome || join(home, '.claude'))
  let count = 0
  count += await copyTranscripts(join(codex, 'sessions'), join(dest, 'codex', 'sessions'))
  count += await copyTranscripts(join(codex, 'archived_sessions'), join(dest, 'codex', 'archived_sessions'))
  count += await copyTranscripts(join(claude, 'projects'), join(dest, 'claude', 'projects'))
  await git('add', '--', `machines/${machine}`)
  if (await git('status', '--porcelain')) await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', `Backup sessions from ${machine}`)
  await git('push', '--set-upstream', 'origin', branch)
  return { count, root }
}

export async function restoreBackup(config) {
  const machine = String(config.restoreMachine || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(machine)) throw new Error('Configure the source machine to restore.')
  const repository = String(config.repository || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repository)) throw new Error('Configure a GitHub repository as owner/repo.')
  const visibility = await run('gh', ['repo', 'view', repository, '--json', 'visibility', '--jq', '.visibility'])
  if (visibility !== 'PRIVATE') throw new Error('Repository must be private; restore stopped.')
  const home = homedir(), key = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 20)
  const root = join(home, '.local', 'share', 'orca-session-backup', key)
  await mkdir(dirname(root), { recursive: true, mode: 0o700 })
  let exists = false
  try { exists = (await lstat(join(root, '.git'))).isDirectory() } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (!exists) await run('gh', ['repo', 'clone', repository, root], dirname(root))
  const git = (...args) => run('git', ['-C', root, ...args])
  const origin = await git('remote', 'get-url', 'origin')
  if (origin.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '').toLowerCase() !== `https://github.com/${repository}`.toLowerCase()) throw new Error('Backup checkout origin does not match configured repository.')
  if (await git('status', '--porcelain')) throw new Error('Backup checkout has uncommitted changes; resolve them before restoring.')
  await git('pull', '--ff-only')
  const source = join(root, 'machines', machine)
  const st = await lstat(source).catch(e => { if (e.code === 'ENOENT') throw new Error('Source machine not found in backup.'); throw e })
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Invalid source machine directory.')
  const codex = resolve(config.codexHome || join(home, '.codex')), claude = resolve(config.claudeHome || join(home, '.claude'))
  let count = 0
  count += await copyTranscripts(join(source, 'codex', 'sessions'), join(codex, 'sessions'), true)
  count += await copyTranscripts(join(source, 'codex', 'archived_sessions'), join(codex, 'archived_sessions'), true)
  count += await copyTranscripts(join(source, 'claude', 'projects'), join(claude, 'projects'), true)
  return { count }
}
