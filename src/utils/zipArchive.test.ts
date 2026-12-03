import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { Zip, ZipPassThrough } from 'fflate'
import { readZipMember, writeStoredZip, zipCentralDirectory } from './zipArchive'

// The 4 GiB cases push every byte through the checksum twice (write, then
// verify), which the JS implementation would take most of a minute to do.
// Node's native CRC-32 is the same function (`crc32.test.ts` holds them equal).
vi.mock('@/utils/crc32.js', () => ({crc32: (bytes: Uint8Array, previous = 0) => zlib.crc32(bytes, previous)}))

const FOUR_GIB = 2 ** 32
const CHUNK = 64 * 1024 * 1024

/**
 * A Blob over a list of byte ranges held by reference, so an archive of several
 * gigabytes costs only its headers: the member data is one chunk, repeated.
 */
class SparseBlob {
  private readonly ends: number[]
  readonly size: number

  constructor(private readonly parts: readonly Uint8Array[], private readonly start = 0, size?: number) {
    let end = 0
    this.ends = parts.map(part => (end += part.length))
    this.size = size ?? end - start
  }

  slice(from = 0, to = this.size): SparseBlob {
    const begin = Math.min(Math.max(from, 0), this.size)
    const finish = Math.min(Math.max(to, begin), this.size)
    return new SparseBlob(this.parts, this.start + begin, finish - begin)
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    if (this.size > CHUNK) throw new Error(`test SparseBlob refuses to materialise ${this.size} bytes`)
    const out = new Uint8Array(this.size)
    let at = 0
    for (const piece of this.pieces()) {
      out.set(piece, at)
      at += piece.length
    }
    return out.buffer
  }

  stream(): ReadableStream<Uint8Array> {
    const pieces = this.pieces()
    return new ReadableStream({
      pull(controller) {
        const next = pieces.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
    })
  }

  private *pieces(): Generator<Uint8Array> {
    const end = this.start + this.size
    let partStart = 0
    for (let i = 0; i < this.parts.length && partStart < end; i++) {
      const partEnd = this.ends[i]
      if (partEnd > this.start) {
        yield this.parts[i].subarray(Math.max(this.start - partStart, 0), Math.min(end, partEnd) - partStart)
      }
      partStart = partEnd
    }
  }
}

/** `size` bytes of a fixed pseudo-random chunk, repeated — never held whole. */
const repeatedSource = (size: number) => {
  const chunk = Uint8Array.from({length: CHUNK}, (_, i) => (i * 2654435761) >>> 24)
  return {
    size,
    stream: () => {
      let left = size
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (left === 0) return controller.close()
          const piece = chunk.subarray(0, Math.min(left, CHUNK))
          left -= piece.length
          controller.enqueue(piece)
        },
      })
    },
  }
}

const streamCrc = async (stream: ReadableStream<Uint8Array>): Promise<{crc: number; size: number}> => {
  let crc = 0
  let size = 0
  for await (const chunk of stream) {
    crc = zlib.crc32(chunk, crc)
    size += chunk.length
  }
  return {crc, size}
}

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer())

const writeToSparseBlob = async (sources: Parameters<typeof writeStoredZip>[0]): Promise<SparseBlob> => {
  const parts: Uint8Array[] = []
  await writeStoredZip(sources, async chunk => void parts.push(chunk))
  return new SparseBlob(parts)
}

/**
 * Round-trip a large member followed by a small one, and check both come back
 * whole. Measured at ~2s each: 4 GiB through the native CRC twice, in 64 MiB
 * chunks.
 */
const roundTripPastFourGib = async (largeSize: number) => {
  const large = repeatedSource(largeSize)
  const sidecar = Uint8Array.from({length: 300}, (_, i) => i * 7)
  const archive = await writeToSparseBlob([
    {name: 'x.db', file: large},
    {name: 'x.db-wa0', file: new Blob([sidecar])},
  ])
  expect(archive.size).toBeGreaterThan(FOUR_GIB)

  const directory = await zipCentralDirectory(archive as unknown as Blob)
  expect(directory.map(entry => [entry.name, entry.size])).toEqual([['x.db', largeSize], ['x.db-wa0', 300]])

  expect(await readAll(await readZipMember(archive as unknown as Blob, directory[1]))).toEqual(sidecar)
  const expected = await streamCrc(large.stream())
  const restored = await streamCrc(await readZipMember(archive as unknown as Blob, directory[0]))
  expect(restored).toEqual(expected)
  expect(directory[0].crc).toBe(expected.crc)
  return directory
}

describe('writeStoredZip past 4 GiB', {timeout: 60_000}, () => {
  it('round-trips a member whose size is exactly the 32-bit sentinel', async () => {
    // 0xffffffff itself must be escaped: in a 32-bit size field it MEANS "see
    // the ZIP64 record". The sidecar starts right after a local header with the
    // 20-byte ZIP64 extra and a data descriptor with 8-byte sizes (24 bytes),
    // which is what lets a tool that reads local headers find it.
    const directory = await roundTripPastFourGib(0xffffffff)
    expect(directory[1].localHeaderOffset).toBe(30 + 'x.db'.length + 20 + 0xffffffff + 24)
  })

  it('round-trips a member whose header lands exactly on the 32-bit sentinel', async () => {
    // A member just under the limit needs no ZIP64 of its own; the one after it
    // starts at offset 0xffffffff, and only its offset is escaped. 50 bytes =
    // the 30-byte local header, the 4-byte name, the 16-byte data descriptor.
    const directory = await roundTripPastFourGib(0xffffffff - 50)
    expect(directory[1].localHeaderOffset).toBe(0xffffffff)
  })
})

describe('writeStoredZip', () => {
  it('refuses a source that yields a different length than it declared', async () => {
    // The ZIP64 decision is made from the declared size before the data; a file
    // that grew past it would be framed wrongly, so it is refused instead.
    const parts: Uint8Array[] = []
    const growing = {size: 2, stream: () => new Blob([new Uint8Array(3)]).stream()}
    await expect(writeStoredZip([{name: 'x.db', file: growing}], async chunk => void parts.push(chunk)))
      .rejects.toThrow(/changed while the backup was being written/)
  })
})

describe('zipCentralDirectory', () => {
  it('refuses an archive an earlier version wrote past 4 GiB, whose offsets wrapped', async () => {
    // fflate's writer, which earlier versions used, emits no ZIP64: past 4 GiB it
    // records the directory offset modulo 2^32. Rebuilt here from a small fflate
    // archive with 4 GiB of filler spliced in before its directory.
    const parts: Array<Uint8Array<ArrayBuffer>> = []
    const zip = new Zip((err, chunk) => {
      if (err) throw err
      parts.push(new Uint8Array(chunk))
    })
    const member = new ZipPassThrough('x.db')
    zip.add(member)
    member.push(new Uint8Array([1, 2, 3]), true)
    zip.end()
    const small = new Uint8Array(await new Blob(parts).arrayBuffer())
    const view = new DataView(small.buffer)
    const directoryOffset = view.getUint32(small.length - 6, true)
    const filler = new Uint8Array(CHUNK)
    const archive = new SparseBlob([
      small.subarray(0, directoryOffset),
      ...Array.from({length: FOUR_GIB / CHUNK}, () => filler),
      small.subarray(directoryOffset),
    ])

    await expect(zipCentralDirectory(archive as unknown as Blob))
      .rejects.toThrow(/written by an earlier version/)
  })
})
