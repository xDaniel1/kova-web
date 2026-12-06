import { createClient } from '@supabase/supabase-js'
import { config } from './config'

// PKCE: the OAuth redirect carries a one-time code (exchanged with a verifier this browser kept),
// not the access token itself in the URL fragment, so tokens never land in history or referrers.
export const supabase = createClient(config.supabase.url, config.supabase.anonKey, {
  auth: { flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
})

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

/** Signs out everywhere when Auth answers; when it can't (offline, Auth down), still ends the
 *  session on this browser, so sign-out never silently leaves the account signed in. */
export async function signOut(): Promise<void> {
  let failed = false
  try {
    failed = !!(await supabase.auth.signOut()).error
  } catch {
    failed = true
  }
  if (failed) await supabase.auth.signOut({ scope: 'local' })
}
