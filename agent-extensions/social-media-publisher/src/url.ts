export const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '')

/** What to show the user for a proxy: its host, or the text itself when it has none. */
export const proxyHost = (proxyUrl: string): string => {
  try {
    return new URL(proxyUrl).host || proxyUrl
  } catch {
    return proxyUrl
  }
}

export const withOptionalProxy = (url: string, proxyUrl: string): string => {
  const proxy = trimTrailingSlash(proxyUrl.trim())
  return proxy ? `${proxy}/${url}` : url
}
