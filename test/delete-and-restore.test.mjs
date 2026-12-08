import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, readdir, writeFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { syncBackup, syncSession, restoreSessions, previewRestore, deleteSessions, listBackups } from '../src/backup.mjs'
import { fakeGitHub, writeOld, codexSession, claudeSession } from './helpers/fake-github.mjs'

const hashOf = async (machine, sessionId) => (await machine.run(config => previewRestore(config, config.machine))).find(item => item.sessionId === sessionId).hash

test('management operations refuse a public repository', async () => {
  const hub = await fakeGitHub('public-')
  const a = await hub.machine('a')
  await assert.rejects(a.run(config => listBackups(config.repository), { VISIBILITY: 'PUBLIC' }), /must be private/)
  await assert.rejects(a.run(syncBackup, { VISIBILITY: 'PUBLIC' }), /must be private/)
})

test('restores several sessions at once, never twice and never over a file', async () => {
  const hub = await fakeGitHub('restore-many-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const [one, two, three, four] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  for (const [name, id] of [['one', one], ['two', two], ['three', three], ['four', four]]) await writeOld(join(a.codexHome, 'sessions', `${name}.jsonl`), codexSession(id))
  await a.run(syncBackup)
  // On B: `three` already exists compressed in the archive, `four` has a different file at its path.
  await writeOld(join(b.codexHome, 'archived_sessions', 'three.jsonl.zst'), zlib.zstdCompressSync(codexSession(three)))
  await writeOld(join(b.codexHome, 'sessions', 'four.jsonl'), Buffer.from('local notes\n'))
  const preview = await b.run(config => previewRestore(config, 'a'))
  const state = name => preview.find(item => item.path.endsWith(`/${name}.jsonl`)).state
  assert.deepEqual(['one', 'two', 'three', 'four'].map(state), ['new', 'new', 'identical', 'conflict'])
  const selected = ['one', 'two', 'three', 'four'].map(name => `machines/a/codex/sessions/${name}.jsonl`)
  const result = await b.run(config => restoreSessions(config, 'a', selected))
  assert.deepEqual(result, { restored: 2, skipped: 2 })
  assert.deepEqual((await readdir(join(b.codexHome, 'sessions'))).sort(), ['four.jsonl', 'one.jsonl', 'two.jsonl'])
  assert.equal(await readFile(join(b.codexHome, 'sessions', 'four.jsonl'), 'utf8'), 'local notes\n')
  assert.deepEqual(await b.run(config => restoreSessions(config, 'a', 'all-new')), { restored: 0, skipped: 0 })
})

test('syncing one session keeps the idle and open-file conditions', { skip: process.platform !== 'linux' }, async () => {
  const hub = await fakeGitHub('sync-one-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const id = randomUUID(), other = randomUUID()
  const fileA = join(a.codexHome, 'sessions', 'one.jsonl'), fileB = join(b.codexHome, 'sessions', 'one.jsonl')
  await writeOld(fileA, codexSession(id))
  await a.run(syncBackup)
  await writeOld(fileB, codexSession(id))
  await b.run(syncBackup)
  await writeOld(join(a.codexHome, 'sessions', 'other.jsonl'), codexSession(other))
  const extended = Buffer.concat([codexSession(id), Buffer.from('{"turn":1}\n')])
  await writeOld(fileA, extended)
  await a.run(syncBackup)
  const hash = await hashOf(a, id)
  await writeFile(fileB, codexSession(id))
  const fresh = await b.run(config => syncSession(config, hash))
  assert.deepEqual([fresh.updated, fresh.deferredReasons[0]?.reason], [0, 'not-idle'])
  await writeOld(fileB, codexSession(id))
  const holder = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(fileB)}, 'r'); process.stdout.write('ready'); setInterval(() => {}, 1000)`])
  try {
    await once(holder.stdout, 'data')
    const open = await b.run(config => syncSession(config, hash))
    assert.deepEqual([open.updated, open.deferredReasons[0]?.reason], [0, 'open'])
  } finally { holder.kill() }
  const done = await b.run(config => syncSession(config, hash))
  assert.equal(done.updated, 1)
  assert.deepEqual(await readFile(fileB), extended)
  // Only that session was touched.
  await assert.rejects(lstat(join(b.codexHome, 'sessions', 'other.jsonl')), { code: 'ENOENT' })
})

test('bulk delete removes backups in one commit, keeps local files, and the sessions do not come back', async () => {
  const hub = await fakeGitHub('bulk-delete-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const [one, two, keep] = [randomUUID(), randomUUID(), randomUUID()]
  await writeOld(join(a.claudeHome, 'projects', 'p', `${one}.jsonl`), claudeSession(one))
  await writeOld(join(a.claudeHome, 'projects', 'p', one, 'subagents', 'agent-x.jsonl'), claudeSession(one, { agentId: 'x', type: 'assistant' }).toString().replace(/"sessionId"/g, '"agentId":"x","sessionId"'))
  await writeOld(join(a.codexHome, 'sessions', 'two.jsonl'), codexSession(two))
  await writeOld(join(a.codexHome, 'sessions', 'keep.jsonl'), codexSession(keep))
  await a.run(syncBackup)
  await b.run(syncBackup)
  await b.run(syncBackup)
  const hashes = [await hashOf(a, one), await hashOf(a, two)]
  const before = hub.commits()
  await assert.rejects(a.run(config => deleteSessions(config, hashes, { expected: { hashes: [hashes[0]] } })), /changed since the preview/)
  const result = await a.run(config => deleteSessions(config, hashes))
  assert.equal(hub.commits(), before + 1)
  assert.deepEqual([result.sessions, result.removed], [2, 6])
  assert.deepEqual(hub.tree('machines/').map(path => path.split('/').slice(1).join('/')).sort(), ['a/codex/sessions/keep.jsonl', 'b/codex/sessions/keep.jsonl'])
  assert.match(await readFile(join(a.claudeHome, 'projects', 'p', `${one}.jsonl`), 'utf8'), new RegExp(one))
  await a.run(syncBackup)
  await b.run(syncBackup)
  assert.equal(hub.tree('machines/').length, 2)
})

test('deleting local transcripts too: only after the push, skipping files in use, into the 7-day store', { skip: process.platform !== 'linux' }, async () => {
  const hub = await fakeGitHub('local-delete-')
  const a = await hub.machine('a')
  const [kept, one, busy] = [randomUUID(), randomUUID(), randomUUID()]
  const fileKept = join(a.codexHome, 'sessions', 'kept.jsonl'), fileOne = join(a.codexHome, 'sessions', 'one.jsonl')
  const archived = join(a.codexHome, 'archived_sessions', 'one-old.jsonl.zst'), fileBusy = join(a.codexHome, 'sessions', 'busy.jsonl')
  await writeOld(fileKept, codexSession(kept))
  await writeOld(fileOne, codexSession(one))
  await writeOld(fileBusy, codexSession(busy))
  await a.run(syncBackup)
  await writeOld(archived, zlib.zstdCompressSync(codexSession(one)))
  // A rejected push leaves every local file in place, also after the next sync pushes the deletion.
  const keptHash = await hashOf(a, kept)
  await assert.rejects(a.run(config => deleteSessions(config, [keptHash], { localToo: true }), { FAIL_PUSH: '1' }))
  assert.ok((await lstat(fileKept)).isFile())
  await a.run(syncBackup)
  assert.ok((await lstat(fileKept)).isFile())
  assert.ok(!hub.tree().includes('machines/a/codex/sessions/kept.jsonl'))
  // With the push accepted: idle, closed files move to deleted/; a file in use is skipped.
  const hashes = [await hashOf(a, one), await hashOf(a, busy)]
  const holder = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(fileBusy)}, 'r'); process.stdout.write('ready'); setInterval(() => {}, 1000)`])
  let result
  try {
    await once(holder.stdout, 'data')
    result = await a.run(config => deleteSessions(config, hashes, { localToo: true }))
  } finally { holder.kill() }
  assert.deepEqual(result.local.moved.sort(), [archived, fileOne].sort())
  assert.deepEqual(result.local.skipped.map(item => item.path), [fileBusy])
  await assert.rejects(lstat(fileOne), { code: 'ENOENT' })
  assert.ok((await lstat(fileBusy)).isFile())
  const store = join(a.home, '.local', 'share', 'orca-session-backup', 'deleted')
  const [folder] = await readdir(store)
  const manifest = JSON.parse(await readFile(join(store, folder, 'manifest.json'), 'utf8'))
  assert.deepEqual([manifest.sessionId, manifest.files.length], [one, 2])
})

