/**
 * The recovery backup's archive format: a STORED (uncompressed) zip, written
 * streaming, and read back through its central directory.
 *
 * ZIP64 is written whenever a value outgrows its 32-bit field. The reader takes
 * archives with or without ZIP64, stored or deflated (an unzip/rezip round trip).
 */

import { crc32 } from '@/utils/crc32.js'

export interface ZipSource {
  name: string
  file: {size: number; stream(): ReadableStream<Uint8Array>}
}

export interface ZipDirectoryEntry {
  name: string
  /** Authoritative length. The LOCAL header carries zero for a streamed entry. */
  size: number
  crc: number
  /** 0 = stored, 8 = deflate. Everything this app writes is stored. */
  method: number
  storedSize: number
  localHeaderOffset: number
}

/** The 4-byte little-endian signatures the zip records carry. */
const LOCAL_FILE_SIGNATURE = 0x04034b50
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50
const CENTRAL_FILE_SIGNATURE = 0x02014b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const EOCD_SIGNATURE = 0x06054b50

const LOCAL_HEADER_SIZE = 30
const CENTRAL_FILE_HEADER_SIZE = 46
const ZIP64_EOCD_SIZE = 56
const ZIP64_EOCD_LOCATOR_SIZE = 20
const EOCD_SIZE = 22
/** Header id of the ZIP64 extended-information extra field. */
const ZIP64_EXTRA_ID = 0x0001

/** A 32-bit (or 16-bit) field holding its all-ones value means "see the ZIP64 record". */
const ZIP64_SENTINEL_32 = 0xffffffff
const ZIP64_SENTINEL_16 = 0xffff

const VERSION_DEFAULT = 20
const VERSION_ZIP64 = 45
/** Sizes and CRC follow the data (they are unknown until it has streamed), and names are UTF-8. */
const FLAGS = 0x0008 | 0x0800
const METHOD_STORED = 0
const METHOD_DEFLATE = 8

const RECOVERY_ADVICE = 'Re-download the backup, or extract it and select the files inside.'

export const damagedArchive = (detail: string): Error =>
  new Error(`The selected archive is damaged — ${detail}. ${RECOVERY_ADVICE}`)

const needsZip64 = (value: number): boolean => value >= ZIP64_SENTINEL_32
/** The 32-bit slot for `value`: itself, or the sentinel that sends a reader to the ZIP64 record. */
const slot32 = (value: number): number => needsZip64(value) ? ZIP64_SENTINEL_32 : value

/** A little-endian record: `fixed` bytes laid out by `fill`, then `tail` verbatim. */
const record = (fixed: number, fill: (view: DataView) => void, ...tail: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(fixed + tail.reduce((n, part) => n + part.length, 0))
  fill(new DataView(bytes.buffer))
  let at = fixed
  for (const part of tail) {
    bytes.set(part, at)
    at += part.length
  }
  return bytes
}

const zip64Extra = (values: readonly number[]): Uint8Array => record(4 + 8 * values.length, view => {
  view.setUint16(0, ZIP64_EXTRA_ID, true)
  view.setUint16(2, 8 * values.length, true)
  values.forEach((value, i) => view.setBigUint64(4 + 8 * i, BigInt(value), true))
})

const dosDateTime = (now: Date): {time: number; date: number} => ({
  time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
  date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
})

interface WrittenMember {
  name: Uint8Array
  crc: number
  size: number
  localHeaderOffset: number
}

/**
 * Stream the sources into one stored zip through `write`, awaiting each write so
 * memory stays at about one chunk however large the members are.
 *
 * A member's ZIP64 sizes are decided from its declared `size` before any of it
 * is written, so a source that yields a different number of bytes is refused
 * rather than recorded under the wrong framing.
 */
