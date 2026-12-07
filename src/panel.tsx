import { atom, read, set, plugin, Stack, Heading, Text, Button, Row, Select, Input, Callout } from 'orca'

const files = atom<string[]>([])
const machine = atom('')
const filter = atom('')
const selected = atom('')
const confirmation = atom('')
const message = atom('Choose Refresh to load backups.')
const busy = atom(false)
const page = atom(0)

async function refresh() {
  set(busy, true)
  try {
    const result = await plugin.request('backups.list') as { files: string[] }
    set(files, result.files); set(selected, ''); set(confirmation, ''); set(page, 0)
    set(message, `Loaded ${result.files.length} session files.`)
  } catch (error) { set(message, `Could not load backups: ${String(error)}`) }
  finally { set(busy, false) }
}
async function remove() {
  const target = read(confirmation)
  if (!target) return
  set(busy, true)
  try {
    const result = await plugin.request('backups.delete', { target }) as { removed: number }
    set(confirmation, ''); set(busy, false)
    await refresh()
    set(message, `Removed ${result.removed} backup file(s). Existing Git history remains.`)
  } catch (error) { set(message, `Could not remove backup: ${String(error)}`) }
  finally { set(busy, false) }
}
export default function Panel() {
  const all = read(files), current = read(machine), query = read(filter).toLowerCase()
  const machines = [...new Set(all.map(p => p.split('/')[1]))].sort()
  const found = all.filter(p => p.startsWith(`machines/${current}/`) && p.toLowerCase().includes(query))
  const currentPage = Math.min(read(page), Math.max(0, Math.ceil(found.length / 100) - 1))
  const options = found.slice(currentPage * 100, currentPage * 100 + 100).map(p => ({ value: p, label: p.slice(`machines/${current}/`.length) }))
  const target = read(confirmation)
  return <Stack gap="sm">
    <Heading>Session backups</Heading>
    <Text muted size="xs">Remove backups from GitHub. Local sessions and older Git commits remain.</Text>
    <Row gap="xs"><Button disabled={read(busy)} onPress={refresh}>Refresh</Button></Row>
    <Text size="xs">{read(message)}</Text>
    <Select label="Machine" value={current} options={machines.map(m => ({ value: m, label: m }))} onChange={v => { set(machine, v); set(selected, ''); set(confirmation, ''); set(page, 0) }} />
    <Input label="Filter session path" value={read(filter)} onChange={v => { set(filter, v); set(page, 0); set(selected, '') }} />
    <Select label={`Session (${found.length})`} value={read(selected)} options={options} onChange={v => { set(selected, v); set(confirmation, '') }} />
    <Row gap="xs"><Button disabled={currentPage === 0} onPress={() => set(page, currentPage - 1)}>Previous</Button><Text>Page {currentPage + 1} / {Math.max(1, Math.ceil(found.length / 100))}</Text><Button disabled={(currentPage + 1) * 100 >= found.length} onPress={() => set(page, currentPage + 1)}>Next</Button></Row>
    <Row gap="xs"><Button tone="danger" disabled={!read(selected) || read(busy)} onPress={() => set(confirmation, read(selected))}>Delete session</Button><Button tone="danger" disabled={!current || read(busy)} onPress={() => set(confirmation, `machines/${current}`)}>Delete machine backup</Button></Row>
    {target ? <Callout tone="warning" title="Confirm deletion"><Text>{target}</Text><Text>Local files are kept. Git history retains old content. A deleted machine name cannot sync again.</Text><Row gap="xs"><Button tone="danger" disabled={read(busy)} onPress={remove}>Confirm delete</Button><Button onPress={() => set(confirmation, '')}>Cancel</Button></Row></Callout> : null}
  </Stack>
}
