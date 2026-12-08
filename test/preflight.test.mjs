import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPreflight } from '../src/preflight.mjs'

// A stand-in for `run` that answers like git and gh would.
function fakeRun({ gh = true, git = true, loggedIn = true, visibility = 'PRIVATE', found = true } = {}) {
  return async (command, args) => {
    if ((command === 'gh' && !gh) || (command === 'git' && !git)) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
    if (args[0] === '--version') return `${command} version 2`
    if (args[0] === 'auth') { if (!loggedIn) throw Object.assign(new Error('Command failed'), { stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login' }); return '' }
    if (args[0] === 'repo') { if (!found) throw Object.assign(new Error('Command failed'), { stderr: "GraphQL: Could not resolve to a Repository with the name 'me/repo'." }); return visibility }
    throw new Error(`unexpected ${command} ${args.join(' ')}`)
  }
}

async function homes(...present) {
  const dir = await mkdtemp(join(tmpdir(), 'preflight-'))
  for (const path of present) await mkdir(join(dir, path), { recursive: true })
  return { codexHome: join(dir, 'codex'), claudeHome: join(dir, 'claude') }
}
const failing = result => result.checks.filter(check => !check.ok && !check.skipped).map(check => check.id)

test('passes when everything is in place', async () => {
  const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions', 'claude/projects') }, { run: fakeRun() })
  assert.equal(result.ok, true)
  assert.deepEqual(failing(result), [])
})

test('a missing gh is readable, has a fix, and skips the checks that depend on it', async () => {
  const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions') }, { run: fakeRun({ gh: false }) })
  assert.equal(result.ok, false)
  assert.equal(result.firstFailure.id, 'gh')
  assert.match(result.firstFailure.fix, /cli\.github\.com/)
  assert.ok(result.checks.find(check => check.id === 'gh-auth').skipped)
  assert.ok(result.checks.find(check => check.id === 'repository').skipped)
})

test('not logged in points at gh auth login', async () => {
  const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions') }, { run: fakeRun({ loggedIn: false }) })
  assert.deepEqual([result.firstFailure.id, result.firstFailure.fix], ['gh-auth', 'gh auth login'])
})

test('a public repository blocks sync', async () => {
  const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions') }, { run: fakeRun({ visibility: 'PUBLIC' }) })
  assert.equal(result.firstFailure.id, 'private')
  assert.match(result.firstFailure.fix, /gh repo edit me\/repo --visibility private/)
})

test('a missing repository shows the command to create it, and the plugin does not create it', async () => {
  const calls = []
  const run = fakeRun({ found: false })
  const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions') }, { run: (command, args) => { calls.push(`${command} ${args.join(' ')}`); return run(command, args) } })
  assert.equal(result.firstFailure.id, 'repository')
  assert.equal(result.firstFailure.fix, 'gh repo create me/repo --private')
  assert.ok(!calls.some(call => call.includes('create')))
})

test('an excluded machine name is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preflight-home-'))
  const saved = process.env.HOME
  process.env.HOME = dir
  try {
    const { checkoutRoot } = await import('../src/backup-paths.mjs')
    const { writeFile } = await import('node:fs/promises')
    await mkdir(checkoutRoot('me/repo'), { recursive: true })
    await writeFile(join(checkoutRoot('me/repo'), '.session-backup-exclusions.json'), JSON.stringify({ files: [], machines: ['laptop'] }))
    const result = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('codex/sessions') }, { run: fakeRun() })
    assert.equal(result.firstFailure.id, 'machine')
    assert.match(result.firstFailure.message, /was deleted/)
  } finally { process.env.HOME = saved }
})

test('a missing Codex home is a warning when Claude is present; both missing blocks', async () => {
  const claudeOnly = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes('claude/projects') }, { run: fakeRun() })
  assert.equal(claudeOnly.ok, true)
  const codex = claudeOnly.checks.find(check => check.id === 'codex-home')
  assert.deepEqual([codex.ok, codex.blocking], [false, false])
  const none = await runPreflight({ repository: 'me/repo', machine: 'laptop', ...await homes() }, { run: fakeRun() })
  assert.equal(none.ok, false)
  assert.equal(none.firstFailure.id, 'sources')
})
