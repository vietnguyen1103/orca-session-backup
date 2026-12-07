import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { mkdir, readdir, copyFile, lstat, readFile, writeFile }  from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { findSessionConflicts } from './session-conflicts.mjs'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'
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
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const decision = await exclude(to, from)
      if (decision === true) continue
      await mkdir(dirname(to), { recursive: true })
      try {
        if (Buffer.isBuffer(decision)) await writeFile(to, decision, { flag: preserve ? 'wx' : 'w' })
        else await copyFile(from, to, preserve ? 1 : 0)
        count++
      } catch (e) { if (!(preserve && e.code === 'EEXIST')) throw e }
    }
  }
  return count
}
async function integrateRemote(git, root) {
  try { await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'pull', '--rebase') }
  catch (error) {
    const rebasing = await git('rev-parse', '--git-path', 'rebase-merge').then(async p => lstat(resolve(root, p)).then(() => true, () => false))
    if (rebasing) await git('rebase', '--abort')
    throw new Error(`Could not integrate remote changes; local commits are preserved. Resolve the conflict and retry: ${error.message}`)
  }
}
async function ensureOutgoingHonorsExclusions(git, root) {
  const exclusions = await readExclusions(root)
  if (!exclusions.files.length && !exclusions.machines.length && !exclusions.sessions.length) return
  const hasUpstream = await git('rev-parse', '--verify', '@{upstream}').then(() => true, () => false)
  if (!hasUpstream) return
  const changes = (await git('log', '--format=', '--name-only', '-z', '@{upstream}..HEAD')).split('\0').map(p => p.replace(/^\n+/, '')).filter(Boolean)
  const blocked = changes.some(path => exclusions.files.includes(path) || exclusions.machines.some(machine => path.startsWith(`machines/${machine}/`)))
  let blockedSession = false
  if (exclusions.sessions.length) {
    const commits = (await git('rev-list', '@{upstream}..HEAD')).split('\n').filter(Boolean)
    for (const commit of commits) {
      const paths = (await git('diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', commit)).split('\0').filter(Boolean)
      for (const path of paths) {
        const match = /^machines\/[A-Za-z0-9_-]+\/(codex|claude)\/.*\.jsonl$/.exec(path)
        if (!match) continue
        if (!(await git('ls-tree', '-z', commit, '--', path))) continue
        const { stdout: bytes } = await execute('git', ['-C', root, 'show', `${commit}:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000 })
        const identity = sessionIdentity(match[1], bytes)
        if (!identity || exclusions.sessions.includes(sessionIdentityHash(identity))) { blockedSession = true; break }
      }
      if (blockedSession) break
    }
  }
  if (blocked || blockedSession) throw new Error('Pending local commits include deleted backups or unidentified sessions. Sync stopped to preserve your deletion; inspect the local commits before retrying.')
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
  if (hasHead) await integrateRemote(git, root)
  const dest = join(root, 'machines', machine)
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(machine)) throw new Error('This machine backup was removed. Choose a new machine name to resume backups.')
  const excluded = new Set(exclusions.files)
  const skip = async (path, sourcePath) => {
    const backupPath = relative(root, path).split(sep).join('/')
    if (excluded.has(backupPath)) return true
    if (!exclusions.sessions.length) return false
    const source = backupPath.split('/')[2]
    const bytes = await readFile(sourcePath)
    const identity = sessionIdentity(source, bytes)
    return !identity || exclusions.sessions.includes(sessionIdentityHash(identity)) ? true : bytes
  }
  const codex = resolve(config.codexHome || join(home, '.codex')), claude = resolve(config.claudeHome || join(home, '.claude'))
  const sources = [join(codex, 'sessions'), join(codex, 'archived_sessions'), join(claude, 'projects')]
  const missingSources = []
  for (const path of sources) {
    try { if (!(await lstat(path)).isDirectory()) missingSources.push(path) }
    catch (error) { if (error.code === 'ENOENT') missingSources.push(path); else throw error }
  }
  let count = 0
  count += await copyTranscripts(join(codex, 'sessions'), join(dest, 'codex', 'sessions'), false, skip)
  count += await copyTranscripts(join(codex, 'archived_sessions'), join(dest, 'codex', 'archived_sessions'), false, skip)
  count += await copyTranscripts(join(claude, 'projects'), join(dest, 'claude', 'projects'), false, skip)
  if (count) await git('add', '--', `machines/${machine}`)
  if (await git('status', '--porcelain')) await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', `Backup sessions from ${machine}`)
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureOutgoingHonorsExclusions(git, root)
      await git('push', '--set-upstream', 'origin', branch); break
    }
    catch (error) {
      if (attempt >= 2 || !/non-fast-forward|fetch first|rejected/i.test(error.stderr || '')) throw error
      await integrateRemote(git, root)
    }
  }
  return { count, root, missingSources }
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
    if (!Array.isArray(value.files) || !Array.isArray(value.machines) || (value.sessions !== undefined && (!Array.isArray(value.sessions) || value.sessions.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))))) throw new Error('Invalid backup exclusion list.')
    value.sessions ??= []
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return { files: [], machines: [], sessions: [] }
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
  const { root, git } = await managementCheckout(repository)
  const files = await trackedBackups(git)
  const snapshots = []
  for (const path of files) {
    const source = path.split('/')[2]
    const fullPath = join(root, ...path.split('/'))
    if (!(await lstat(fullPath)).isFile()) continue
    snapshots.push({ path, source, bytes: await readFile(fullPath) })
  }
  const conflicts = findSessionConflicts(snapshots).map(({ identity, branches }) => ({ identity, paths: branches.map(branch => branch.path) }))
  return { files, conflicts }
}

export async function deleteBackup(repository, target) {
  const { root, git } = await managementCheckout(repository)
  const files = await trackedBackups(git)
  const isMachine = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(target)
  const matches = isMachine ? files.filter(file => file.startsWith(target + '/')) : files.filter(file => file === target)
  if (!matches.length) throw new Error('The selected backup no longer exists. Refresh and try again.')
  const exclusions = await readExclusions(root)
  if (isMachine) exclusions.machines = [...new Set([...exclusions.machines, target.slice(9)])].sort()
  else {
    exclusions.files = [...new Set([...exclusions.files, target])].sort()
    const source = target.split('/')[2]
    const identity = sessionIdentity(source, await readFile(join(root, ...target.split('/'))))
    if (identity) exclusions.sessions = [...new Set([...exclusions.sessions, sessionIdentityHash(identity)])].sort()
  }
  await writeFile(join(root, '.session-backup-exclusions.json'), JSON.stringify(exclusions, null, 2) + '\n', { mode: 0o600 })
  for (const file of matches) await git('rm', '--', file)
  await git('add', '--', '.session-backup-exclusions.json')
  await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', 'Remove selected session backup')
  await git('push')
  return { removed: matches.length }
}

export async function previewRestore(config, machine) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(machine)) throw new Error('Choose a source machine.')
  const { root, git } = await managementCheckout(String(config.repository || ''))
  const paths = (await trackedBackups(git)).filter(p => p.startsWith(`machines/${machine}/`))
  const results = []
  for (const path of paths) {
    const destination = restoreDestination(config, path, machine)
    const source = join(root, ...path.split('/'))
    let state = 'new'
    try {
      const sourceBytes = await readFile(source), destinationBytes = await readFile(destination)
      state = sourceBytes.equals(destinationBytes) ? 'identical' : 'conflict'
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    results.push({ path, state })
  }
  return results
}

function restoreDestination(config, path, machine) {
  const prefix = `machines/${machine}/`
  if (!path.startsWith(prefix)) throw new Error('Session does not belong to the selected machine.')
  const rest = path.slice(prefix.length).split('/')
  if (rest.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('Invalid session path.')
  const home = rest.shift()
  if (!['codex', 'claude'].includes(home)) throw new Error('Unsupported session source.')
  const allowed = home === 'codex' ? ['sessions', 'archived_sessions'] : ['projects']
  if (!allowed.includes(rest[0]) || !rest.at(-1).endsWith('.jsonl')) throw new Error('Invalid session path.')
  return join(resolve(home === 'codex' ? config.codexHome || join(homedir(), '.codex') : config.claudeHome || join(homedir(), '.claude')), ...rest)
}

export async function restoreSelected(config, machine, selected) {
  if (!Array.isArray(selected) || !selected.length) throw new Error('Select at least one session.')
  const { root, git } = await managementCheckout(String(config.repository || ''))
  const available = new Set(await trackedBackups(git))
  let restored = 0, skipped = 0
  for (const path of [...new Set(selected)]) {
    if (typeof path !== 'string' || !available.has(path)) throw new Error('Selected backup is unavailable; refresh and retry.')
    const destination = restoreDestination(config, path, machine)
    await mkdir(dirname(destination), { recursive: true })
    try { await copyFile(join(root, ...path.split('/')), destination, 1); restored++ }
    catch (error) { if (error.code === 'EEXIST') skipped++; else throw error }
  }
  return { restored, skipped }
}
