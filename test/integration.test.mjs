import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, chmod } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('backs up to an empty repository and restores without overwriting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-backup-test-'))
  const remote = join(dir, 'remote.git'), home = join(dir, 'home'), bin = join(dir, 'bin')
  await mkdir(home); await mkdir(bin)
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote])
  const config = join(dir, 'gitconfig')
  await writeFile(config, `[url "file://${remote}"]\n insteadOf = https://github.com/test/history.git\n`)
  await writeFile(join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = repo ] && [ "$2" = view ]; then echo PRIVATE; exit 0; fi\nif [ "$1" = repo ] && [ "$2" = clone ]; then exec git clone https://github.com/test/history.git "$4"; fi\nexit 1\n`)
  await chmod(join(bin, 'gh'), 0o755)
  await writeFile(join(bin, 'git'), '#!/bin/sh\nif [ "$3" = remote ] && [ "$4" = get-url ]; then echo https://github.com/test/history.git; exit 0; fi\nexec /usr/bin/git "$@"\n')
  await chmod(join(bin, 'git'), 0o755)
  const codex = join(dir, 'codex'), claude = join(dir, 'claude')
  await mkdir(join(codex, 'sessions'), { recursive: true }); await mkdir(join(claude, 'projects', 'project'), { recursive: true })
  await writeFile(join(codex, 'sessions', 'one.jsonl'), 'codex transcript\n')
  await writeFile(join(claude, 'projects', 'project', 'one.jsonl'), 'claude transcript\n')
  const script = `import {syncBackup,restoreBackup,listBackups,deleteBackup} from ${JSON.stringify(resolve('src/backup.mjs'))};\nconst c=${JSON.stringify({repository:'test/history', machine:'laptop', restoreMachine:'laptop', codexHome:codex, claudeHome:claude})};\nawait syncBackup(c);\nconst d={...c,codexHome:${JSON.stringify(join(dir,'restored-codex'))},claudeHome:${JSON.stringify(join(dir,'restored-claude'))}};\nawait restoreBackup(d);\nawait (await import('node:fs/promises')).writeFile(${JSON.stringify(join(dir,'restored-codex','sessions','one.jsonl'))}, 'local change');\nawait restoreBackup(d);\nconst list = await listBackups(c.repository); if (list.files.length !== 2) throw Error('expected two backups');\nconst target = list.files.find(p => p.includes('/codex/')); await deleteBackup(c.repository, target); await syncBackup(c); if ((await listBackups(c.repository)).files.includes(target)) throw Error('deleted backup returned');\nawait deleteBackup(c.repository, 'machines/laptop'); try { await syncBackup(c); throw Error('removed machine synced'); } catch(e) { if (!e.message.includes('machine backup was removed')) throw e; }`
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: config }, stdio: 'pipe' })
  assert.equal(await readFile(join(dir, 'restored-codex', 'sessions', 'one.jsonl'), 'utf8'), 'local change')
  assert.equal(await readFile(join(dir, 'restored-claude', 'projects', 'project', 'one.jsonl'), 'utf8'), 'claude transcript\n')
})
