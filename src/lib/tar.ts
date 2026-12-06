// The archive format of the MCP server's one-time URLs: tar, gzipped or not. tar needs no checksum
// over the content, and gzip runs in the runtime's own CompressionStream and DecompressionStream,
// so reading and writing an archive costs little of a request's CPU time (Workers Free allows
// 10 ms). zip would need CRC-32 and inflate in JavaScript.
//
// Reading enforces limits while it decompresses, so a small archive that expands to a large one
// (a gzip bomb) is stopped as soon as it passes them.

export interface ArchiveLimits {
  // The most files, and the most bytes they may hold together once unpacked
  files: number
  totalBytes: number
}

export class ArchiveError extends Error {}

export interface ArchiveFile {
  path: string
  bytes: Uint8Array
}

const BLOCK = 512
const decoder = new TextDecoder()
const encoder = new TextEncoder()

const isGzip = (bytes: Uint8Array) => bytes[0] === 0x1f && bytes[1] === 0x8b

// Whether the bytes look like an archive this module reads (gzip, or a tar header)
export function looksLikeArchive(bytes: Uint8Array): boolean {
  if (isGzip(bytes)) return true
  return bytes.length >= BLOCK && decoder.decode(bytes.subarray(257, 262)) === 'ustar'
}

// Decompress gzip, stopping once more than max bytes have come out
async function inflate(bytes: Uint8Array, max: number): Promise<Uint8Array | null> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) throw new ArchiveError(`the archive unpacks to more than ${max} bytes`)
      chunks.push(value)
    }
  } catch (e) {
    if (e instanceof ArchiveError) throw e
    return null
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

// Where a padded gzip stream may end. bsdtar (macOS) pads what it writes to a pipe with zeros to its
// block size, and the runtime refuses data after the gzip stream. The stream ends with the
// uncompressed size (4 bytes, little-endian), and a tar's size is a multiple of 512, so the end is
// one of the few places just past the last non-zero byte where those 4 bytes make such a size
function paddedEnds(bytes: Uint8Array, max: number): number[] {
  let last = bytes.length
  while (last > 0 && bytes[last - 1] === 0) last--
  const ends: number[] = []
  for (let end = Math.max(last, 18); end <= Math.min(last + 8, bytes.length); end++) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + end - 4, 4).getUint32(0, true)
    if (size > 0 && size % BLOCK === 0 && size <= max) ends.push(end)
  }
  return ends
}

async function gunzip(bytes: Uint8Array, max: number): Promise<Uint8Array> {
  // More zeros at the end than a gzip trailer can hold means padding: skip the try as it is
  let zeros = 0
  while (zeros < bytes.length && bytes[bytes.length - 1 - zeros] === 0) zeros++
  if (zeros <= 8) {
    const out = await inflate(bytes, max)
    if (out) return out
  }
  for (const end of paddedEnds(bytes, max)) {
    const out = await inflate(bytes.subarray(0, end), max)
    if (out) return out
  }
  throw new ArchiveError('the archive is not valid gzip')
}

const field = (block: Uint8Array, start: number, length: number) => {
  const raw = block.subarray(start, start + length)
  const end = raw.indexOf(0)
  return decoder.decode(end === -1 ? raw : raw.subarray(0, end))
}

const octal = (block: Uint8Array, start: number, length: number) => {
  const text = field(block, start, length).trim()
  return text === '' ? 0 : Number.parseInt(text, 8)
}

// The records of a PAX extended header: "<length> <key>=<value>\n" each. The length counts bytes,
// so the records are split on the bytes and each key and value decoded on its own (a path with
// multi-byte characters would otherwise run into the next record)
function paxRecords(bytes: Uint8Array): Map<string, string> {
  const records = new Map<string, string>()
  let at = 0
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at)
    if (space === -1) break
    const length = Number(decoder.decode(bytes.subarray(at, space)))
    if (!Number.isInteger(length) || length <= 0 || at + length > bytes.length) break
    const record = bytes.subarray(space + 1, at + length - 1)
    const eq = record.indexOf(0x3d)
    if (eq > 0) {
      records.set(decoder.decode(record.subarray(0, eq)), decoder.decode(record.subarray(eq + 1)))
    }
    at += length
  }
  return records
}

