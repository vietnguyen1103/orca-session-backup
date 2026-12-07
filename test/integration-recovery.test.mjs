import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beginIntegration, preserveIntegrationFile, recoverIntegration } from '../src/integration-recovery.mjs'

async function checkout() {
  const root = await mkdtemp(join(tmpdir(), 'backup-recovery-unit-'))
  execFileSync('git', ['init', '-q', root])
  const git = async (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  return { root, git }
}

test('does not interrupt a live integration and cleans its own abandoned file', async () => {
  const { root, git } = await checkout()
  const path = 'machines/a/codex/sessions/file.jsonl', full = join(root, path)
  await mkdir(dirname(full), { recursive: true })
  const state = await beginIntegration(root)
  await preserveIntegrationFile(root, state, path, Buffer.from('{}\n'))
  await assert.rejects(recoverIntegration(root, git), /still running/)
  assert.equal(await readFile(full, 'utf8'), '{}\n')
  await recoverIntegration(root, git, true)
  await assert.rejects(lstat(full), { code: 'ENOENT' })
})

test('does not remove a pre-existing file with the same contents', async () => {
  const { root, git } = await checkout()
  const path = 'machines/a/codex/sessions/file.jsonl', full = join(root, path)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, '{}\n')
  const before = await lstat(full, { bigint: true })
  const state = await beginIntegration(root)
  await preserveIntegrationFile(root, state, path, Buffer.from('{}\n'))
  await recoverIntegration(root, git, true)
  assert.equal((await lstat(full, { bigint: true })).ino, before.ino)
  assert.equal(await readFile(full, 'utf8'), '{}\n')
})
