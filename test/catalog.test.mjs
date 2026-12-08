import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { extractEntry, updateOwnCatalog, readCatalog, filterCatalogText } from '../src/catalog.mjs'

const jsonl = (...records) => Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n')

test('extracts Claude titles, prompts, project, times and subagents', () => {
  const base = [
    { type: 'user', sessionId: 's', cwd: '/work/app', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    { type: 'user', sessionId: 's', timestamp: '2026-12-01T10:01:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Fix the   login\nbug please' }] } },
    { type: 'assistant', sessionId: 's', timestamp: '2026-12-01T10:05:00Z', message: { role: 'assistant', content: [] } }
  ]
  const plain = extractEntry('claude', jsonl(...base))
  assert.equal(plain.title, 'Fix the login bug please')
  assert.equal(plain.project, '/work/app')
  assert.deepEqual([plain.firstAt, plain.lastAt, plain.messageCount, plain.isSubagent], ['2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z', 3, false])
  assert.equal(extractEntry('claude', jsonl(...base, { type: 'ai-title', aiTitle: 'Login bug', sessionId: 's' })).title, 'Login bug')
  assert.equal(extractEntry('claude', jsonl(...base, { type: 'custom-title', customTitle: 'Mine', sessionId: 's' }, { type: 'ai-title', aiTitle: 'Login bug', sessionId: 's' })).title, 'Mine')
  const long = extractEntry('claude', jsonl({ type: 'user', sessionId: 's', message: { role: 'user', content: 'x'.repeat(200) } }))
  assert.equal(long.title.length, 80)
  const agent = extractEntry('claude', jsonl({ type: 'user', sessionId: 's', agentId: 'a1', message: { role: 'user', content: 'sub task' } }))
  assert.deepEqual([agent.isSubagent, agent.parentId, agent.sessionId], [true, 's', 's/agent-a1'])
})

test('extracts Codex prompts and project, and refuses unidentifiable transcripts', () => {
  const entry = extractEntry('codex', jsonl(
    { timestamp: '2026-12-02T01:00:00Z', type: 'session_meta', payload: { id: 'c1', cwd: '/work/api' } },
    { timestamp: '2026-12-02T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] } },
    { timestamp: '2026-12-02T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a health endpoint' }] } }
  ))
  assert.deepEqual([entry.sessionId, entry.title, entry.project, entry.lastAt], ['c1', 'Add a health endpoint', '/work/api', '2026-12-02T01:00:02.000Z'])
  assert.equal(extractEntry('codex', jsonl({ timestamp: '2026-12-02T01:00:00Z', type: 'session_meta', payload: { id: 'c1' } }, { type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: 'Health' } })).title, 'Health')
  assert.equal(extractEntry('codex', Buffer.from('{"type":"response_item"}\n')), null)
  assert.equal(extractEntry('claude', Buffer.from('{"sessionId":"a"')), null)
})

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'catalog-'))
  execFileSync('git', ['init', '-q', root])
  const git = async (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const put = async (path, bytes) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), bytes); await git('add', '--', path) }
  return { root, git, put }
}

test('re-reads only backups whose blob changed and drops untracked paths', async () => {
  const { root, git, put } = await repo()
  const a = 'machines/m/claude/projects/p/a.jsonl', b = 'machines/m/claude/projects/p/b.jsonl'
  await put(a, jsonl({ type: 'user', sessionId: 'a', message: { role: 'user', content: 'first' } }))
  await put(b, Buffer.from('{broken\n'))
  const reads = []
  const read = path => { reads.push(path); return readFile(path) }
  assert.equal(await updateOwnCatalog(root, git, 'm', { read }), 2)
  assert.equal(await updateOwnCatalog(root, git, 'm', { read }), 0)
  await put(a, jsonl({ type: 'user', sessionId: 'a', message: { role: 'user', content: 'first' } }, { type: 'assistant', sessionId: 'a' }))
  assert.equal(await updateOwnCatalog(root, git, 'm', { read }), 1)
  await git('rm', '-qf', '--', b)
  await updateOwnCatalog(root, git, 'm', { read })
  const catalog = JSON.parse(await readFile(join(root, 'catalog', 'm.json'), 'utf8'))
  assert.deepEqual(Object.keys(catalog.entries), [a])
  assert.equal(catalog.entries[a].messageCount, 2)
  assert.ok((await git('diff', '--cached', '--name-only')).includes('catalog/m.json'))
})

test('reads every machine, falls back to transcripts without a catalog, and lists unidentifiable files', async () => {
  const { root, git, put } = await repo()
  await put('machines/a/claude/projects/p/s.jsonl', jsonl({ type: 'user', sessionId: 's', timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: 'on a' } }))
  await put('machines/a/claude/projects/p/bad.jsonl', Buffer.from('{\n'))
  await updateOwnCatalog(root, git, 'a')
  await put('machines/b/codex/sessions/x.jsonl', jsonl({ type: 'session_meta', timestamp: '2026-12-03T00:00:00Z', payload: { id: 'x', cwd: '/w' } }))
  const { rows, unidentifiable, machines } = await readCatalog(root, git)
  assert.deepEqual(machines, ['a', 'b'])
  assert.deepEqual(rows.map(row => [row.machine, row.sessionId, row.indexed]).sort(), [['a', 's', true], ['b', 'x', false]])
  assert.deepEqual(unidentifiable.map(item => item.path), ['machines/a/claude/projects/p/bad.jsonl'])
  await assert.rejects(readFile(join(root, 'catalog', 'b.json')), { code: 'ENOENT' })
  await git('rm', '-qf', '--', 'machines/a/claude/projects/p/s.jsonl')
  await rm(join(root, 'machines', 'a', 'claude', 'projects', 'p', 's.jsonl'), { force: true })
  assert.deepEqual((await readCatalog(root, git)).rows.map(row => row.sessionId), ['x'])
})

test('settling a catalog conflict keeps only tracked paths', () => {
  const text = JSON.stringify({ version: 1, machine: 'a', entries: { 'machines/a/codex/sessions/x.jsonl': { blob: '1' }, 'machines/a/codex/sessions/y.jsonl': { blob: '2' } } })
  assert.deepEqual(Object.keys(JSON.parse(filterCatalogText(text, new Set(['machines/a/codex/sessions/y.jsonl']))).entries), ['machines/a/codex/sessions/y.jsonl'])
})
