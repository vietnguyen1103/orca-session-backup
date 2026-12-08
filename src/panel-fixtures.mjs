// Panel states used by `orca plugin check` scenarios and the panel tests.
const now = Date.now()
const ago = minutes => new Date(now - minutes * 60000).toISOString()
const uuid = n => `12345678-1234-4234-8234-${String(n).padStart(12, '0')}`
const row = (n, extra = {}) => ({ machine: 'laptop', source: 'claude', hash: String(n).repeat(64).slice(0, 64), sessionId: uuid(n), parentId: uuid(n), isSubagent: false, title: `Session ${n}`, project: '/work/app', firstAt: ago(n * 1000), lastAt: ago(n * 100), size: 1000 * n, messageCount: 4, path: `machines/laptop/claude/projects/p/${n}.jsonl`, paths: [`machines/laptop/claude/projects/p/${n}.jsonl`], indexed: true, state: 'identical', projectExists: true, ...extra })

export const okStatus = { state: 'ok', lastSuccess: ago(3), lastAttempt: ago(3), message: 'Synced: backed up 2, imported 1, updated 0.', counts: { backedUp: 2, imported: 1, updated: 0, conflicts: 0, deferred: 0, excluded: 0, deletedLocally: 0 }, deferredReasons: [], missingSources: [], deletedLocally: [], preflight: [] }
export const notSetUpChecks = [
  { id: 'git', ok: true, message: 'Git is installed.', fix: null, blocking: true },
  { id: 'gh', ok: true, message: 'GitHub CLI is installed.', fix: null, blocking: true },
  { id: 'gh-auth', ok: true, message: 'GitHub CLI is logged in.', fix: null, blocking: true },
  { id: 'repository', ok: false, message: 'Repository me/sessions was not found, or this GitHub account cannot see it.', fix: 'gh repo create me/sessions --private', blocking: true },
  { id: 'private', ok: false, skipped: true, message: 'Visibility not checked until the repository exists.', fix: null, blocking: true },
  { id: 'machine', ok: true, message: 'Machine name "laptop" is valid.', fix: null, blocking: true },
  { id: 'codex-home', ok: false, message: 'Codex transcript folder /home/me/.codex/sessions does not exist; Codex sessions are skipped.', fix: 'Set "Codex home" in Settings if Codex lives elsewhere.', blocking: false }
]
export const sessionsList = {
  rows: [row(1), row(2, { machine: 'desk', state: 'only-remote' }), row(3, { machine: 'desk', source: 'codex', state: 'remote-newer', project: '/work/api' }), row(900, { title: 'Old experiment', lastAt: new Date(now - 200 * 86400000).toISOString() })],
  unidentifiable: [], machines: ['desk', 'laptop'], thisMachine: 'laptop', stale: false, error: null, deletedLocally: [], localLastAt: {}
}
export const conflict = { identity: { source: 'codex', id: uuid(7) }, hash: '7'.repeat(64), paths: ['machines/desk/codex/sessions/r.jsonl', 'machines/laptop/codex/sessions/r.jsonl'], chosen: null }
export const oldPreview = { sessions: [{ machine: 'laptop', source: 'claude', title: 'Old experiment', lastAt: new Date(now - 200 * 86400000).toISOString(), hash: '9'.repeat(64), size: 900000 }], hashes: ['9'.repeat(64)], count: 1, totalSize: 900000, localPaths: [] }
