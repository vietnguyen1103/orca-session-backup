import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { mkdir, mkdtemp, readdir, copyFile, lstat, readFile, writeFile, link, unlink, rename }  from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { findSessionConflicts } from './session-conflicts.mjs'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'
import { planSessionImports, resolvedTarget } from './reconcile-sessions.mjs'
import { sessionBusy, replaceLocalSession } from './local-writer.mjs'
import { compareSnapshots } from './session-comparison.mjs'
import { beginIntegration, preserveIntegrationFile, recoverIntegration } from './integration-recovery.mjs'
const execute = promisify(execFile)
async function run(command, args, cwd) {
  const { stdout } = await execute(command, args, { cwd, timeout: 120000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout.trim()
}
async function atomicBackupWrite(root, destination, bytes, preserve = false) {
  const directory = join(root, '.git', 'session-backup-temporary')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, randomUUID())
  let created = false
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    created = true
    if (preserve) await link(temporary, destination)
    else await rename(temporary, destination)
  } finally { if (created) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

async function copyTranscripts(source, destination, preserve = false, exclude = () => false, atomicRoot = null) {
  let entries
  try { entries = await readdir(source, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return 0; throw error }
  let count = 0
  for (const entry of entries) {
    const from = join(source, entry.name), to = join(destination, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) count += await copyTranscripts(from, to, preserve, exclude, atomicRoot)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const decision = await exclude(to, from)
      if (decision === true) continue
      await mkdir(dirname(to), { recursive: true })
      try {
        if (Buffer.isBuffer(decision) && atomicRoot && !preserve) await atomicBackupWrite(atomicRoot, to, decision)
        else if (Buffer.isBuffer(decision)) await writeFile(to, decision, { flag: preserve ? 'wx' : 'w' })
        else await copyFile(from, to, preserve ? 1 : 0)
        count++
      } catch (e) { if (!(preserve && e.code === 'EEXIST')) throw e }
    }
  }
  return count
}
async function integrateRemote(git, root) {
  const recovery = await beginIntegration(root)
  try {
    try { await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'pull', '--rebase') }
    catch (error) {
      for (;;) {
        const conflicts = (await git('diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean)
        if (!conflicts.length) throw error
        for (const path of conflicts) {
          if (path === '.session-backup-exclusions.json') {
            const left = parseExclusions(await git('show', `:2:${path}`))
            const right = parseExclusions(await git('show', `:3:${path}`))
            const sessionFiles = { ...left.sessionFiles, ...right.sessionFiles }
            for (const key of Object.keys(left.sessionFiles)) {
              if (right.sessionFiles[key] && right.sessionFiles[key] !== left.sessionFiles[key]) delete sessionFiles[key]
            }
            const union = (a, b) => [...new Set([...a, ...b])].sort()
            const merged = { files: union(left.files, right.files), machines: union(left.machines, right.machines), sessions: union(left.sessions, right.sessions), sessionFiles }
            await writeFile(join(root, path), JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 })
            await git('add', '--', path)
            continue
          }
          if (path === '.session-backup-resolutions.json') {
            // The replayed local choice (stage 3) is the most recent user decision.
            const merged = { ...parseResolutions(await git('show', `:2:${path}`)), ...parseResolutions(await git('show', `:3:${path}`)) }
            await writeFile(join(root, path), JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 })
            await git('add', '--', path)
            continue
          }
          const match = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(codex\/(?:sessions|archived_sessions)|claude\/projects)\/.+\.jsonl$/.exec(path)
          if (!match) throw error
          const source = match[1].startsWith('codex/') ? 'codex' : 'claude'
          const readStage = async stage => (await execute('git', ['-C', root, 'show', `:${stage}:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000 })).stdout
          const remote = await readStage(2), local = await readStage(3)
          const remoteId = sessionIdentity(source, remote), localId = sessionIdentity(source, local)
          if (!remoteId || !localId || remoteId.id !== localId.id) throw error
          if (!(await lstat(join(root, ...path.split('/')))).isFile()) throw error
          const relation = compareSnapshots(remote, local)
          if (relation === 'conflict' || relation === 'local-extends-remote') {
            const digest = createHash('sha256').update(remote).digest('hex')
            const preservedPath = path.replace(/\.jsonl$/, `.conflict-${digest}.jsonl`)
            await preserveIntegrationFile(root, recovery, preservedPath, remote)
            await git('add', '--', preservedPath)
          }
          await writeFile(join(root, ...path.split('/')), local, { mode: 0o600 })
          await git('add', '--', path)
        }
        try {
          await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', '-c', 'core.editor=true', 'rebase', '--continue')
          break
        } catch (nextError) { error = nextError }
      }
    }
    await recoverIntegration(root, git, true)
  }
  catch (error) {
    await recoverIntegration(root, git, true)
    throw new Error(`Could not integrate remote changes; local commits are preserved. Resolve the conflict and retry: ${error.message}`)
  }
}
async function ensureOutgoingHonorsExclusions(git, root) {
  const exclusions = await readExclusions(root)
  const unresolved = unresolvedExclusionSources(exclusions)
  if (!exclusions.files.length && !exclusions.machines.length && !exclusions.sessions.length) return
  const hasUpstream = await git('rev-parse', '--verify', '@{upstream}').then(() => true, () => false)
  if (!hasUpstream) return
  let blockedSession = false
  {
    const commits = (await git('rev-list', '@{upstream}..HEAD')).split('\n').filter(Boolean)
    for (const commit of commits) {
      const paths = (await git('diff-tree', '-m', '--root', '--no-commit-id', '-r', '--name-only', '-z', commit)).split('\0').filter(Boolean)
      for (const path of paths) {
        const match = /^machines\/[A-Za-z0-9_-]+\/(codex|claude)\/.*\.jsonl$/.exec(path)
        if (!match) continue
        if (!(await git('ls-tree', '-z', commit, '--', path))) continue
        if (exclusions.files.includes(path) || exclusions.machines.some(machine => path.startsWith(`machines/${machine}/`))) { blockedSession = true; break }
        if (unresolved.has(match[1])) { blockedSession = true; break }
        if (!exclusions.sessions.length) continue
        const { stdout: bytes } = await execute('git', ['-C', root, 'show', `${commit}:${path}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000 })
        const identity = sessionIdentity(match[1], bytes)
        if (!identity || exclusions.sessions.includes(sessionIdentityHash(identity))) { blockedSession = true; break }
      }
      if (blockedSession) break
    }
  }
  if (blockedSession) throw new Error('Pending local commits include deleted backups or unidentified sessions. Sync stopped to preserve your deletion; inspect the local commits before retrying.')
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
  await recoverIntegration(root, git)
  await discardInterruptedBackup(git, root, machine)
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
  const unresolved = unresolvedExclusionSources(exclusions)
  let deferredBackups = 0
  const skip = async (path, sourcePath) => {
    const backupPath = relative(root, path).split(sep).join('/')
    if (excluded.has(backupPath)) return true
    const source = backupPath.split('/')[2]
    if (unresolved.has(source)) { deferredBackups++; return true }
    const bytes = await stableRead(sourcePath).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!bytes) { deferredBackups++; return true }
    const identity = sessionIdentity(source, bytes)
    if (exclusions.sessions.length && (!identity || exclusions.sessions.includes(sessionIdentityHash(identity)))) { deferredBackups++; return true }
    await prepareImportDirectory(root, path)
    let previous
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Backup destination is not a regular file.')
      previous = await readFile(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (previous && compareSnapshots(previous, previous) !== 'incomplete') {
      const relation = compareSnapshots(previous, bytes)
      if (relation === 'incomplete' || relation === 'local-extends-remote') { deferredBackups++; return true }
      if (relation === 'conflict') {
        const digest = createHash('sha256').update(previous).digest('hex')
        const preserved = path.replace(/\.jsonl$/, `.conflict-${digest}.jsonl`)
        try { await atomicBackupWrite(root, preserved, previous, true) }
        catch (error) { if (error.code !== 'EEXIST' || !(await lstat(preserved)).isFile() || !(await readFile(preserved)).equals(previous)) throw error }
      }
    }
    return bytes
  }
  const codex = resolve(config.codexHome || join(home, '.codex')), claude = resolve(config.claudeHome || join(home, '.claude'))
  const sources = [join(codex, 'sessions'), join(codex, 'archived_sessions'), join(claude, 'projects')]
  const missingSources = []
  for (const path of sources) {
    try { if (!(await lstat(path)).isDirectory()) missingSources.push(path) }
    catch (error) { if (error.code === 'ENOENT') missingSources.push(path); else throw error }
  }
  let count = 0
  count += await copyTranscripts(join(codex, 'sessions'), join(dest, 'codex', 'sessions'), false, skip, root)
  count += await copyTranscripts(join(codex, 'archived_sessions'), join(dest, 'codex', 'archived_sessions'), false, skip, root)
  count += await copyTranscripts(join(claude, 'projects'), join(dest, 'claude', 'projects'), false, skip, root)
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
  const incoming = await importMissingSessions(config, root, git, machine, await readExclusions(root), await readResolutions(root))
  return { count, root, missingSources, ...incoming, deferred: incoming.deferred + deferredBackups }
}

// A sync stopped while copying leaves this machine's transcript copies uncommitted. They
// are regenerated from the local sources, so they are discarded; anything else stays an error.
async function discardInterruptedBackup(git, root, machine) {
  // Read untrimmed output: each entry starts with a two-character status that may begin with a space.
  const { stdout } = await execute('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { timeout: 120000, maxBuffer: 16 * 1024 * 1024 })
  const tokens = stdout.split('\0').filter(Boolean)
  if (!tokens.length) return
  const prefix = `machines/${machine}/`
  for (let i = 0; i < tokens.length; i++) {
    const path = tokens[i].slice(3)
    if (!path.startsWith(prefix) || !path.endsWith('.jsonl') || path.split('/').some(part => part === '..')) return
    if (/^[RC]/.test(tokens[i])) i++
  }
  await git('reset', '-q', '--', `machines/${machine}`)
  await git('checkout', '--', `machines/${machine}`).catch(() => {})
  await git('clean', '-fdq', '--', `machines/${machine}`)
}

async function stableRead(path) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) return null
  const bytes = await readFile(path)
  const after = await lstat(path, { bigint: true })
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs ? bytes : null
}

async function scanLocalSessions(dir, source, output) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await scanLocalSessions(path, source, output)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      let bytes
      try { bytes = await stableRead(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
      output.push({ source, path, local: true, bytes: bytes || Buffer.alloc(0) })
    }
  }
}

async function prepareImportDirectory(home, destination) {
  const parent = dirname(destination)
  const parts = relative(home, parent).split(sep).filter(Boolean)
  if (parts.some(part => part === '..')) throw new Error('Invalid session destination.')
  await mkdir(home, { recursive: true, mode: 0o700 })
  let current = home
  for (const part of parts) {
    current = join(current, part)
    try { await mkdir(current, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Session destination contains an unsafe directory.')
  }
}

async function importMissingSessions(config, root, git, machine, exclusions, resolutions) {
  // Unidentified path-only exclusions make imports for that source unsafe.
  const unresolved = unresolvedExclusionSources(exclusions)
  const snapshots = []
  for (const source of unresolved) snapshots.push({ source, path: '', local: true, bytes: Buffer.alloc(0) })
  const codex = resolve(config.codexHome || join(homedir(), '.codex'))
  const claude = resolve(config.claudeHome || join(homedir(), '.claude'))
  await scanLocalSessions(join(codex, 'sessions'), 'codex', snapshots)
  await scanLocalSessions(join(codex, 'archived_sessions'), 'codex', snapshots)
  await scanLocalSessions(join(claude, 'projects'), 'claude', snapshots)
  for (const path of await trackedBackups(git)) {
    const parts = path.split('/')
    if (parts[1] === machine || exclusions.machines.includes(parts[1]) || exclusions.files.includes(path)) continue
    let bytes
    try { bytes = await stableRead(join(root, ...parts)) } catch (error) { if (error.code !== 'ENOENT') throw error }
    snapshots.push({ source: parts[2], path, bytes: bytes || Buffer.alloc(0) })
  }
  const plan = planSessionImports(snapshots, exclusions.sessions, resolutions)
  let imported = 0, skipped = 0, updated = 0
  for (const snapshot of plan.imports) {
    const sourceMachine = snapshot.path.split('/')[1]
    const destination = restoreDestination(config, snapshot.path.replace(/\.conflict-[a-f0-9]{64}\.jsonl$/, '.jsonl'), sourceMachine)
    await prepareImportDirectory(snapshot.source === 'codex' ? codex : claude, destination)
    const temporary = join(dirname(destination), `.session-backup-${randomUUID()}.tmp`)
    let created = false
    try {
      await writeFile(temporary, snapshot.bytes, { flag: 'wx', mode: 0o600 })
      created = true
      await link(temporary, destination)
      imported++
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      skipped++
    } finally { if (created) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  }
  // Existing transcripts are replaced only while no writer is detected; the replaced bytes are kept.
  const idleMs = Math.max(1, Number(config.idleMinutes) || 30) * 60000
  const recoveryRoot = join(homedir(), '.local', 'share', 'orca-session-backup', 'replaced')
  for (const { identity, local, remote } of plan.updates) {
    if (await sessionBusy(local.path, identity.id, idleMs)) { skipped++; continue }
    if (await replaceLocalSession(local.path, local.bytes, remote.bytes, recoveryRoot)) updated++
    else skipped++
  }
  return { imported, updated, conflicts: plan.conflicts.length, deferred: plan.deferred.length + skipped + unresolved.size }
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
  await recoverIntegration(root, git)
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

function parseExclusions(text) {
  const value = JSON.parse(text)
  if (!value || !Array.isArray(value.files) || value.files.some(path => typeof path !== 'string') || !Array.isArray(value.machines) || value.machines.some(machine => typeof machine !== 'string') || (value.sessions !== undefined && (!Array.isArray(value.sessions) || value.sessions.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))) || (value.sessionFiles !== undefined && (!value.sessionFiles || typeof value.sessionFiles !== 'object' || Array.isArray(value.sessionFiles) || Object.values(value.sessionFiles).some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))))) throw new Error('Invalid backup exclusion list.')
  value.sessions ??= []
  value.sessionFiles ??= {}
  return value
}

function unresolvedExclusionSources(exclusions) {
  const sources = new Set()
  for (const path of exclusions.files) {
    if (exclusions.sessionFiles[path] && exclusions.sessions.includes(exclusions.sessionFiles[path])) continue
    const match = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(codex|claude)\//.exec(path)
    if (match) sources.add(match[1])
    else { sources.add('codex'); sources.add('claude') }
  }
  return sources
}

function parseResolutions(text) {
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([key, entry]) => !/^[a-f0-9]{64}$/.test(key) || !entry || typeof entry !== 'object' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size <= 0)) throw new Error('Invalid backup resolution list.')
  return value
}

