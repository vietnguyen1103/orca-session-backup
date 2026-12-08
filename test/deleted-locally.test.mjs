import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { syncBackup, deleteSessions, restoreDeletedSession } from '../src/backup.mjs'
import { ledgerPath } from '../src/sync.mjs'
import { fakeGitHub, writeOld, codexSession } from './helpers/fake-github.mjs'

test('a session deleted on this machine is not brought back and can be restored or deleted everywhere', async () => {
  const hub = await fakeGitHub('deleted-locally-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const keep = randomUUID(), gone = randomUUID()
  await writeOld(join(a.codexHome, 'sessions', 'keep.jsonl'), codexSession(keep))
  await writeOld(join(a.codexHome, 'sessions', 'gone.jsonl'), codexSession(gone))
  await a.run(syncBackup)
  assert.equal((await b.run(syncBackup)).imported, 2)
  await b.run(syncBackup)
  await unlink(join(a.codexHome, 'sessions', 'gone.jsonl'))
  const first = await a.run(syncBackup)
  assert.equal(first.imported, 0)
  assert.deepEqual(first.deletedLocally.map(entry => entry.sessionId), [gone])
  await assert.rejects(readFile(join(a.codexHome, 'sessions', 'gone.jsonl')), { code: 'ENOENT' })
  // Restore to this machine clears the state.
  const restored = await a.run(config => restoreDeletedSession(config, first.deletedLocally[0].hash))
  assert.equal(restored.path, join(a.codexHome, 'sessions', 'gone.jsonl'))
  assert.equal((await a.run(syncBackup)).deletedLocally.length, 0)
  // Delete from backup on every machine: every copy goes, and the exclusion keeps it out.
  await unlink(join(a.codexHome, 'sessions', 'gone.jsonl'))
  const again = await a.run(syncBackup)
  const removed = await a.run(config => deleteSessions(config, [again.deletedLocally[0].hash]))
  assert.equal(removed.removed, 2)
  assert.ok(!hub.tree().some(path => path.endsWith('gone.jsonl')))
  assert.equal((await a.run(syncBackup)).deletedLocally.length, 0)
  await b.run(syncBackup)
  assert.ok(!hub.tree().some(path => path.endsWith('gone.jsonl')))
  assert.match(await readFile(join(b.codexHome, 'sessions', 'gone.jsonl'), 'utf8'), new RegExp(gone))
})

test('a missing source folder is not a deletion', async () => {
  const hub = await fakeGitHub('deleted-missing-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const id = randomUUID()
  await writeOld(join(a.codexHome, 'sessions', 'one.jsonl'), codexSession(id))
  await a.run(syncBackup)
  await b.run(syncBackup)
  await rm(a.codexHome, { recursive: true })
  const result = await a.run(syncBackup)
  assert.deepEqual([result.deletedLocally.length, result.imported], [0, 0])
  assert.ok(result.missingSources.includes(join(a.codexHome, 'sessions')))
})

test('a session imported and deleted before its first backup here is not imported again', async () => {
  const hub = await fakeGitHub('deleted-ledger-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const id = randomUUID()
  await writeOld(join(a.codexHome, 'sessions', 'one.jsonl'), codexSession(id))
  await a.run(syncBackup)
  // B's import happens after its own backup step, so its backup does not hold the session yet.
  assert.equal((await b.run(syncBackup)).imported, 1)
  assert.ok(!hub.tree('machines/b/').length)
  await unlink(join(b.codexHome, 'sessions', 'one.jsonl'))
  const result = await b.run(syncBackup)
  assert.deepEqual([result.imported, result.deletedLocally.map(entry => entry.sessionId)], [0, [id]])
  // A corrupt ledger is reported and never blocks the backup.
  await b.run(async config => writeFile(ledgerPath(config.repository), '{not json'))
  await writeOld(join(b.codexHome, 'sessions', 'new.jsonl'), codexSession(randomUUID()))
  const after = await b.run(syncBackup)
  assert.ok(after.warnings.some(warning => /ledger/.test(warning)))
  assert.ok(hub.tree('machines/b/').includes('machines/b/codex/sessions/new.jsonl'))
})

test('without zstd, compressed Codex transcripts make Codex sessions never count as deleted', async () => {
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { execFileSync } = await import('node:child_process')
  const zlib = (await import('node:zlib')).default
  const home = await mkdtemp(join(tmpdir(), 'no-zstd-'))
  await writeOld(join(home, '.codex', 'sessions', 'plain.jsonl'), codexSession(randomUUID()))
  await writeOld(join(home, '.codex', 'sessions', 'old.jsonl.zst'), zlib.zstdCompressSync(codexSession(randomUUID())))
  await writeOld(join(home, '.claude', 'projects', 'p', 'c.jsonl'), Buffer.from('{}\n'))
  const scanner = new URL('../src/snapshots.mjs', import.meta.url).href
  const script = `const zlib = require('node:zlib'); delete zlib.zstdDecompressSync; delete zlib.zstdCompressSync
import(${JSON.stringify(scanner)}).then(async ({ scanLocalSessions }) => {
  const scan = await scanLocalSessions({ codexHome: ${JSON.stringify(join(home, '.codex'))}, claudeHome: ${JSON.stringify(join(home, '.claude'))} })
  process.stdout.write(JSON.stringify({ present: [...scan.present].sort(), files: scan.snapshots.length }))
})`
  const result = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }))
  assert.deepEqual(result, { present: ['claude'], files: 2 })
})