// The regular files of a tar (gzipped or not). Directories are skipped; links and other special
// entries are refused, since a Site holds only files. Paths are returned as written, without a
// leading "./"; checking them is the caller's job (normalizePath in shared/files.ts)
export async function readArchive(
  bytes: Uint8Array,
  limits: ArchiveLimits,
): Promise<ArchiveFile[]> {
  // The tar of totalBytes of content is at most a little larger: a header per file, padding and
  // the end blocks
  const tarMax = limits.totalBytes + (limits.files + 2) * BLOCK * 3
  const tar = isGzip(bytes) ? await gunzip(bytes, tarMax) : bytes
  const files: ArchiveFile[] = []
  let total = 0
  let longName: string | null = null
  let at = 0
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK)
    if (header.every((b) => b === 0)) break
    const size = octal(header, 124, 12)
    if (!Number.isSafeInteger(size) || size < 0)
      throw new ArchiveError('the archive is not valid tar')
    const type = String.fromCharCode(header[156] ?? 0)
    const bodyStart = at + BLOCK
    const bodyEnd = bodyStart + size
    if (bodyEnd > tar.length) throw new ArchiveError('the archive is cut short')
    const body = tar.subarray(bodyStart, bodyEnd)
    at = bodyStart + Math.ceil(size / BLOCK) * BLOCK

    if (type === 'x') {
      longName = paxRecords(body).get('path') ?? longName
      continue
    }
    if (type === 'L') {
      longName = decoder.decode(body).replace(/\0+$/, '')
      continue
    }
    if (type === 'g') continue
    const prefix =
      decoder.decode(header.subarray(257, 262)) === 'ustar' ? field(header, 345, 155) : ''
    const name = longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100))
    longName = null
    if (type === '5') continue
    if (type !== '0' && type !== '\0' && type !== '7') {
      throw new ArchiveError(`${name}: only regular files can be sent`)
    }
    const path = name.replace(/^(\.\/)+/, '')
    if (path === '') continue
    if (files.length >= limits.files) {
      throw new ArchiveError(`the archive has more than ${limits.files} files`)
    }
    total += size
    if (total > limits.totalBytes) {
      throw new ArchiveError(`the files add up to more than ${limits.totalBytes} bytes`)
    }
    files.push({ path, bytes: body.slice() })
  }
  return files
}

function header(name: string, size: number, type: string): Uint8Array {
  const block = new Uint8Array(BLOCK)
  const put = (text: string, start: number, length: number) =>
    block.set(encoder.encode(text).subarray(0, length), start)
  put(name, 0, 100)
  put('0000644\0', 100, 8)
  put('0000000\0', 108, 8)
  put('0000000\0', 116, 8)
  put(`${size.toString(8).padStart(11, '0')}\0`, 124, 12)
  put('00000000000\0', 136, 12)
  put('        ', 148, 8)
  put(type, 156, 1)
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  let sum = 0
  for (const b of block) sum += b
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return block
}

const padding = (size: number) => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK)

// A PAX record whose length field counts itself
function paxRecord(key: string, value: string): Uint8Array {
  const rest = ` ${key}=${value}\n`
  const n = encoder.encode(rest).length
  let length = n + String(n).length
  if (n + String(length).length !== length) length = n + String(length).length
  return encoder.encode(`${length}${rest}`)
}

// A gzipped tar of the files, written as the files are read. read is called once per file, in order
export function writeArchive(
  paths: string[],
  read: (path: string) => Promise<Uint8Array>,
): ReadableStream<Uint8Array> {
  let index = 0
  const tar = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const path = paths[index++]
      if (path === undefined) {
        controller.enqueue(new Uint8Array(BLOCK * 2))
        controller.close()
        return
      }
      const bytes = await read(path)
      const name = encoder.encode(path)
      if (name.length > 100) {
        // Longer names go in a PAX extended header; the ustar name field keeps a cut-down copy
        const record = paxRecord('path', path)
        controller.enqueue(header('././@PaxHeader', record.length, 'x'))
        controller.enqueue(record)
        controller.enqueue(padding(record.length))
      }
      controller.enqueue(header(path, bytes.length, '0'))
      controller.enqueue(bytes)
      controller.enqueue(padding(bytes.length))
    },
  })
  // The cast bridges the DOM and Workers typings of CompressionStream, which differ on Uint8Array
  return tar.pipeThrough(
    new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>,
  )
}
