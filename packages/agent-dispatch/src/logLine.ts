/** True for a character safe to write into a plain-text log line — i.e.
 *  not an ASCII/C1 control byte: C0 (0x00–0x1F), DEL (0x7F) and C1
 *  (0x80–0x9F) are excluded, since their ANSI/OSC escape sequences could
 *  clear or spoof a terminal tailing the daemon log. */
export const isLoggable = (ch: string): boolean => {
  const code = ch.codePointAt(0) ?? 0
  return code > 0x1f && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)
}

/** One log entry on one line: a message can quote block ids, executor errors
 *  and model output, so a control character, newlines included, is written as
 *  a visible `\xNN`. */
export const formatLogLine = (at: Date, message: string): string => {
  const visible = [...message]
    .map(ch => (isLoggable(ch) ? ch : `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('')
  return `${at.toISOString()} ${visible}\n`
}