export const writeStoredZip = async (
  sources: readonly ZipSource[],
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> => {
  const {time, date} = dosDateTime(new Date())
  const encoder = new TextEncoder()
  const members: WrittenMember[] = []
  let offset = 0
  const emit = async (chunk: Uint8Array) => {
    await write(chunk)
    offset += chunk.length
  }

  for (const {name, file} of sources) {
    const nameBytes = encoder.encode(name)
    const localHeaderOffset = offset
    const zip64 = needsZip64(file.size)
    const extra = zip64 ? [zip64Extra([0, 0])] : []
    await emit(record(LOCAL_HEADER_SIZE, view => {
      view.setUint32(0, LOCAL_FILE_SIGNATURE, true)
      view.setUint16(4, zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, true)
      view.setUint16(6, FLAGS, true)
      view.setUint16(8, METHOD_STORED, true)
      view.setUint16(10, time, true)
      view.setUint16(12, date, true)
      // CRC and sizes are zero here and follow in the data descriptor; ZIP64
      // only marks that the descriptor's sizes are 8 bytes wide.
      view.setUint32(18, zip64 ? ZIP64_SENTINEL_32 : 0, true)
      view.setUint32(22, zip64 ? ZIP64_SENTINEL_32 : 0, true)
      view.setUint16(26, nameBytes.length, true)
      view.setUint16(28, extra.reduce((n, part) => n + part.length, 0), true)
    }, nameBytes, ...extra))

    let crc = 0
    let size = 0
    const reader = file.stream().getReader()
    try {
      for (;;) {
        const {done, value} = await reader.read()
        if (done) break
        crc = crc32(value, crc)
        size += value.length
        await emit(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    if (size !== file.size) {
      throw new Error(
        `"${name}" changed while the backup was being written ` +
        `(${file.size} bytes expected, ${size} read). Close any other tabs of this app and try again.`,
      )
    }

    await emit(record(zip64 ? 24 : 16, view => {
      view.setUint32(0, DATA_DESCRIPTOR_SIGNATURE, true)
      view.setUint32(4, crc, true)
      if (zip64) {
        view.setBigUint64(8, BigInt(size), true)
        view.setBigUint64(16, BigInt(size), true)
      } else {
        view.setUint32(8, size, true)
        view.setUint32(12, size, true)
      }
    }))
    members.push({name: nameBytes, crc, size, localHeaderOffset})
  }

  const directoryOffset = offset
  for (const member of members) {
    const escaped = [
      ...(needsZip64(member.size) ? [member.size, member.size] : []),
      ...(needsZip64(member.localHeaderOffset) ? [member.localHeaderOffset] : []),
    ]
    const extra = escaped.length > 0 ? [zip64Extra(escaped)] : []
    const version = escaped.length > 0 ? VERSION_ZIP64 : VERSION_DEFAULT
    await emit(record(CENTRAL_FILE_HEADER_SIZE, view => {
      view.setUint32(0, CENTRAL_FILE_SIGNATURE, true)
      view.setUint16(4, version, true)
      view.setUint16(6, version, true)
      view.setUint16(8, FLAGS, true)
      view.setUint16(10, METHOD_STORED, true)
      view.setUint16(12, time, true)
      view.setUint16(14, date, true)
      view.setUint32(16, member.crc, true)
      view.setUint32(20, slot32(member.size), true)
      view.setUint32(24, slot32(member.size), true)
      view.setUint16(28, member.name.length, true)
      view.setUint16(30, extra.reduce((n, part) => n + part.length, 0), true)
      view.setUint32(42, slot32(member.localHeaderOffset), true)
    }, member.name, ...extra))
  }

  const directorySize = offset - directoryOffset
  const count = members.length
  if (count >= ZIP64_SENTINEL_16 || needsZip64(directorySize) || needsZip64(directoryOffset)) {
    const zip64RecordOffset = offset
    await emit(record(ZIP64_EOCD_SIZE, view => {
      view.setUint32(0, ZIP64_EOCD_SIGNATURE, true)
      // The record's length after this 12-byte lead-in.
      view.setBigUint64(4, BigInt(ZIP64_EOCD_SIZE - 12), true)
      view.setUint16(12, VERSION_ZIP64, true)
      view.setUint16(14, VERSION_ZIP64, true)
      view.setBigUint64(24, BigInt(count), true)
      view.setBigUint64(32, BigInt(count), true)
      view.setBigUint64(40, BigInt(directorySize), true)
      view.setBigUint64(48, BigInt(directoryOffset), true)
    }))
    await emit(record(ZIP64_EOCD_LOCATOR_SIZE, view => {
      view.setUint32(0, ZIP64_EOCD_LOCATOR_SIGNATURE, true)
      view.setBigUint64(8, BigInt(zip64RecordOffset), true)
      view.setUint32(16, 1, true)
    }))
  }
  await emit(record(EOCD_SIZE, view => {
    view.setUint32(0, EOCD_SIGNATURE, true)
    view.setUint16(8, Math.min(count, ZIP64_SENTINEL_16), true)
    view.setUint16(10, Math.min(count, ZIP64_SENTINEL_16), true)
    view.setUint32(12, slot32(directorySize), true)
    view.setUint32(16, slot32(directoryOffset), true)
  }))
}

/** An 8-byte field as a number, refusing what a double cannot hold exactly. */
const readUint64 = (view: DataView, at: number): number => {
  const value = view.getBigUint64(at, true)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw damagedArchive('its file directory records an impossible size')
  return Number(value)
}

interface DirectoryLocation {
  count: number
  size: number
  offset: number
}

/**
 * Where the directory an end-of-directory candidate describes lives, or null if
 * the candidate does not hold together. A real record (or its ZIP64 record)
 * sits immediately after the directory it points at, which a decoy signature
 * inside member data or a comment does not.
 */
const locateDirectory = async (
  archive: Blob,
  tail: DataView,
  tailStart: number,
  at: number,
): Promise<DirectoryLocation | null> => {
  const locatorAt = at - ZIP64_EOCD_LOCATOR_SIZE
  if (locatorAt < 0 || tail.getUint32(locatorAt, true) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
    const location = {
      count: tail.getUint16(at + 10, true),
      size: tail.getUint32(at + 12, true),
      offset: tail.getUint32(at + 16, true),
    }
    return location.offset + location.size === tailStart + at ? location : null
  }

  const recordOffset = readUint64(tail, locatorAt + 8)
  const zip64 = new DataView(await archive.slice(recordOffset, recordOffset + ZIP64_EOCD_SIZE).arrayBuffer())
  if (zip64.byteLength < ZIP64_EOCD_SIZE || zip64.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) return null
  // Defence in depth, unpinned by tests: the two adjacency checks below each
  // reject a stray locator on their own. The record's size field covers any
  // extensible data after its fixed part.
  if (recordOffset + 12 + readUint64(zip64, 4) !== tailStart + locatorAt) return null
  const location = {
    count: readUint64(zip64, 32),
    size: readUint64(zip64, 40),
    offset: readUint64(zip64, 48),
  }
  return location.offset + location.size === recordOffset ? location : null
}

/**
 * The archive's central directory: one authoritative record per member.
 *
 * This is not belt-and-braces over a streaming reader — it is the only
 * trustworthy account of what the archive holds. Members are written with the
 * data-descriptor flag and zero sizes in each LOCAL header, so a reader that
 * cannot see the directory has to scan the payload for the next zip signature;
 * a `.db` whose own bytes contain `PK\x07\x08` then ends early and every later
 * frame of a sidecar is dropped — silently, because a short `.db` still carries
 * the SQLite magic and a short log reads as end-of-log.
 *
 * Finding the record also proves the tail is present, which is what rules out a
 * truncated download.
 */
export const zipCentralDirectory = async (archive: Blob): Promise<ZipDirectoryEntry[]> => {
  // 22 bytes plus a trailing comment we never write and the format caps at 64K.
  const tailBytes = Math.min(archive.size, EOCD_SIZE + 0xffff)
  const tailStart = archive.size - tailBytes
  const tail = new DataView(await archive.slice(tailStart).arrayBuffer())

  for (let at = tail.byteLength - EOCD_SIZE; at >= 0; at--) {
    if (tail.getUint32(at, true) !== EOCD_SIGNATURE) continue
    // Scanning backwards, so a decoy after the real record (in an archive
    // comment) is seen first: a real record ends exactly at EOF.
    if (at + EOCD_SIZE + tail.getUint16(at + 20, true) !== tail.byteLength) continue
    const location = await locateDirectory(archive, tail, tailStart, at)
    if (!location) continue
    const directory = await archive.slice(location.offset, location.offset + location.size).arrayBuffer()
    return parseCentralDirectory(new DataView(directory), location.count)
  }
  // Past 4 GiB a missing directory has a second cause the bytes cannot tell
  // apart from a cut download: a pre-ZIP64 writer whose offsets wrapped.
  if (archive.size > ZIP64_SENTINEL_32) {
    throw new Error(
      'The selected archive\'s file directory could not be found. Either the download was cut short ' +
      '(re-download it, or capture the backup again), or it is a backup over 4 GB written by an earlier ' +
      'version of the app, which this app cannot read. Keep the file either way.',
    )
  }
  throw new Error(`The selected archive is truncated — its file directory is missing. ${RECOVERY_ADVICE}`)
}

/**
 * A member's ZIP64 extra field, read in the order the format fixes: only the
 * fields whose 32-bit slot held the sentinel are present.
 */
const zip64Values = (directory: DataView, start: number, length: number): (() => number) => {
  for (let at = start; at + 4 <= start + length;) {
    const id = directory.getUint16(at, true)
    const size = directory.getUint16(at + 2, true)
    if (id === ZIP64_EXTRA_ID) {
      let next = at + 4
      const end = Math.min(next + size, start + length)
      return () => {
        if (next + 8 > end) throw damagedArchive('a file record is missing its 64-bit size')
        const value = readUint64(directory, next)
        next += 8
        return value
      }
    }
    at += 4 + size
  }
  throw damagedArchive('a file record is missing its 64-bit size')
}

/**
 * Every record in the directory, read until the directory is CONSUMED rather
 * than until the declared count is reached, and only then reconciled with it.
 *
 * Trusting the count is a silent-subset hazard: corrupt a 2 down to a 1 and the
 * loop stops after the `.db`, the trailing sidecar's record is never seen, and
 * the import restores a convincing database missing every frame the log still
 * held — with the offset validation above still satisfied, because the
 * directory's position and length did not change.
 */
const parseCentralDirectory = (directory: DataView, count: number): ZipDirectoryEntry[] => {
  const entries: ZipDirectoryEntry[] = []
  const names = new TextDecoder()
  let at = 0
  while (at < directory.byteLength) {
    if (at + CENTRAL_FILE_HEADER_SIZE > directory.byteLength
      || directory.getUint32(at, true) !== CENTRAL_FILE_SIGNATURE) {
      throw damagedArchive('its file directory is damaged')
    }
    const nameLength = directory.getUint16(at + 28, true)
    const extraLength = directory.getUint16(at + 30, true)
    const recordEnd = at + CENTRAL_FILE_HEADER_SIZE + nameLength + extraLength + directory.getUint16(at + 32, true)
    // Defence in depth, unpinned by tests: an overrunning record otherwise
    // fails as a raw RangeError, or a short comment.
    if (recordEnd > directory.byteLength) {
      throw damagedArchive('its file directory is damaged')
    }

    let storedSize = directory.getUint32(at + 20, true)
    let size = directory.getUint32(at + 24, true)
    let localHeaderOffset = directory.getUint32(at + 42, true)
    if (size === ZIP64_SENTINEL_32 || storedSize === ZIP64_SENTINEL_32 || localHeaderOffset === ZIP64_SENTINEL_32) {
      const next = zip64Values(directory, at + CENTRAL_FILE_HEADER_SIZE + nameLength, extraLength)
      if (size === ZIP64_SENTINEL_32) size = next()
      if (storedSize === ZIP64_SENTINEL_32) storedSize = next()
      if (localHeaderOffset === ZIP64_SENTINEL_32) localHeaderOffset = next()
    }

    entries.push({
      name: names.decode(new Uint8Array(directory.buffer, directory.byteOffset + at + CENTRAL_FILE_HEADER_SIZE, nameLength)),
      size,
      crc: directory.getUint32(at + 16, true),
      method: directory.getUint16(at + 10, true),
      storedSize,
      localHeaderOffset,
    })
    at = recordEnd
  }
  if (entries.length !== count) {
    throw damagedArchive(`its directory says ${count} file(s) but holds ${entries.length}`)
  }
  return entries
}

/**
 * Copy one member's bytes out of the archive, by ADDRESS.
 *
 * Not by streaming search (see `zipCentralDirectory`): the directory records
 * where every member starts and how long it is, so slicing the range is both
 * correct and cheaper — for a stored member the copy is a Blob view, with no
 * parsing in the middle at all.
 */
export const readZipMember = async (archive: Blob, entry: ZipDirectoryEntry): Promise<ReadableStream<Uint8Array>> => {
  // The local header repeats the name and carries its OWN extra field, which
  // the directory's copy does not have to match — so the data offset can only
  // be computed from this header.
  const header = new DataView(
    await archive.slice(entry.localHeaderOffset, entry.localHeaderOffset + LOCAL_HEADER_SIZE).arrayBuffer(),
  )
  if (header.byteLength < LOCAL_HEADER_SIZE || header.getUint32(0, true) !== LOCAL_FILE_SIGNATURE) {
    throw damagedArchive(`the record for "${entry.name}" is missing`)
  }
  const dataAt = entry.localHeaderOffset + LOCAL_HEADER_SIZE
    + header.getUint16(26, true) + header.getUint16(28, true)
  const stored = archive.slice(dataAt, dataAt + entry.storedSize)
  if (stored.size !== entry.storedSize) {
    throw damagedArchive(`"${entry.name}" runs past the end of it`)
  }

  if (entry.method === METHOD_STORED) return stored.stream()
  if (entry.method !== METHOD_DEFLATE) {
    throw new Error(
      `"${entry.name}" is compressed in a way this app cannot read. ` +
      'Extract the archive and select the files inside instead.',
    )
  }
  // Raw deflate — only ever from an archive that has been through an
  // unzip/rezip round trip, since this app writes stored members. Piped, not
  // buffered: a `Response(...).blob()` here would materialise a whole
  // multi-gigabyte database in the renderer.
  return stored.stream().pipeThrough(new DecompressionStream('deflate-raw'))
}
