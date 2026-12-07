import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, readdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { sessionBusy, replaceLocalSession } from '../src/local-writer.mjs'

const old = new Date(Date.now() - 3600000)
const id = randomUUID()

test('treats recently modified or open transcripts as busy', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-writer-'))
  const path = join(dir, 'session.jsonl')
  await writeFile(path, '{}\n')
  assert.equal(await sessionBusy(path, id, 60000), 'recently modified')
  await utimes(path, old, old)
  assert.equal(await sessionBusy(path, id, 60000), null)
  const holder = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(path)}, 'a'); process.stdout.write('ready'); setInterval(() => {}, 1000)`])
  try {
    await once(holder.stdout, 'data')
    assert.match(await sessionBusy(path, id, 60000), /has the transcript open/)
  } finally { holder.kill() }
  const named = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)', `resume-${id}`])
  try {
    await once(named.stdout, 'data')
    assert.match(await sessionBusy(path, id, 60000), /references the session/)
  } finally { named.kill() }
})

test('replaces only the expected bytes and keeps the previous transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-writer-'))
  const path = join(dir, 'session.jsonl'), recovery = join(dir, 'replaced')
  await writeFile(path, 'a\n')
  assert.equal(await replaceLocalSession(path, Buffer.from('other\n'), Buffer.from('b\n'), recovery), false)
  assert.equal(await readFile(path, 'utf8'), 'a\n')
  const saved = await replaceLocalSession(path, Buffer.from('a\n'), Buffer.from('a\nb\n'), recovery)
  assert.equal(await readFile(path, 'utf8'), 'a\nb\n')
  assert.equal(await readFile(saved, 'utf8'), 'a\n')
  assert.deepEqual((await readdir(dir)).sort(), ['replaced', 'session.jsonl'])
})
