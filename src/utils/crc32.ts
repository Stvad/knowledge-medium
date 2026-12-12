/**
 * CRC-32 (IEEE 802.3, the zip checksum), streamed: pass the previous result to
 * continue over the next chunk, starting from 0 — the same contract as Node's
 * `zlib.crc32`.
 *
 * Slicing-by-8 rather than the one-table loop: every byte of a recovery backup
 * goes through this twice (capture and restore), and on a multi-gigabyte
 * database the plain loop is the slowest step in both.
 */
const TABLES = (() => {
  const tables = Array.from({length: 8}, () => new Int32Array(256))
  for (let i = 0; i < 256; i++) {
    let value = i
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    tables[0][i] = value
  }
  for (let k = 1; k < 8; k++) {
    for (let i = 0; i < 256; i++) {
      const previous = tables[k - 1][i]
      tables[k][i] = (previous >>> 8) ^ tables[0][previous & 0xff]
    }
  }
  return tables
})()

export const crc32 = (bytes: Uint8Array, previous = 0): number => {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES
  let crc = ~previous
  let i = 0
  for (const wholeWords = bytes.length - 7; i < wholeWords; i += 8) {
    const low = crc ^ (bytes[i] | bytes[i + 1] << 8 | bytes[i + 2] << 16 | bytes[i + 3] << 24)
    crc = t7[low & 0xff] ^ t6[(low >>> 8) & 0xff] ^ t5[(low >>> 16) & 0xff] ^ t4[low >>> 24]
      ^ t3[bytes[i + 4]] ^ t2[bytes[i + 5]] ^ t1[bytes[i + 6]] ^ t0[bytes[i + 7]]
  }
  for (; i < bytes.length; i++) crc = (crc >>> 8) ^ t0[(crc ^ bytes[i]) & 0xff]
  return ~crc >>> 0
}
