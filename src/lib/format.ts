export function formatDistance(meters: number, units: 'imperial' | 'metric' = 'imperial'): string {
  if (units === 'metric') {
    if (meters < 1000) return `${Math.round(meters)} m`
    return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`
  }
  const feet = meters * 3.28084
  if (feet < 1000) return `${Math.round(feet / 10) * 10} ft`
  const miles = meters / 1609.344
  return `${miles.toFixed(miles < 10 ? 1 : 0)} mi`
}

export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return '1 min'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`
}

export function formatArrival(seconds: number, now: Date = new Date()): string {
  const eta = new Date(now.getTime() + seconds * 1000)
  return eta.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/** A place's website as a link: only http(s) URLs with a host and no credentials, else null.
 *  Google's data is not trusted to be well formed (a bad URL would otherwise throw while drawing
 *  the panel, and a javascript: or data: link would run in this page). */
export function websiteLink(raw: string | undefined | null): { href: string; label: string } | null {
  if (!raw) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || u.password) return null
  return { href: u.href, label: u.hostname.replace(/^www\./, '') }
}

/** `s` without leading and trailing whitespace as Swift's `trimmingCharacters(in:
 *  .whitespacesAndNewlines)` reads it: space separators (Zs), tab, line feed through carriage return,
 *  U+0085, the line and paragraph separators, and U+200B ZERO WIDTH SPACE, which Foundation's set
 *  holds though it isn't Zs. Unlike JS `.trim()`, it strips U+0085 and U+200B and keeps U+FEFF, so a
 *  title the two apps compare trims the same way on both. */
export function swiftTrim(s: string): string {
  return s.replace(/^[\p{Zs}\t\n\v\f\r\u0085\u200B\u2028\u2029]+|[\p{Zs}\t\n\v\f\r\u0085\u200B\u2028\u2029]+$/gu, '')
}
