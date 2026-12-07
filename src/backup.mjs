import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { mkdir, readdir, copyFile, lstat, readFile, writeFile }  from 'node:fs/promises'
import { createHash } from 'node:crypto'
const execute = promisify(execFile)
async function run(command, args, cwd) {
  const { stdout } = await execute(command, args, { cwd, timeout: 120000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout.trim()
}
async function copyTranscripts(source, destination, preserve = false, exclude = () => false) {
  let entries
  try { entries = await readdir(source, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return 0; throw error }
  let count = 0
  for (const entry of entries) {
    const from = join(source, entry.name), to = join(destination, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) count += await copyTranscripts(from, to, preserve, exclude)
    else if (entry.isFile() && entry.name.endsWith('.jsonl') && !exclude(to)) {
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
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(machine)) throw new Error('This machine backup was removed. Choose a new machine name to resume backups.')
  const excluded = new Set(exclusions.files)
  const skip = path => excluded.has(relative(root, path).split(sep).join('/'))
  const codex = resolve(config.codexHome || join(home, '.codex')), claude = resolve(config.claudeHome || join(home, '.claude'))
  let count = 0
  count += await copyTranscripts(join(codex, 'sessions'), join(dest, 'codex', 'sessions'), false, skip)
  count += await copyTranscripts(join(codex, 'archived_sessions'), join(dest, 'codex', 'archived_sessions'), false, skip)
  count += await copyTranscripts(join(claude, 'projects'), join(dest, 'claude', 'projects'), false, skip)
  if (count) await git('add', '--', `machines/${machine}`)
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

async function readExclusions(root) {
  try {
    const value = JSON.parse(await readFile(join(root, '.session-backup-exclusions.json'), 'utf8'))
    if (!Array.isArray(value.files) || !Array.isArray(value.machines)) throw new Error('Invalid backup exclusion list.')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return { files: [], machines: [] }
    throw error
  }
}

async function managementCheckout(repository) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repository)) throw new Error('Configure a GitHub repository as owner/repo.')
  if (await run('gh', ['repo', 'view', repository, '--json', 'visibility', '--jq', '.visibility']) !== 'PRIVATE') throw new Error('Repository must be private.')
  const root = join(homedir(), '.local', 'share', 'orca-session-backup', createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 20))
  await mkdir(dirname(root), { recursive: true, mode: 0o700 })
  let exists = false
  try { exists = (await lstat(join(root, '.git'))).isDirectory() } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!exists) await run('gh', ['repo', 'clone', repository, root], dirname(root))
  const git = (...args) => run('git', ['-C', root, ...args])
  const origin = await git('remote', 'get-url', 'origin')
  if (origin.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '').toLowerCase() !== `https://github.com/${repository}`.toLowerCase()) throw new Error('Backup checkout origin does not match configured repository.')
  if (await git('status', '--porcelain')) throw new Error('Backup checkout has uncommitted changes; resolve them first.')
  await git('pull', '--ff-only')
  return { root, git }
}

async function trackedBackups(git) {
  const listing = await git('ls-files', '-z', '--', 'machines/')
  return listing.split('\0').filter(path => /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(codex\/(sessions|archived_sessions)|claude\/projects)\/.+\.jsonl$/.test(path))
}

export async function listBackups(repository) {
  const { git } = await managementCheckout(repository)
  const files = await trackedBackups(git)
  return { files }
}

export async function deleteBackup(repository, target) {
  const { root, git } = await managementCheckout(repository)
  const files = await trackedBackups(git)
  const isMachine = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(target)
  const matches = isMachine ? files.filter(file => file.startsWith(target + '/')) : files.filter(file => file === target)
  if (!matches.length) throw new Error('The selected backup no longer exists. Refresh and try again.')
  const exclusions = await readExclusions(root)
  if (isMachine) exclusions.machines = [...new Set([...exclusions.machines, target.slice(9)])].sort()
  else exclusions.files = [...new Set([...exclusions.files, target])].sort()
  await writeFile(join(root, '.session-backup-exclusions.json'), JSON.stringify(exclusions, null, 2) + '\n', { mode: 0o600 })
  for (const file of matches) await git('rm', '--', file)
  await git('add', '--', '.session-backup-exclusions.json')
  await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', 'Remove selected session backup')
  await git('push')
  return { removed: matches.length }
}
