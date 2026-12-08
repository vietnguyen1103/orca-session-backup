import zlib from 'node:zlib'

// Codex compresses older transcripts as `.jsonl.zst`. Both formats hold the same JSONL content;
// identity, comparison and catalog extraction always work on the decoded content.
export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024
export const zstdAvailable = typeof zlib.zstdDecompressSync === 'function' && typeof zlib.zstdCompressSync === 'function'

export function isCompressedName(name) {
  return typeof name === 'string' && name.endsWith('.jsonl.zst')
}

// Without zstd support `.zst` files are not transcripts at all, as before this format was supported,
// so they are skipped rather than counted as unidentifiable (which would defer every Codex session).
export function isTranscriptName(name) {
  return typeof name === 'string' && (name.endsWith('.jsonl') || (zstdAvailable && isCompressedName(name)))
}

// Decoded content, or null when a compressed file does not decompress or exceeds the size cap.
// null is handled exactly like a broken JSONL file: the transcript is unidentifiable.
export function decodeTranscript(raw, name, { maxBytes = MAX_TRANSCRIPT_BYTES } = {}) {
  if (!Buffer.isBuffer(raw)) return null
  if (!isCompressedName(name)) return raw
  if (!zstdAvailable) return null
  try { return zlib.zstdDecompressSync(raw, { maxOutputLength: maxBytes }) } catch { return null }
}

// Content in the on-disk format a path implies.
export function encodeLike(content, name) {
  if (!isCompressedName(name)) return content
  if (!zstdAvailable) throw new Error('This Node.js runtime cannot write compressed transcripts.')
  return zlib.zstdCompressSync(content)
}
