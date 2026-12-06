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

export interface VerifierOptions {
  getUser: GetUser
  now?: () => number
  /** Longest a verified answer is reused, in ms. */
  ttlMs?: number
  maxEntries?: number
}

/**
 * A `verifyUser` for the handler. A token Auth rejects (4xx) is invalid (null); Auth being
 * unreachable (5xx, network) throws, which the handler turns into 503. Answers are cached by a
 * hash of the token for at most `ttlMs`, and never past the token's own `exp`.
 */
export function createVerifier({ getUser, now = Date.now, ttlMs = 60_000, maxEntries = 5000 }: VerifierOptions) {
  const cache = new Map<string, { until: number; user: VerifiedUser | null }>()
  return async function verifyUser(token: string): Promise<VerifiedUser | null> {
    const payload = jwtPayload(token)
    // A public anon JWT (role "anon", no user) is anonymous. Trusting the unverified payload here
    // is safe: claiming to be anonymous only ever lowers what a caller may do.
    if (payload?.role === 'anon' && !payload.sub) return { id: '', anonymous: true }
    const exp = typeof payload?.exp === 'number' ? payload.exp * 1000 : null
    if (exp !== null && exp <= now()) return null // expired: no Auth call needed
    const key = await sha256(token)
    const hit = cache.get(key)
    if (hit && now() < hit.until) return hit.user
    const { user, errorStatus = 0, errorMessage = '' } = await getUser(token)
    if (!user) {
      if (errorStatus >= 400 && errorStatus < 500) {
        // Invalid tokens aren't cached: each costs one lookup, and the IP minute limit bounds that.
        return null
      }
      throw new Error(`auth: ${errorMessage || `status ${errorStatus}`}`)
    }
    const verified = { id: user.id, anonymous: user.is_anonymous === true }
    if (cache.size >= maxEntries) cache.clear()
    cache.set(key, { until: Math.min(now() + ttlMs, exp ?? Infinity), user: verified })
    return verified
  }
}
