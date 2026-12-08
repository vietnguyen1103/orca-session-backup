import { test } from 'node:test'
import assert from 'node:assert/strict'
import { translateError, run } from '../src/repo-checkout.mjs'

test('translates the failures people hit into a message and a fix', () => {
  assert.match(translateError({ code: 'ENOENT' }, 'gh', ['auth', 'status']).message, /GitHub CLI \(gh\) is not installed/)
  assert.match(translateError({ code: 'ENOENT' }, 'git', ['--version']).fix, /git-scm\.com/)
  const auth = translateError({ message: 'Command failed', stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login' }, 'gh', ['repo', 'view', 'me/repo'])
  assert.deepEqual([auth.message, auth.fix], ['GitHub CLI is not logged in.', 'gh auth login'])
  const missing = translateError({ stderr: 'GraphQL: Could not resolve to a Repository with the name \'me/repo\'.' }, 'gh', ['repo', 'view', 'me/repo', '--json', 'visibility'])
  assert.match(missing.message, /me\/repo was not found/)
  assert.equal(missing.fix, 'gh repo create me/repo --private')
  const rejected = translateError({ stderr: ' ! [rejected]        main -> main (fetch first)' }, 'git', ['-C', '/x', 'push', 'origin', 'main'])
  assert.match(rejected.message, /rejected the push/)
  const timeout = translateError({ killed: true, signal: 'SIGTERM' }, 'git', ['-C', '/x', 'pull', '--rebase'])
  assert.match(timeout.message, /`git pull` timed out/)
  assert.equal(translateError({ stderr: 'fatal: Needed a single revision' }, 'git', ['-C', '/x', 'rev-parse', 'HEAD']), null)
})

test('run keeps the original error behind the readable one', async () => {
  const saved = process.env.PATH
  process.env.PATH = '/nonexistent'
  const logged = console.error
  console.error = () => {}
  try {
    await assert.rejects(run('gh', ['--version']), error => error.message === 'GitHub CLI (gh) is not installed or not on PATH.' && error.cause?.code === 'ENOENT' && error.code === 'ENOENT' && /cli\.github\.com/.test(error.fix))
  } finally { process.env.PATH = saved; console.error = logged }
})
