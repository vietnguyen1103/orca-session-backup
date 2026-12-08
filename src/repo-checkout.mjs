import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { mkdir, lstat, writeFile, link, unlink, rename } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { MACHINE_PATTERN, REPOSITORY_PATTERN, checkoutRoot, conflictPathFor, isTranscriptName, parseBackupPath } from './backup-paths.mjs'
import { decodeTranscript } from './transcript-file.mjs'
import { sessionIdentity } from './session-identity.mjs'
import { compareSnapshots } from './session-comparison.mjs'
import { beginIntegration, preserveIntegrationFile, recoverIntegration } from './integration-recovery.mjs'
import { parseExclusions } from './exclusions.mjs'
import { parseResolutions } from './conflicts.mjs'
import { filterCatalogText } from './catalog.mjs'

export const execute = promisify(execFile)
export const COMMIT_IDENTITY = ['-c', 'user.name=Session Backup', '-c', 'user.email=session-backup@localhost']
const COMMAND_TIMEOUT_MS = 120000

// The first argument that is not an option or an option's value: `push` in `git -C root push`.
function subcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C' || args[i] === '-c') { i++; continue }
    if (!args[i].startsWith('-')) return args[i] === 'repo' ? `repo ${args[i + 1] || ''}`.trim() : args[i]
  }
  return ''
}

// Readable message and fix for the failures people actually hit; null for anything else.
export function translateError(error, command, args = []) {
  const text = `${error?.message || ''}\n${error?.stderr || ''}`
  const repository = command === 'gh' && args[0] === 'repo' && REPOSITORY_PATTERN.test(String(args[2] || '')) ? args[2] : null
  if (error?.code === 'ENOENT' && command === 'gh') return { message: 'GitHub CLI (gh) is not installed or not on PATH.', fix: 'Install GitHub CLI from https://cli.github.com, then restart Orca.' }
  if (error?.code === 'ENOENT' && command === 'git') return { message: 'Git is not installed or not on PATH.', fix: 'Install Git from https://git-scm.com/downloads, then restart Orca.' }
  if (error?.code === 'ETIMEDOUT' || (error?.killed && error?.signal === 'SIGTERM')) return { message: `\`${[command, subcommand(args)].filter(Boolean).join(' ')}\` timed out after ${COMMAND_TIMEOUT_MS / 1000} seconds.`, fix: 'Check the network connection to GitHub, then run Sync now again.' }
  if (command === 'gh' && /not logged in|gh auth login|authentication required|HTTP 401|bad credentials/i.test(text)) return { message: 'GitHub CLI is not logged in.', fix: 'gh auth login' }
  if (/Could not resolve to a Repository|repository not found|HTTP 404/i.test(text)) return { message: repository ? `Repository ${repository} was not found, or this GitHub account cannot see it.` : 'The backup repository was not found, or this GitHub account cannot see it.', fix: repository ? `gh repo create ${repository} --private` : 'Check the repository setting and that `gh auth status` shows the right account.' }
  if (command === 'git' && args.includes('push') && /\[rejected\]|\[remote rejected\]|failed to push|non-fast-forward|fetch first|permission to .* denied|HTTP 403/i.test(text)) return { message: 'GitHub rejected the push of the backup.', fix: 'Run Sync now again. If it keeps failing, check that this GitHub account can push to the repository.' }
  return null
}

export async function run(command, args, cwd) {
  try {
    const { stdout } = await execute(command, args, { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    return stdout.trim()
  } catch (error) {
    const translated = translateError(error, command, args)
    if (!translated) throw error
    console.error(`Session Backup: ${command} ${args.slice(0, 3).join(' ')} failed: ${error.message}${error.stderr ? `\n${String(error.stderr).trim()}` : ''}`)
    throw Object.assign(new Error(translated.message), { userMessage: translated.message, fix: translated.fix, code: error.code, stderr: error.stderr, stdout: error.stdout, signal: error.signal, killed: error.killed, cause: error })
  }
}

// Bytes of a blob, index stage or commit path (`<rev>:<path>` or `:<stage>:<path>`).
export async function gitShow(root, spec) {
  return (await execute('git', ['-C', root, 'show', spec], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: COMMAND_TIMEOUT_MS })).stdout
}

export function validateRepository(repository) {
  repository = String(repository || '').trim()
  if (!REPOSITORY_PATTERN.test(repository)) throw new Error('Configure a GitHub repository as owner/repo.')
  return repository
}

export function validateMachine(machine, message = 'Configure a unique machine name using letters, numbers, hyphens or underscores.') {
  machine = String(machine || '').trim()
  if (!MACHINE_PATTERN.test(machine)) throw new Error(message)
  return machine
}

export async function repositoryVisibility(repository) {
  return run('gh', ['repo', 'view', repository, '--json', 'visibility', '--jq', '.visibility'])
}

// The local checkout of the backup repository, validated for every operation: the repository is
// private, the checkout's origin is that repository, an interrupted integration is recovered and
// the worktree is clean. With `machine`, copies left by this machine's interrupted backup are
// discarded first; with `pull`, remote commits are fast-forwarded.
export async function openCheckout(repository, { pull = false, machine = null } = {}) {
  repository = validateRepository(repository)
  if (await repositoryVisibility(repository) !== 'PRIVATE') throw new Error('Repository must be private; nothing was synced or changed.')
  const root = checkoutRoot(repository)
  await mkdir(dirname(root), { recursive: true, mode: 0o700 })
  let exists = false
  try { exists = (await lstat(join(root, '.git'))).isDirectory() } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!exists) await run('gh', ['repo', 'clone', repository, root], dirname(root))
  const git = (...args) => run('git', ['-C', root, ...args])
  const origin = await git('remote', 'get-url', 'origin')
  const normalized = origin.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '').toLowerCase()
  if (normalized !== `https://github.com/${repository}`.toLowerCase()) throw new Error('Backup checkout origin does not match the configured GitHub repository.')
  await recoverIntegration(root, git)
  if (machine) await discardInterruptedBackup(git, root, machine)
  if (await git('status', '--porcelain')) throw new Error('Backup checkout has uncommitted changes. Resolve them before syncing.')
  if (pull) await git('pull', '--ff-only')
  return { root, git, repository }
}

