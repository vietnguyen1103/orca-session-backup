import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, lstat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveToDeleted, listRecentlyDeleted, restoreDeleted, cleanupDeleted, deletedRoot, RETENTION_MS } from '../src/deleted-store.mjs'

const hash = 'b'.repeat(64)
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'deleted-store-'))
  const base = join(dir, 'data'), config = { codexHome: join(dir, 'codex'), claudeHome: join(dir, 'claude') }
  const file = join(config.claudeHome, 'projects', 'p', 's.jsonl'), agent = join(config.claudeHome, 'projects', 'p', 's', 'subagents', 'agent-a.jsonl')
  await mkdir(join(config.claudeHome, 'projects', 'p', 's', 'subagents'), { recursive: true })
  await writeFile(file, 'main\n'); await writeFile(agent, 'agent\n')
  return { dir, base, config, file, agent }
}

test('moves files with a manifest, lists them, and restores them without overwriting', async () => {
  const { base, config, file, agent } = await setup()
  const result = await moveToDeleted({ hash, sessionId: 's', source: 'claude', files: [file, agent] }, { config, base, now: new Date('2026-12-01T00:00:00Z') })
  assert.equal(result.moved.length, 2)
  await assert.rejects(lstat(file), { code: 'ENOENT' })
  const manifest = JSON.parse(await readFile(join(deletedRoot(base), result.folder, 'manifest.json'), 'utf8'))
  assert.deepEqual([manifest.sessionId, manifest.deletedAt, manifest.files.map(entry => entry.original)], ['s', '2026-12-01T00:00:00.000Z', [file, agent]])
  const [listed] = await listRecentlyDeleted({ base, now: Date.parse('2026-12-02T00:00:00Z') })
  assert.deepEqual([listed.folder, listed.expired], [result.folder, false])
  await writeFile(agent, 'newer agent\n')
  const restored = await restoreDeleted(result.folder, { config, base })
  assert.deepEqual([restored.restored, restored.skipped, restored.refused, restored.kept], [1, [agent], [], [agent]])
  assert.equal(await readFile(file, 'utf8'), 'main\n')
  assert.equal(await readFile(agent, 'utf8'), 'newer agent\n')
  assert.deepEqual(await readdir(deletedRoot(base)), [result.folder], 'a stored copy that differs from the file now at its path is kept')
  await unlink(agent)
  const again = await restoreDeleted(result.folder, { config, base })
  assert.deepEqual([again.restored, again.skipped, again.kept], [1, [file], []])
  assert.equal(await readFile(agent, 'utf8'), 'agent\n')
  assert.deepEqual(await readdir(deletedRoot(base)), [])
})

test('restore refuses manifest paths outside the transcript folders', async () => {
  const { dir, base, config, file } = await setup()
  const result = await moveToDeleted({ hash, sessionId: 's', source: 'claude', files: [file] }, { config, base })
  const manifestPath = join(deletedRoot(base), result.folder, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.files[0].original = join(dir, 'elsewhere', 's.jsonl')
  await writeFile(manifestPath, JSON.stringify(manifest))
  const restored = await restoreDeleted(result.folder, { config, base })
  assert.deepEqual([restored.restored, restored.refused.length], [0, 1])
  await assert.rejects(lstat(join(dir, 'elsewhere', 's.jsonl')), { code: 'ENOENT' })
  assert.ok((await lstat(join(deletedRoot(base), result.folder))).isDirectory())
})

test('cleanup removes folders 7 days old by manifest time and leaves everything else', async () => {
  const { dir, base, config, file, agent } = await setup()
  const now = Date.parse('2026-12-08T00:00:00Z')
  const old = await moveToDeleted({ hash, sessionId: 's', source: 'claude', files: [file] }, { config, base, now: new Date(now - RETENTION_MS) })
  const recent = await moveToDeleted({ hash: 'c'.repeat(64), sessionId: 't', source: 'claude', files: [agent] }, { config, base, now: new Date(now - RETENTION_MS + 86400000) })
  const root = deletedRoot(base)
  await mkdir(join(root, '2026-01-01T00-00-00-000Z-aaaaaaaaaaaa'))
  await mkdir(join(root, '2026-01-02T00-00-00-000Z-aaaaaaaaaaaa'))
  await writeFile(join(root, '2026-01-02T00-00-00-000Z-aaaaaaaaaaaa', 'manifest.json'), '{broken')
  const outside = join(dir, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'manifest.json'), JSON.stringify({ sessionId: 'x', source: 'claude', hash, deletedAt: '2020-01-01T00:00:00Z', files: [] }))
  await symlink(outside, join(root, '2026-01-03T00-00-00-000Z-aaaaaaaaaaaa'))
  const logs = []
  const result = await cleanupDeleted({ base, now, log: message => logs.push(message) })
  assert.deepEqual(result.removed, [old.folder])
  const left = (await readdir(root)).sort()
  assert.deepEqual(left, ['2026-01-01T00-00-00-000Z-aaaaaaaaaaaa', '2026-01-02T00-00-00-000Z-aaaaaaaaaaaa', '2026-01-03T00-00-00-000Z-aaaaaaaaaaaa', recent.folder].sort())
  assert.ok((await lstat(join(outside, 'manifest.json'))).isFile())
})

test('a failing folder does not stop the others', async () => {
  const { base, config, file, agent } = await setup()
  const now = Date.now() + 2 * RETENTION_MS
  const first = await moveToDeleted({ hash, sessionId: 's', source: 'claude', files: [file] }, { config, base })
  const second = await moveToDeleted({ hash: 'c'.repeat(64), sessionId: 't', source: 'claude', files: [agent] }, { config, base, now: new Date(Date.now() + 1) })
  const { chmod } = await import('node:fs/promises')
  await chmod(join(deletedRoot(base), first.folder, 'files', 'projects', 'p'), 0o500)
  const logs = []
  try {
    const result = await cleanupDeleted({ base, now, log: message => logs.push(message) })
    if (process.getuid?.() !== 0) {
      assert.deepEqual(result.failed, [first.folder])
      assert.equal(logs.length, 1)
    }
    assert.ok(result.removed.includes(second.folder))
  } finally { await chmod(join(deletedRoot(base), first.folder, 'files', 'projects', 'p'), 0o700).catch(() => {}) }
})
