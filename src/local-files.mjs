import { dirname, join, relative, sep } from 'node:path'
import { link, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

// Create the folders between `home` and `destination`, refusing `..` and symbolic links.
export async function prepareImportDirectory(home, destination) {
  const parent = dirname(destination)
  const parts = relative(home, parent).split(sep).filter(Boolean)
  if (parts.some(part => part === '..')) throw new Error('Invalid session destination.')
  await mkdir(home, { recursive: true, mode: 0o700 })
  let current = home
  for (const part of parts) {
    current = join(current, part)
    try { await mkdir(current, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Session destination contains an unsafe directory.')
  }
}

// Write a new file without ever replacing an existing one; false when the path is taken.
export async function writeNewFile(destination, bytes) {
  const temporary = join(dirname(destination), `.session-backup-${randomUUID()}.tmp`)
  let created = false
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    created = true
    await link(temporary, destination)
    return true
  } catch (error) {
    if (error.code !== 'EEXIST' || !created) throw error
    return false
  } finally { if (created) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

// Parsed JSON, `fallback` when the file does not exist, and `{ error }` when it cannot be parsed.
export async function readJson(path, fallback) {
  let text
  try { text = await readFile(path, 'utf8') } catch (error) { if (error.code === 'ENOENT') return { value: fallback }; throw error }
  try { return { value: JSON.parse(text) } } catch (error) { return { value: fallback, error: `${path} is not valid JSON: ${error.message}` } }
}