// A sync stopped while copying leaves this machine's transcript copies, and its catalog file,
// uncommitted. Both are regenerated from the local sources, so they are discarded; anything else
// stays an error.
export async function discardInterruptedBackup(git, root, machine) {
  // Read untrimmed output: each entry starts with a two-character status that may begin with a space.
  const { stdout } = await execute('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
  const tokens = stdout.split('\0').filter(Boolean)
  if (!tokens.length) return
  const prefix = `machines/${machine}/`, catalog = `catalog/${machine}.json`
  let catalogChanged = false
  for (let i = 0; i < tokens.length; i++) {
    const path = tokens[i].slice(3)
    if (path === catalog) catalogChanged = true
    else if (!path.startsWith(prefix) || !isTranscriptName(path) || path.split('/').some(part => part === '..')) return
    if (/^[RC]/.test(tokens[i])) i++
  }
  await git('reset', '-q', '--', `machines/${machine}`)
  await git('checkout', '--', `machines/${machine}`).catch(() => {})
  await git('clean', '-fdq', '--', `machines/${machine}`)
  if (catalogChanged) {
    await git('reset', '-q', '--', catalog).catch(() => {})
    await git('checkout', '--', catalog).catch(() => {})
    await git('clean', '-fq', '--', catalog)
  }
}

export async function atomicBackupWrite(root, destination, bytes, preserve = false) {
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

// Rebase this machine's commits onto the remote. Conflicts the plugin understands are resolved
// without losing data: exclusion lists are merged, resolutions keep the latest choice, catalog
// files are regenerated, and divergent transcripts are both kept. Anything else stops the sync.
export async function integrateRemote(git, root, machine = null) {
  const recovery = await beginIntegration(root)
  try {
    try { await git(...COMMIT_IDENTITY, 'pull', '--rebase') }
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
          const catalog = /^catalog\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.json$/.exec(path)
          if (catalog) {
            // This machine's own catalog comes from its replayed commit; every other machine's from
            // the remote. Entries for paths no longer tracked are dropped; readers re-check anyway.
            const text = await git('show', `:${catalog[1] === machine ? 3 : 2}:${path}`).catch(() => null)
            if (text === null) { await git('rm', '-q', '--ignore-unmatch', '--', path); continue }
            const tracked = new Set((await git('ls-files', '-z', '--', `machines/${catalog[1]}/`)).split('\0').filter(Boolean))
            await writeFile(join(root, path), filterCatalogText(text, tracked), { mode: 0o600 })
            await git('add', '--', path)
            continue
          }
          const parsed = parseBackupPath(path)
          if (!parsed) throw error
          // One side deleted the backup (a deletion from the panel, recorded as an exclusion) while
          // the other changed it: keep the deletion. Transcripts in the agent folders are not touched,
          // so the changed version is still on the machine that made it.
          const stages = new Set((await git('ls-files', '-u', '-z', '--', path)).split('\0').filter(Boolean).map(line => line.split(/\s+/)[2]))
          if (!stages.has('2') || !stages.has('3')) { await git('rm', '-q', '--', path); continue }
          const remote = await gitShow(root, `:2:${path}`), local = await gitShow(root, `:3:${path}`)
          const remoteBytes = decodeTranscript(remote, path), localBytes = decodeTranscript(local, path)
          const remoteId = remoteBytes && sessionIdentity(parsed.source, remoteBytes), localId = localBytes && sessionIdentity(parsed.source, localBytes)
          if (!remoteId || !localId || remoteId.id !== localId.id) throw error
          if (!(await lstat(join(root, ...path.split('/')))).isFile()) throw error
          const relation = compareSnapshots(remoteBytes, localBytes)
          if (relation === 'conflict' || relation === 'local-extends-remote') {
            const preservedPath = conflictPathFor(path, createHash('sha256').update(remoteBytes).digest('hex'))
            await preserveIntegrationFile(root, recovery, preservedPath, remote)
            await git('add', '--', preservedPath)
          }
          await writeFile(join(root, ...path.split('/')), local, { mode: 0o600 })
          await git('add', '--', path)
        }
        try {
          await git(...COMMIT_IDENTITY, '-c', 'core.editor=true', 'rebase', '--continue')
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