async function readResolutions(root) {
  try { return parseResolutions(await readFile(join(root, '.session-backup-resolutions.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}

async function readExclusions(root) {
  try {
    const value = parseExclusions(await readFile(join(root, '.session-backup-exclusions.json'), 'utf8'))
    for (const path of value.files) {
      if (value.sessionFiles[path] && value.sessions.includes(value.sessionFiles[path])) continue
      const match = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(codex\/(?:sessions|archived_sessions)|claude\/projects)\/.+\.jsonl$/.exec(path)
      if (!match || path.split('/').some(part => part === '.' || part === '..' || part.includes('\\'))) continue
      const source = match[1].startsWith('codex/') ? 'codex' : 'claude'
      const parents = await run('git', ['-C', root, 'log', '-1', '--diff-filter=D', '--format=%P', 'HEAD', '--', `:(literal)${path}`])
      const parent = parents.split(/\s+/)[0]
      if (!/^[a-f0-9]{40,64}$/.test(parent)) continue
      if (!await run('git', ['-C', root, 'ls-tree', '-z', parent, '--', `:(literal)${path}`])) continue
      let stdout
      try { ({ stdout } = await execute('git', ['-C', root, 'show', `${parent}:${path}`], { encoding: 'buffer', timeout: 120000, maxBuffer: 64 * 1024 * 1024 })) }
      catch (error) { if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') continue; throw error }
      const identity = sessionIdentity(source, stdout)
      if (!identity) continue
      const hash = sessionIdentityHash(identity)
      value.sessionFiles[path] = hash
      value.sessions = [...new Set([...value.sessions, hash])].sort()
    }
    return value
  }
  catch (error) {
    if (error.code === 'ENOENT') return { files: [], machines: [], sessions: [], sessionFiles: {} }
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
  await recoverIntegration(root, git)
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
  const resolutions = await readResolutions(root)
  const conflicts = findSessionConflicts(snapshots).map(({ identity, branches }) => {
    const target = resolvedTarget(branches, resolutions[sessionIdentityHash(identity)])
    return { identity, paths: branches.map(branch => branch.path), chosen: target && target !== 'conflict' ? target.path : null }
  })
  return { files, conflicts }
}

export async function deleteBackup(repository, target) {
  const { root, git } = await managementCheckout(repository)
  const files = await trackedBackups(git)
  const isMachine = /^machines\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(target)
  let matches = isMachine ? files.filter(file => file.startsWith(target + '/')) : files.filter(file => file === target)
  if (!matches.length) throw new Error('The selected backup no longer exists. Refresh and try again.')
  const exclusions = await readExclusions(root)
  if (isMachine) exclusions.machines = [...new Set([...exclusions.machines, target.slice(9)])].sort()
  else {
    // Remove every copy of the session on every machine, including its subagent transcripts.
    const source = target.split('/')[2]
    const identity = sessionIdentity(source, await readFile(join(root, ...target.split('/'))))
    const hashes = new Map()
    if (identity) {
      for (const file of files) {
        if (file.split('/')[2] !== source) continue
        const bytes = await stableRead(join(root, ...file.split('/')))
        const other = bytes && sessionIdentity(source, bytes)
        if (other && (other.id === identity.id || other.id.startsWith(`${identity.id}/agent-`))) hashes.set(file, sessionIdentityHash(other))
      }
      matches = [...hashes.keys()]
    }
    exclusions.files = [...new Set([...exclusions.files, ...matches])].sort()
    for (const [file, hash] of hashes) {
      exclusions.sessions = [...new Set([...exclusions.sessions, hash])].sort()
      exclusions.sessionFiles[file] = hash
    }
  }
  await writeFile(join(root, '.session-backup-exclusions.json'), JSON.stringify(exclusions, null, 2) + '\n', { mode: 0o600 })
  for (const file of matches) await git('rm', '-q', '--', file)
  await git('add', '--', '.session-backup-exclusions.json')
  await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', isMachine ? 'Remove machine backup' : 'Remove session backup')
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
      const relation = compareSnapshots(destinationBytes, sourceBytes)
      state = sourceBytes.equals(destinationBytes) ? 'identical' : relation === 'incomplete' ? 'conflict' : relation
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

export async function prepareConflictBranch(repository, path) {
  const { root, git } = await managementCheckout(String(repository || ''))
  if (typeof path !== 'string' || !(await trackedBackups(git)).includes(path)) throw new Error('Selected backup is unavailable; refresh and retry.')
  const parts = path.split('/'), machine = parts[1], source = parts[2]
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(machine) || exclusions.files.includes(path)) throw new Error('Selected backup is excluded.')
  const bytes = await stableRead(join(root, ...parts))
  const identity = bytes && sessionIdentity(source, bytes)
  if (!identity || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identity.id)) throw new Error('Selected snapshot does not contain a complete session UUID.')
  if (exclusions.sessions.includes(sessionIdentityHash(identity))) throw new Error('Selected session is excluded.')
  const parent = join(homedir(), '.local', 'share', 'orca-session-backup', 'branches')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const branchHome = await mkdtemp(join(parent, `${source}-`))
  const destination = restoreDestination({ codexHome: branchHome, claudeHome: branchHome }, path.replace(/\.conflict-[a-f0-9]{64}\.jsonl$/, '.jsonl'), machine)
  await prepareImportDirectory(branchHome, destination)
  await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 })
  const quotedHome = `'${branchHome.replace(/'/g, "'\\''")}'`
  const command = source === 'codex' ? `CODEX_HOME=${quotedHome} codex resume ${identity.id}` : `CLAUDE_CONFIG_DIR=${quotedHome} claude --resume ${identity.id}`
  return { branchHome, command, source, sessionId: identity.id }
}

// Record the selected snapshot as the branch every machine continues; other branches stay in the backup.
export async function resolveConflict(repository, path) {
  const { root, git } = await managementCheckout(String(repository || ''))
  if (typeof path !== 'string' || !(await trackedBackups(git)).includes(path)) throw new Error('Selected backup is unavailable; refresh and retry.')
  const parts = path.split('/'), source = parts[2]
  const exclusions = await readExclusions(root)
  if (exclusions.machines.includes(parts[1]) || exclusions.files.includes(path)) throw new Error('Selected backup is excluded.')
  const bytes = await stableRead(join(root, ...parts))
  const identity = bytes && sessionIdentity(source, bytes)
  if (!identity) throw new Error('Selected snapshot does not contain a complete, identifiable session.')
  const hash = sessionIdentityHash(identity)
  if (exclusions.sessions.includes(hash)) throw new Error('Selected session is excluded.')
  const resolutions = await readResolutions(root)
  resolutions[hash] = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
  await writeFile(join(root, '.session-backup-resolutions.json'), JSON.stringify(resolutions, null, 2) + '\n', { mode: 0o600 })
  await git('add', '--', '.session-backup-resolutions.json')
  if (await git('status', '--porcelain')) {
    await git('-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost', 'commit', '-m', 'Choose session branch')
    await git('push')
  }
  return { source, sessionId: identity.id }
}

// Newest modification time (ms) of any local transcript; used to sync once sessions go quiet.
export async function latestTranscriptChange(config) {
  const codex = resolve(config.codexHome || join(homedir(), '.codex')), claude = resolve(config.claudeHome || join(homedir(), '.claude'))
  let latest = 0
  const walk = async dir => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try { latest = Math.max(latest, (await lstat(path)).mtimeMs) } catch (error) { if (error.code !== 'ENOENT') throw error }
      }
    }
  }
  for (const dir of [join(codex, 'sessions'), join(codex, 'archived_sessions'), join(claude, 'projects')]) await walk(dir)
  return latest
}

// True when the backup repository has commits this machine has not fetched yet.
export async function remoteHasChanges(repository) {
  repository = String(repository || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repository)) return false
  const root = join(homedir(), '.local', 'share', 'orca-session-backup', createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 20))
  const git = (...args) => run('git', ['-C', root, ...args])
  let upstream, branch
  try { upstream = await git('rev-parse', '@{upstream}'); branch = await git('branch', '--show-current') } catch { return false }
  const remote = (await git('ls-remote', 'origin', `refs/heads/${branch}`)).split(/\s+/)[0]
  return !!remote && remote !== upstream
}
