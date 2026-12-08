import { lstat } from 'node:fs/promises'
import { MACHINE_PATTERN, REPOSITORY_PATTERN, checkoutRoot, sourceRoots } from './backup-paths.mjs'
import { run as defaultRun, translateError } from './repo-checkout.mjs'
import { readExclusionsFile } from './exclusions.mjs'

async function isDirectory(path) {
  try { return (await lstat(path)).isDirectory() } catch { return false }
}

// What blocks a sync and how to fix it, in the order a first-time user fixes it. Blocking checks:
// git, gh, gh login, repository set/exists/private, machine name. Home folders are warnings, since
// a Claude-only user still syncs; they block only when every transcript folder is missing.
// A check that depends on a failed one is reported as skipped. The plugin never creates the
// repository; it shows the command instead.
export async function runPreflight(config = {}, { run = defaultRun, directoryExists = isDirectory } = {}) {
  const checks = []
  const add = (id, ok, message, fix = null, blocking = true) => { checks.push({ id, ok, message, fix, blocking }); return ok }
  const skip = (id, message) => checks.push({ id, ok: false, skipped: true, message, fix: null, blocking: true })
  const attempt = async (command, args) => {
    try { return { output: await run(command, args) } }
    catch (error) { return { error: error.userMessage ? error : { ...error, ...(translateError(error, command, args) || {}) } } }
  }
  const repository = String(config.repository || '').trim()
  const machine = String(config.machine || '').trim()

  const git = await attempt('git', ['--version'])
  add('git', !git.error, git.error ? 'Git is not installed or not on PATH.' : 'Git is installed.', git.error ? 'Install Git from https://git-scm.com/downloads, then restart Orca.' : null)
  const gh = await attempt('gh', ['--version'])
  const ghOk = add('gh', !gh.error, gh.error ? 'GitHub CLI (gh) is not installed or not on PATH.' : 'GitHub CLI is installed.', gh.error ? 'Install GitHub CLI from https://cli.github.com, then restart Orca.' : null)
  let authOk = false
  if (!ghOk) skip('gh-auth', 'GitHub login not checked until gh is installed.')
  else {
    const auth = await attempt('gh', ['auth', 'status'])
    authOk = add('gh-auth', !auth.error, auth.error ? 'GitHub CLI is not logged in.' : 'GitHub CLI is logged in.', auth.error ? 'gh auth login' : null)
  }
  let repositoryExists = false
  if (!repository) add('repository', false, 'No backup repository is set.', 'Set "Private GitHub repository (owner/repo)" in Settings → Session Backup.')
  else if (!REPOSITORY_PATTERN.test(repository)) add('repository', false, `"${repository}" is not an owner/repo name.`, 'Set the repository as owner/repo, for example me/agent-sessions.')
  else if (!authOk) skip('repository', 'Repository not checked until GitHub CLI is logged in.')
  else {
    const view = await attempt('gh', ['repo', 'view', repository, '--json', 'visibility', '--jq', '.visibility'])
    repositoryExists = !view.error
    add('repository', repositoryExists, repositoryExists ? `Repository ${repository} exists.` : view.error.message || `Repository ${repository} was not found.`, repositoryExists ? null : view.error.fix || `gh repo create ${repository} --private`)
    if (repositoryExists) add('private', view.output === 'PRIVATE', view.output === 'PRIVATE' ? 'Repository is private.' : `Repository ${repository} is ${String(view.output || 'not private').toLowerCase()}. Transcripts can contain secrets, so sync stays off.`, view.output === 'PRIVATE' ? null : `gh repo edit ${repository} --visibility private --accept-visibility-change-consequences`)
  }
  if (repository && !repositoryExists && !checks.some(check => check.id === 'private')) skip('private', 'Visibility not checked until the repository exists.')
  if (!machine) add('machine', false, 'No machine name is set.', 'Set "Unique machine name" in Settings → Session Backup, for example laptop.')
  else if (!MACHINE_PATTERN.test(machine)) add('machine', false, `"${machine}" is not a valid machine name.`, 'Use up to 64 letters, numbers, hyphens or underscores, starting with a letter or number.')
  else {
    let excluded = false
    if (REPOSITORY_PATTERN.test(repository)) excluded = (await readExclusionsFile(checkoutRoot(repository)).catch(() => ({ machines: [] }))).machines.includes(machine)
    add('machine', !excluded, excluded ? `The backup of machine "${machine}" was deleted, so that name cannot sync again.` : `Machine name "${machine}" is valid.`, excluded ? 'Choose a new machine name in Settings → Session Backup.' : null)
  }
  const roots = sourceRoots(config)
  const present = []
  for (const source of ['codex', 'claude']) {
    const main = roots.find(entry => entry.source === source && entry.folder !== 'archived_sessions')
    const ok = await directoryExists(main.root)
    if (ok) present.push(source)
    const label = source === 'codex' ? 'Codex' : 'Claude'
    add(`${source}-home`, ok, ok ? `${label} transcripts found in ${main.root}.` : `${label} transcript folder ${main.root} does not exist; ${label} sessions are skipped.`, ok ? null : `Set "${label} home" in Settings if ${label} lives elsewhere.`, false)
  }
  if (!present.length) add('sources', false, 'Neither Codex nor Claude transcript folders exist, so there is nothing to back up.', 'Set "Codex home" or "Claude home" in Settings → Session Backup.')
  const blocking = checks.filter(check => check.blocking && !check.ok)
  return { ok: !blocking.length, checks, firstFailure: blocking[0] || null }
}