test('deleting or choosing a branch never pushes an older local commit of a session deleted elsewhere', async () => {
  const hub = await fakeGitHub('guarded-push-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const [gone, other] = [randomUUID(), randomUUID()]
  await writeOld(join(b.codexHome, 'sessions', 'other.jsonl'), codexSession(other))
  await b.run(syncBackup)
  await writeOld(join(a.codexHome, 'sessions', 'gone.jsonl'), codexSession(gone))
  await a.run(syncBackup)
  // B backs up its own copy of the session, but the push fails, so the commit stays local.
  await writeOld(join(b.codexHome, 'sessions', 'gone-copy.jsonl'), codexSession(gone))
  await b.run(syncBackup, { FAIL_PUSH: '1' }).catch(() => {})
  await a.run(async config => deleteSessions(config, [await hashOf(a, gone)]))
  await assert.rejects(b.run(syncBackup), /deleted backups/)
  const before = hub.commits()
  await assert.rejects(b.run(async config => deleteSessions(config, [await hashOf(b, other)])), /deleted backups/)
  assert.deepEqual(hub.commits(), before)
  assert.ok(!hub.tree().includes('machines/b/codex/sessions/gone-copy.jsonl'))
  assert.ok(hub.tree().includes('machines/b/codex/sessions/other.jsonl'))
  // The refused deletion left B's checkout as it was, so the same request can run once B is repaired.
  await assert.rejects(b.run(syncBackup), /deleted backups/)
})

test('a backup changed here while another machine deleted it keeps the deletion and sync continues', async () => {
  const hub = await fakeGitHub('modify-delete-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const [gone, later] = [randomUUID(), randomUUID()]
  const file = join(b.codexHome, 'sessions', 'gone.jsonl')
  await writeOld(file, codexSession(gone))
  await b.run(syncBackup)
  const hash = await hashOf(b, gone)
  // B backs up an extension of the session, but its push fails, so the commit stays local.
  await writeOld(file, codexSession(gone, { type: 'event_msg', payload: { type: 'agent_message', message: 'more' } }))
  await b.run(syncBackup, { FAIL_PUSH: '1' }).catch(() => {})
  await a.run(config => deleteSessions(config, [hash]))
  await writeOld(join(b.codexHome, 'sessions', 'later.jsonl'), codexSession(later))
  await b.run(syncBackup)
  assert.ok(!hub.tree().includes('machines/b/codex/sessions/gone.jsonl'))
  assert.ok(hub.tree().includes('machines/b/codex/sessions/later.jsonl'))
  assert.match(await readFile(file, 'utf8'), /more/)
  await b.run(syncBackup)
})
