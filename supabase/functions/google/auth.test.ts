import { describe, expect, it } from 'vitest'
import { createVerifier, jwtPayload, type GetUser } from './auth'

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
const jwt = (payload: Record<string, unknown>) => `${b64({ alg: 'ES256' })}.${b64(payload)}.sig`

function counting(answer: Awaited<ReturnType<GetUser>> | Error) {
  let calls = 0
  const getUser: GetUser = async () => {
    calls++
    if (answer instanceof Error) throw answer
    return answer
  }
  return { getUser, calls: () => calls }
}

describe('session verifier', () => {
  const t0 = 1_800_000_000_000
  it('a valid user token is checked once and reused briefly, never past its expiry', async () => {
    const g = counting({ user: { id: 'u1' } })
    let now = t0
    const verify = createVerifier({ getUser: g.getUser, now: () => now, ttlMs: 60_000 })
    const token = jwt({ sub: 'u1', role: 'authenticated', exp: (t0 + 30_000) / 1000 })
    expect(await verify(token)).toEqual({ id: 'u1', anonymous: false })
    expect(await verify(token)).toEqual({ id: 'u1', anonymous: false })
    expect(g.calls()).toBe(1)
    now = t0 + 31_000 // past exp, though inside the 60 s cache window
    expect(await verify(token)).toBeNull()
    expect(g.calls()).toBe(1) // expired tokens never reach Auth
  })
  it('a token Auth rejects is invalid and not cached; Auth being down throws', async () => {
    const bad = counting({ user: null, errorStatus: 401, errorMessage: 'bad jwt' })
    const verify = createVerifier({ getUser: bad.getUser, now: () => t0 })
    expect(await verify('garbage')).toBeNull()
    expect(await verify('garbage')).toBeNull()
    expect(bad.calls()).toBe(2)
    const down = createVerifier({ getUser: counting({ user: null, errorStatus: 503, errorMessage: 'down' }).getUser, now: () => t0 })
    await expect(down('token')).rejects.toThrow(/auth/)
    const network = createVerifier({ getUser: counting(new Error('fetch failed')).getUser, now: () => t0 })
    await expect(network('token')).rejects.toThrow()
  })
  it('the public anon JWT is anonymous without a lookup; anonymous-auth users stay anonymous', async () => {
    const g = counting({ user: { id: 'a1', is_anonymous: true } })
    const verify = createVerifier({ getUser: g.getUser, now: () => t0 })
    expect(await verify(jwt({ role: 'anon', iss: 'supabase' }))).toEqual({ id: '', anonymous: true })
    expect(g.calls()).toBe(0)
    expect(await verify(jwt({ role: 'authenticated', sub: 'a1' }))).toEqual({ id: 'a1', anonymous: true })
  })
  it('a forged "anon" claim with a user id is checked like any other token', async () => {
    const g = counting({ user: null, errorStatus: 403 })
    const verify = createVerifier({ getUser: g.getUser, now: () => t0 })
    expect(await verify(jwt({ role: 'anon', sub: 'someone' }))).toBeNull()
    expect(g.calls()).toBe(1)
  })
  it('jwtPayload reads base64url payloads and rejects junk', () => {
    expect(jwtPayload(jwt({ sub: 'x', n: '>>??' }))).toEqual({ sub: 'x', n: '>>??' })
    expect(jwtPayload('not-a-jwt')).toBeNull()
    expect(jwtPayload('a.!!!.c')).toBeNull()
  })
})
