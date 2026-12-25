import { describe, expect, it } from 'vitest'
import { playableVideoUrl } from '../playableUrl.ts'

describe('playableVideoUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://vimeo.com/76979871',
    'https://open.spotify.com/episode/abc123',
    'https://www.tiktok.com/@someone/video/123456',
    'https://cdn.example/clip.mp4?token=1',
    'https://cdn.example/live.m3u8',
  ])('plays %s', url => {
    expect(playableVideoUrl(` ${url}\n`)).toBe(url)
  })

  it.each([
    ['a Wistia media', 'https://someone.wistia.com/medias/abcde12345'],
    ['Wistia named in the query of a media file', 'https://evil.example/a.mp4?wistia.com/medias/abcde12345'],
    ['Wistia named in the path of an allowed host', 'https://www.youtube.com/redirect/wistia.com/medias/abcde12345'],
    ['an allowed provider named only in the query', 'https://evil.example/?u=youtu.be/dQw4w9WgXcQ'],
    ['a host that only ends in an allowed name', 'https://notvimeo.com/76979871'],
    ['a page', 'https://example.com/article'],
    ['another scheme', 'ftp://cdn.example/clip.mp4'],
    ['a URL inside text', 'see https://youtu.be/dQw4w9WgXcQ'],
  ])('refuses %s', (_, content) => {
    expect(playableVideoUrl(content)).toBeNull()
  })
})
