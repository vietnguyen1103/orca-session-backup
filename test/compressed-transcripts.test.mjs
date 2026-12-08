import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { syncBackup, previewRestore, restoreSessions, prepareConflictBranch, listBackups } from '../src/backup.mjs'
import { fakeGitHub, writeOld, codexSession } from './helpers/fake-github.mjs'

const zst = bytes => zlib.zstdCompressSync(bytes)
const unzst = bytes => zlib.zstdDecompressSync(bytes)
const ID = randomUUID()

test('backs up .jsonl.zst byte for byte and replaces a compressed local copy with a compressed extension', async () => {
  const hub = await fakeGitHub('zst-backup-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const base = codexSession(ID)
  const compressed = zst(base)
  await writeOld(join(a.codexHome, 'archived_sessions', `rollout-${ID}.jsonl.zst`), compressed)
  await writeOld(join(a.codexHome, 'sessions', '2026', 'other.jsonl.zst'), zst(codexSession('other')))
  await a.run(syncBackup)
  assert.deepEqual(hub.show(`machines/a/codex/archived_sessions/rollout-${ID}.jsonl.zst`), compressed)
  assert.ok(hub.tree().includes('machines/a/codex/sessions/2026/other.jsonl.zst'))
  const imported = await b.run(syncBackup)
  assert.equal(imported.imported, 2)
  const bFile = join(b.codexHome, 'archived_sessions', `rollout-${ID}.jsonl.zst`)
  assert.deepEqual(await readFile(bFile), compressed)
  // A extends the session; B's idle compressed copy is replaced, still compressed.
  const extended = Buffer.concat([base, Buffer.from('{"turn":1}\n')])
  await writeOld(join(a.codexHome, 'archived_sessions', `rollout-${ID}.jsonl.zst`), zst(extended))
  await a.run(syncBackup)
  await writeOld(bFile, compressed)
  const updated = await b.run(syncBackup)
  assert.equal(updated.updated, 1)
  assert.deepEqual(unzst(await readFile(bFile)), extended)
  const replaced = await readdir(join(b.home, '.local', 'share', 'orca-session-backup', 'replaced'))
  assert.ok(replaced.some(name => name.endsWith('.jsonl.zst')))
})

test('the same session as .jsonl in the backup and .jsonl.zst locally is one session', async () => {
  const hub = await fakeGitHub('zst-same-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const base = codexSession(ID)
  await writeOld(join(a.codexHome, 'sessions', `rollout-${ID}.jsonl`), base)
  await a.run(syncBackup)
  await writeOld(join(b.codexHome, 'archived_sessions', `rollout-${ID}.jsonl.zst`), zst(base))
  const result = await b.run(syncBackup)
  assert.deepEqual([result.imported, result.updated, result.conflicts, result.deletedLocally.length], [0, 0, 0, 0])
  assert.deepEqual(await readdir(join(b.codexHome, 'sessions')), [])
  // Compressing on A after the backup is not a deletion either.
  await writeOld(join(a.codexHome, 'archived_sessions', `rollout-${ID}.jsonl.zst`), zst(base))
  const { unlink } = await import('node:fs/promises')
  await unlink(join(a.codexHome, 'sessions', `rollout-${ID}.jsonl`))
  const again = await a.run(syncBackup)
  assert.deepEqual([again.imported, again.deletedLocally.length], [0, 0])
  // Restoring B's backup on a fresh machine is not offered when the session exists there in any format.
  const preview = await a.run(config => previewRestore(config, 'b'))
  assert.deepEqual(preview.map(item => item.state), ['identical'])
})

test('restore and isolated snapshots keep .zst; divergent .zst branches keep their extension', async () => {
  const hub = await fakeGitHub('zst-restore-')
  const a = await hub.machine('a'), b = await hub.machine('b'), c = await hub.machine('c')
  const base = codexSession(ID)
  const branchA = Buffer.concat([base, Buffer.from('{"turn":"a"}\n')]), branchB = Buffer.concat([base, Buffer.from('{"turn":"b"}\n')])
  await writeOld(join(a.codexHome, 'sessions', `rollout-${ID}.jsonl.zst`), zst(branchA))
  await a.run(syncBackup)
  await writeOld(join(b.codexHome, 'sessions', `rollout-${ID}.jsonl.zst`), zst(branchB))
  await b.run(syncBackup)
  const restored = await c.run(config => restoreSessions(config, 'a', [`machines/a/codex/sessions/rollout-${ID}.jsonl.zst`]))
  assert.equal(restored.restored, 1)
  assert.deepEqual(unzst(await readFile(join(c.codexHome, 'sessions', `rollout-${ID}.jsonl.zst`))), branchA)
  const list = await c.run(config => listBackups(config.repository))
  assert.equal(list.conflicts.length, 1)
  const snapshot = await c.run(config => prepareConflictBranch(config.repository, `machines/b/codex/sessions/rollout-${ID}.jsonl.zst`))
  assert.deepEqual(unzst(await readFile(join(snapshot.branchHome, 'sessions', `rollout-${ID}.jsonl.zst`))), branchB)
  // Machine a continues a divergent branch: the previous backup is preserved with its extension.
  const other = Buffer.concat([base, Buffer.from('{"turn":"a2"}\n')])
  await writeOld(join(a.codexHome, 'sessions', `rollout-${ID}.jsonl.zst`), zst(other))
  await a.run(syncBackup)
  const preserved = hub.tree('machines/a/').find(path => /\.conflict-[a-f0-9]{64}\.jsonl\.zst$/.test(path))
  assert.ok(preserved, 'conflict copy keeps .jsonl.zst')
  assert.deepEqual(unzst(hub.show(preserved)), branchA)
})

test('a corrupt local .zst defers its agent and names the file; it is backed up as is', async () => {
  const hub = await fakeGitHub('zst-corrupt-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  await writeOld(join(a.codexHome, 'sessions', 'remote.jsonl'), codexSession('remote'))
  await a.run(syncBackup)
  const corrupt = join(b.codexHome, 'sessions', 'broken.jsonl.zst')
  await writeOld(corrupt, Buffer.from('not zstd at all'))
  const result = await b.run(syncBackup)
  assert.equal(result.imported, 0)
  assert.ok(result.deferred > 0)
  assert.ok(result.deferredReasons.some(reason => reason.reason === 'unidentifiable' && reason.path === corrupt))
  assert.deepEqual(hub.show('machines/b/codex/sessions/broken.jsonl.zst'), Buffer.from('not zstd at all'))
  await writeFile(corrupt, zst(codexSession('fixed')))
  assert.equal((await b.run(syncBackup)).imported, 1)
})
