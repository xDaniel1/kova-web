import { createClient } from '@supabase/supabase-js'
import { config } from './config'

// PKCE: the OAuth redirect carries a one-time code (exchanged with a verifier this browser kept),
// not the access token itself in the URL fragment, so tokens never land in history or referrers.
export const supabase = createClient(config.supabase.url, config.supabase.anonKey, {
  auth: { flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
  global: { fetch: (input, init) => watchRefresh(fetch(input, init), input) },
})

/** When a token refresh last said the session no longer exists (revoked, or signed out
 *  everywhere), as opposed to one that expired or a network failure. auth-js signs out before it
 *  records its own failure, so the answer is read here, from the response, before it does. */
let revokedAt = 0
const REVOKED = new Set(['session_not_found', 'refresh_token_not_found'])
async function watchRefresh(response: Promise<Response>, input: RequestInfo | URL): Promise<Response> {
  const res = await response
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!res.ok && res.status < 500 && url.includes('/auth/v1/token') && url.includes('grant_type=refresh_token')) {
    try {
      const body = await res.clone().json() as { code?: unknown; error_code?: unknown }
      if (REVOKED.has(String(body.error_code ?? body.code))) revokedAt = Date.now()
    } catch {
      // Not JSON: not a revocation we can tell.
    }
  }
  return res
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

/** Whether a token refresh in the last minute said the session no longer exists (signed out
 *  everywhere, or revoked), as opposed to a session that merely expired or a network failure. */
export function sessionRevoked(now = Date.now()): boolean {
  return revokedAt > 0 && now - revokedAt < 60_000
}
