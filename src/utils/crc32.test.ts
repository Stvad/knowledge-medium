import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { crc32 } from './crc32'

describe('crc32', () => {
  it('matches zlib over any split of the input into chunks', () => {
    // Lengths around the 8-byte stride, so both the word loop and the byte tail
    // run, and chunk boundaries that land mid-word.
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) >>> 0)
    for (const length of [0, 1, 7, 8, 9, 15, 16, 17, 1000, 4099]) {
      const bytes = Uint8Array.from({length}, () => next() >>> 24)
      const expected = zlib.crc32(bytes)
      expect(crc32(bytes)).toBe(expected)

      let streamed = 0
      for (let at = 0; at < length;) {
        const end = Math.min(length, at + 1 + (next() % 13))
        streamed = crc32(bytes.subarray(at, end), streamed)
        at = end
      }
      expect(streamed).toBe(expected)
    }
  })
})
