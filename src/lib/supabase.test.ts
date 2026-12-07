import { beforeEach, describe, expect, it, vi } from 'vitest'
import { endedSession, persistedSession, supabase, watchRefresh } from './supabase'

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '')
const KEY = (supabase.auth as unknown as { storageKey: string }).storageKey
const REFRESH = 'https://example.supabase.co/auth/v1/token?grant_type=refresh_token'

let storage: Map<string, string>
beforeEach(() => {
  storage = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  })
  storage.set(KEY, JSON.stringify({ access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: 'u1', session_id: 'sess-1' })}.sig`, user: { id: 'u1' } }))
})

const refused = (body: unknown, status = 400) => watchRefresh(Promise.resolve(new Response(JSON.stringify(body), { status })), REFRESH)

describe('telling a revoked session from an expired one (token refresh replies)', () => {
  it('reads the stored session: its user and session id', () => {
    expect(persistedSession()).toEqual({ userId: 'u1', sessionId: 'sess-1' })
  })
  it('a coded “not found” is a revocation, named for the stored session’s account', async () => {
    await refused({ error_code: 'refresh_token_not_found', msg: 'x' })
    expect(endedSession()).toEqual({ userId: 'u1', revoked: true })
    await refused({ code: 'session_not_found' }, 403)
    expect(endedSession()?.revoked).toBe(true)
  })
  it('an older Auth server’s description alone also counts', async () => {
    await refused({ error: 'invalid_grant', error_description: 'Invalid Refresh Token: Refresh Token Not Found' })
    expect(endedSession()).toEqual({ userId: 'u1', revoked: true })
  })
  it('an expired session is ended but not revoked; a server error or another request is neither', async () => {
    await refused({ error_code: 'session_expired', msg: 'Session expired' })
    expect(endedSession()).toEqual({ userId: 'u1', revoked: false })
    expect(endedSession(Date.now() + 61_000)).toBeNull() // only for a minute
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ['Date'] })
    try {
      await refused({ message: 'down' }, 503)
      await watchRefresh(Promise.resolve(new Response('{}', { status: 400 })), 'https://example.supabase.co/rest/v1/sync_snapshots')
      expect(endedSession()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
