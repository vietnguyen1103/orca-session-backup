import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// A bare repository standing in for GitHub, a fake `gh` that reports it as private (or as set by
// VISIBILITY) and clones it, and a `git` wrapper that can refuse pushes (FAIL_PUSH=1).
export async function fakeGitHub(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const remote = join(dir, 'remote.git'), bin = join(dir, 'bin'), config = join(dir, 'gitconfig')
  await mkdir(bin)
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', remote])
  await writeFile(config, `[url "file://${remote}"]\n insteadOf = https://github.com/test/history.git\n`)
  await writeFile(join(bin, 'gh'), '#!/bin/sh\nif [ "$2" = view ]; then echo "${VISIBILITY:-PRIVATE}"; exit 0; fi\nif [ "$2" = clone ]; then exec git clone -q https://github.com/test/history.git "$4"; fi\nexit 1\n')
  await chmod(join(bin, 'gh'), 0o755)
  await writeFile(join(bin, 'git'), '#!/bin/sh\nif [ "$3" = remote ] && [ "$4" = get-url ]; then echo https://github.com/test/history.git; exit 0; fi\nif [ "$3" = push ] && [ "$FAIL_PUSH" = 1 ]; then echo network-down >&2; exit 1; fi\nexec /usr/bin/git "$@"\n')
  await chmod(join(bin, 'git'), 0o755)
  const machines = new Map()
  // An isolated home and agent folders for one machine; `run` executes engine calls as that machine.
  const machine = async (name, extra = {}) => {
    const home = join(dir, `home-${name}`), codexHome = join(dir, `codex-${name}`), claudeHome = join(dir, `claude-${name}`)
    for (const path of [home, join(codexHome, 'sessions'), join(claudeHome, 'projects')]) await mkdir(path, { recursive: true })
    const config = { repository: 'test/history', machine: name, codexHome, claudeHome, idleMinutes: 1, ...extra }
    const run = async (fn, env = {}) => {
      const saved = { ...process.env }
      Object.assign(process.env, { HOME: home, PATH: `${bin}:${saved.PATH}`, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig') }, env)
      try { return await fn(config) } finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
    }
    const entry = { name, home, codexHome, claudeHome, config, run }
    machines.set(name, entry)
    return entry
  }
  const show = path => execFileSync('git', ['--git-dir', remote, 'show', `main:${path}`])
  const tree = (prefix = '') => execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main', ...(prefix ? [prefix] : [])], { encoding: 'utf8' }).split('\n').filter(Boolean)
  const commits = () => Number(execFileSync('git', ['--git-dir', remote, 'rev-list', '--count', 'main'], { encoding: 'utf8' }))
  return { dir, remote, machine, show, tree, commits }
}

export async function writeOld(path, bytes) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
  const old = new Date(Date.now() - 3600000)
  await utimes(path, old, old)
}

export const codexSession = (id, ...records) => Buffer.from([{ type: 'session_meta', timestamp: '2026-01-01T00:00:00Z', payload: { id, cwd: '/work' } }, ...records].map(record => JSON.stringify(record)).join('\n') + '\n')
export const claudeSession = (id, ...records) => Buffer.from([{ type: 'user', sessionId: id, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello' } }, ...records.map(record => ({ sessionId: id, ...record }))].map(record => JSON.stringify(record)).join('\n') + '\n')
