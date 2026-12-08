import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { syncBackup, deleteBackup } from '../src/backup.mjs'
import { readCatalog } from '../src/catalog.mjs'
import { openCheckout } from '../src/repo-checkout.mjs'
import { fakeGitHub, writeOld, claudeSession, codexSession } from './helpers/fake-github.mjs'

const catalogOf = (hub, machine) => JSON.parse(hub.show(`catalog/${machine}.json`).toString())

test('each machine commits its own catalog; another machine lists every session right after a pull', async () => {
  const hub = await fakeGitHub('catalog-shared-')
  const a = await hub.machine('a'), b = await hub.machine('b'), c = await hub.machine('c')
  const one = randomUUID(), two = randomUUID()
  await writeOld(join(a.claudeHome, 'projects', 'p', `${one}.jsonl`), claudeSession(one, { type: 'ai-title', aiTitle: 'Login bug' }))
  await writeOld(join(b.codexHome, 'sessions', 'two.jsonl'), codexSession(two))
  // Interleaved syncs: both machines push catalog files without a Git conflict.
  await a.run(syncBackup)
  await b.run(syncBackup)
  await writeOld(join(a.claudeHome, 'projects', 'p', `${one}.jsonl`), claudeSession(one, { type: 'ai-title', aiTitle: 'Login bug' }, { type: 'assistant', timestamp: '2026-01-02T00:00:00Z' }))
  await writeOld(join(b.codexHome, 'sessions', 'two.jsonl'), codexSession(two, { type: 'event_msg', timestamp: '2026-01-03T00:00:00Z', payload: { type: 'x' } }))
  await a.run(config => syncBackup(config), { FAIL_PUSH: '1' }).catch(() => {})
  await b.run(syncBackup)
  await a.run(syncBackup)
  assert.equal(Object.values(catalogOf(hub, 'a').entries)[0].lastAt, '2026-01-02T00:00:00.000Z')
  assert.equal(Object.keys(catalogOf(hub, 'b').entries).length, 2)
  const listed = await c.run(async config => { const { root, git } = await openCheckout(config.repository, { pull: true }); return readCatalog(root, git) })
  const titles = listed.rows.filter(row => row.machine === 'a').map(row => [row.title, row.indexed])
  assert.deepEqual(titles, [['Login bug', true]])
  assert.ok(listed.rows.some(row => row.machine === 'b' && row.sessionId === two))
  assert.ok(!hub.tree().includes('catalog/c.json'))
})

test('deleting a session of another machine removes its catalog entry; that machine keeps syncing', async () => {
  const hub = await fakeGitHub('catalog-delete-')
  const a = await hub.machine('a'), b = await hub.machine('b')
  const id = randomUUID(), other = randomUUID()
  await writeOld(join(a.codexHome, 'sessions', 'one.jsonl'), codexSession(id))
  await writeOld(join(a.codexHome, 'sessions', 'two.jsonl'), codexSession(other))
  await a.run(syncBackup)
  await b.run(syncBackup)
  await b.run(config => deleteBackup(config.repository, 'machines/a/codex/sessions/one.jsonl'))
  assert.deepEqual(Object.keys(catalogOf(hub, 'a').entries), ['machines/a/codex/sessions/two.jsonl'])
  await writeOld(join(a.codexHome, 'sessions', 'three.jsonl'), codexSession(randomUUID()))
  await a.run(syncBackup)
  assert.deepEqual(Object.keys(catalogOf(hub, 'a').entries).sort(), ['machines/a/codex/sessions/three.jsonl', 'machines/a/codex/sessions/two.jsonl'])
  await b.run(config => deleteBackup(config.repository, 'machines/a'))
  assert.ok(!hub.tree().includes('catalog/a.json'))
})

test('a sync interrupted after writing the catalog does not block the next sync', async () => {
  const hub = await fakeGitHub('catalog-interrupted-')
  const a = await hub.machine('a')
  await writeOld(join(a.codexHome, 'sessions', 'one.jsonl'), codexSession(randomUUID()))
  await a.run(syncBackup)
  const checkout = join(a.home, '.local', 'share', 'orca-session-backup', createHash('sha256').update('test/history').digest('hex').slice(0, 20))
  await writeFile(join(checkout, 'catalog', 'a.json'), '{"partial":')
  await writeFile(join(checkout, 'machines', 'a', 'codex', 'sessions', 'one.jsonl'), '{"partial":')
  await a.run(syncBackup)
  assert.equal(execFileSync('git', ['-C', checkout, 'status', '--porcelain'], { encoding: 'utf8' }), '')
  assert.equal(catalogOf(hub, 'a').version, 1)
})
