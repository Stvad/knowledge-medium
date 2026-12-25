import players from 'react-player/players'

const ANY_HOST = 'any'

/** Which react-player players may mount, by the hosts each may be reached
 *  through. Block content is synced, so another member picks the URL and this
 *  client renders it unasked: a player is listed only if it plays the media
 *  itself, embeds a cross-origin iframe, or loads a script its URL cannot
 *  influence.
 *
 *  Wistia is left out: its script runs in the app's origin and takes its
 *  configuration from whoever owns the media. Accepted: YouTube's and Spotify's
 *  own player APIs, which are fixed scripts from those hosts. */
const PLAYER_HOSTS: Readonly<Record<string, readonly string[] | typeof ANY_HOST>> = {
  html: ANY_HOST,
  hls: ANY_HOST,
  dash: ANY_HOST,
  mux: ['stream.mux.com'],
  youtube: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'youtubeeducation.com'],
  vimeo: ['vimeo.com'],
  spotify: ['open.spotify.com'],
  twitch: ['twitch.tv'],
  tiktok: ['tiktok.com'],
}

const parseHttpUrl = (url: string): URL | null => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null
  } catch {
    return null
  }
}

/** The URL to play when `content` is exactly one URL of an allowed player. */
export const playableVideoUrl = (content: string): string | null => {
  const url = content.trim()
  if (!url || /\s/.test(url)) return null
  const parsed = parseHttpUrl(url)
  if (!parsed) return null
  // The first match is the player react-player mounts. Its patterns search the
  // whole URL, so a match says nothing about the host.
  const player = players.find(candidate => candidate.canPlay(url))
  const hosts = player && PLAYER_HOSTS[player.key]
  if (!hosts) return null
  const allowed = hosts === ANY_HOST
    || hosts.some(host => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))
  return allowed ? url : null
}
