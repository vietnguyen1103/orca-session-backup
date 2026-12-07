import { syncBackup, restoreBackup } from './backup.mjs'
let timer, busy = false, api
async function sync() {
  if (busy) return
  busy = true
  try {
    const settings = await Promise.all(['repository', 'machine', 'interval', 'codexHome', 'claudeHome'].map(k => api.settings.get(k)))
    if (!settings[0] || !settings[1]) return
    await api.host.call('statusBar.update', { id: 'backup', text: 'Backing up…', tone: 'neutral' })
    const result = await syncBackup(Object.fromEntries(['repository', 'machine', 'interval', 'codexHome', 'claudeHome'].map((k, i) => [k, settings[i]])))
    await api.storage.set('lastResult', `Backed up ${result.count} transcript files at ${new Date().toISOString()}`)
    await api.host.call('statusBar.update', { id: 'backup', text: 'Backup synced', tone: 'success' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await api.storage.set('lastResult', `Backup failed: ${message}`)
    await api.host.call('statusBar.update', { id: 'backup', text: 'Backup failed', tone: 'danger', tooltip: message })
    console.error('Session Backup:', message)
  } finally { busy = false }
}
async function schedule() {
  clearInterval(timer)
  const interval = Number(await api.settings.get('interval')) || 30
  timer = setInterval(() => void sync(), Math.max(1, interval) * 60000)
  void sync()
}
async function restore() {
  if (busy) return
  busy = true
  try {
    const keys = ['repository', 'restoreMachine', 'codexHome', 'claudeHome']
    const values = await Promise.all(keys.map(k => api.settings.get(k)))
    const result = await restoreBackup(Object.fromEntries(keys.map((k, i) => [k, values[i]])))
    await api.storage.set('lastResult', `Restored ${result.count} files; existing files were skipped.`)
    await api.host.call('statusBar.update', { id: 'backup', text: `Restored ${result.count}`, tone: 'success' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await api.storage.set('lastResult', `Restore failed: ${message}`)
    await api.host.call('statusBar.update', { id: 'backup', text: 'Restore failed', tone: 'danger', tooltip: message })
    console.error('Session Backup:', message)
  } finally { busy = false }
}
export default function activate(orca) {
  api = orca
  orca.commands.register('sync', () => sync())
  orca.commands.register('restore', () => restore())
  orca.settings.onDidChange(() => void schedule())
  void schedule()
}
export function deactivate() { clearInterval(timer) }
