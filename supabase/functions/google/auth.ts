// Checks a caller's access token with Supabase Auth, with a short cache. Pure apart from the
// injected `getUser`, so Vitest can run it (auth.test.ts); index.ts passes Supabase's.

import type { VerifiedUser } from './handler.ts'
import { sha256 } from './policy.ts'

/** Supabase Auth's answer for a token: the user, or an error with its HTTP status. */
export type GetUser = (token: string) => Promise<{ user: { id: string; is_anonymous?: boolean } | null; errorStatus?: number; errorMessage?: string }>

/** The JWT payload, unverified (used only to lower trust or shorten a cache entry). */
export function jwtPayload(token: string): Record<string, unknown> | null {
  try {
    const part = token.split('.')[1]
    if (!part) return null
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const v = JSON.parse(json)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/** Auth statuses that mean "this token is not a valid session" (malformed, bad signature, expired,
 *  user gone). Every other failure is "can't tell right now". */
export const INVALID_TOKEN_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404])

export interface VerifierOptions {
  getUser: GetUser
  now?: () => number
  /** Longest a verified answer is reused, in ms. */
  ttlMs?: number
  maxEntries?: number
}

/**
 * A `verifyUser` for the handler. A token Auth rejects (400/401/403/404) is invalid (null); Auth
 * rate limiting us (429), failing (5xx) or unreachable throws, which the handler turns into 503. Answers are cached by a
 * hash of the token for at most `ttlMs`, and never past the token's own `exp`.
 */
export function createVerifier({ getUser, now = Date.now, ttlMs = 60_000, maxEntries = 5000 }: VerifierOptions) {
  const cache = new Map<string, { until: number; user: VerifiedUser }>()

  const cached = (key: string): VerifiedUser | undefined => {
    const hit = cache.get(key)
    if (!hit) return undefined
    cache.delete(key)
    if (now() >= hit.until) return undefined
    cache.set(key, hit)
    return hit.user
  }

  async function inspect(token: string) {
    const payload = jwtPayload(token)
    // An unverified public anon claim can only select anonymous access.
    if (payload?.role === 'anon' && !payload.sub) return { known: { id: '', anonymous: true } }
    const expires = typeof payload?.exp === 'number' ? payload.exp * 1000 : Infinity
    if (expires <= now()) return { known: null }
    const key = await sha256(token)
    const hit = cached(key)
    return hit ? { known: hit } : { key, expires }
  }

  const verifyUser = async function verifyUser(token: string): Promise<VerifiedUser | null> {
    const check = await inspect(token)
    if (!check.key) return check.known ?? null
    const { user, errorStatus = 0, errorMessage = '' } = await getUser(token)
    if (!user) {
      // Only Auth saying the token itself is bad makes it invalid. Anything else (429 when Auth is
      // rate limiting us, 5xx, network) means we can't tell: throw, so the caller gets a 503 and
      // can retry, rather than being told to sign in again.
      if (INVALID_TOKEN_STATUSES.has(errorStatus)) return null // not cached; the IP minute limit bounds lookups
      throw new Error(`auth: ${errorMessage || `status ${errorStatus}`}`)
    }
    const verified = { id: user.id, anonymous: user.is_anonymous === true }
    // Only verified sessions are cached, so made-up tokens can't push real ones out. When full,
    // the least recently used entry goes, not the whole cache.
    while (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string)
    cache.set(check.key, { until: Math.min(now() + ttlMs, check.expires), user: verified })
    return verified
  }
  return Object.assign(verifyUser, { known: async (token: string) => (await inspect(token)).known })
}
