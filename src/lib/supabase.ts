import { createClient } from '@supabase/supabase-js'
import { config } from './config'

// PKCE: the OAuth redirect carries a one-time code (exchanged with a verifier this browser kept),
// not the access token itself in the URL fragment, so tokens never land in history or referrers.
export const supabase = createClient(config.supabase.url, config.supabase.anonKey, {
  auth: { flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
  global: { fetch: (input, init) => watchRefresh(fetch(input, init), input) },
})

/** The session this browser keeps (auth-js's storage entry): its user id and session id, or null
 *  when signed out. Read straight from storage, so every tab sees a sign-out at once. */
export function persistedSession(): { userId: string; sessionId: string } | null {
  try {
    const key = (supabase.auth as unknown as { storageKey?: string }).storageKey
    const raw = key ? localStorage.getItem(key) : null
    const v = raw ? JSON.parse(raw) as { access_token?: string; user?: { id?: unknown } } : null
    if (!v || typeof v.user?.id !== 'string') return null
    return { userId: v.user.id, sessionId: sessionIdOf(v.access_token) ?? '' }
  } catch {
    return null
  }
}

/** The account whose stored session a token refresh just refused for good (4xx), and whether the
 *  refusal said the session no longer exists (revoked, or signed out everywhere) rather than that
 *  it expired. Read from the response before auth-js removes the session (it signs out before it
 *  records its own failure), so a refusal at page start, before any account was shown, still
 *  names the account whose copy must leave this device. */
let ended: { userId: string; revoked: boolean; at: number } | null = null
const REVOKED = new Set(['session_not_found', 'refresh_token_not_found'])
export async function watchRefresh(response: Promise<Response>, input: RequestInfo | URL): Promise<Response> {
  const res = await response
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!res.ok && res.status < 500 && url.includes('/auth/v1/token') && url.includes('grant_type=refresh_token')) {
    const owner = persistedSession()
    let revoked = false
    try {
      const body = await res.clone().json() as Record<string, unknown>
      const text = [body.error_description, body.msg, body.message].filter((x) => typeof x === 'string').join(' ')
      // A coded reply, or an older Auth server's description only ("Invalid Refresh Token: Refresh Token Not Found").
      revoked = REVOKED.has(String(body.error_code ?? body.code ?? '')) || /refresh token not found|session not found/i.test(text)
    } catch {
      // Not JSON: an ended session we can't call revoked.
    }
    if (owner) ended = { userId: owner.userId, revoked, at: Date.now() }
  }
  return res
}

/** The account whose session a refresh refused in the last minute, if any (see watchRefresh). */
export function endedSession(now = Date.now()): { userId: string; revoked: boolean } | null {
  return ended && now - ended.at >= 0 && now - ended.at < 60_000 ? { userId: ended.userId, revoked: ended.revoked } : null
}

/** The address without what the sign-in redirect leaves in it: the PKCE `code` (or an OAuth
 *  `error`) in the query, and an empty or token-bearing fragment. Null when there's nothing to tidy. */
export function tidiedAuthURL(href: string): string | null {
  const url = new URL(href)
  let changed = false
  for (const k of ['code', 'error', 'error_code', 'error_description']) {
    if (url.searchParams.has(k)) {
      url.searchParams.delete(k)
      changed = true
    }
  }
  if (href.endsWith('#') || /access_token|refresh_token|error_description/.test(url.hash)) {
    url.hash = ''
    changed = true
  }
  if (!changed) return null
  const search = url.searchParams.toString()
  return url.pathname + (search ? `?${search}` : '') + url.hash
}

export async function signInWithGoogle(): Promise<void> {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: window.location.origin + window.location.pathname },
  })
  if (error) throw error
}

export async function signInWithApple(): Promise<void> {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'apple',
    options: { redirectTo: window.location.origin + window.location.pathname },
  })
  if (error) throw error
}

/** Clear this browser before contacting Auth to revoke the current refresh token. */
export async function signOut(): Promise<void> {
  await supabase.auth.signOut({ scope: 'local' })
}

/** The session id inside an access token (its `session_id` claim), or null. Read only to tell this
 *  session's sign-out from another's; the token is not checked here (Supabase does that). */
export function sessionIdOf(accessToken: string | undefined): string | null {
  try {
    const part = accessToken?.split('.')[1]
    if (!part) return null
    const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as { session_id?: unknown }
    return typeof claims.session_id === 'string' ? claims.session_id : null
  } catch {
    return null
  }
}

