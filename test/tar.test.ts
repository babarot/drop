import { describe, expect, it } from 'vitest'
import { ArchiveError, readArchive, writeArchive } from '../src/lib/tar'

// The archive format of the MCP server's one-time URLs (src/lib/tar.ts)

const limits = { files: 10, totalBytes: 1024 * 1024 }
const enc = new TextEncoder()

async function roundTrip(files: Record<string, string>) {
  const map = new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)]))
  const packed = new Uint8Array(
    await new Response(
      writeArchive([...map.keys()], async (p) => map.get(p) as Uint8Array),
    ).arrayBuffer(),
  )
  const read = await readArchive(packed, limits)
  return Object.fromEntries(read.map((f) => [f.path, new TextDecoder().decode(f.bytes)]))
}

describe('tar', () => {
  it('keeps short, long and non-ASCII paths', async () => {
    const files = {
      'index.html': '<title>x</title>',
      [`${'d'.repeat(90)}/${'f'.repeat(90)}.txt`]: 'long',
      'img/日本語の図.html': 'japanese',
      [`${'長'.repeat(40)}/${'い'.repeat(40)}.txt`]: 'long and japanese',
    }
    expect(await roundTrip(files)).toEqual(files)
  })

  it('stops at the file count and the unpacked size', async () => {
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}.txt`, 'x']))
    await expect(roundTrip(many)).rejects.toThrow(ArchiveError)
    await expect(roundTrip({ 'big.txt': 'x'.repeat(limits.totalBytes + 1) })).rejects.toThrow(
      /more than/,
    )
  })

  it('refuses what is not a tar', async () => {
    await expect(readArchive(new Uint8Array([0x1f, 0x8b, 1, 2, 3]), limits)).rejects.toThrow(
      ArchiveError,
    )
  })
})
