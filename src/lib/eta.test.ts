import { afterEach, expect, it, vi } from 'vitest'
import { readEta, stateAt, type Estimate } from './eta'

afterEach(() => { vi.unstubAllGlobals() })

it('rejects malformed links locally and sends valid secrets only in a POST body', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ state: 'stopped' }))
  vi.stubGlobal('fetch', fetch)
  expect(await readEta('bad')).toEqual({ state: 'invalid' })
  expect(fetch).not.toHaveBeenCalled()
  const token = 'a'.repeat(64)
  expect(await readEta(token)).toEqual({ state: 'stopped' })
  const [url, options] = fetch.mock.calls[0]
  expect(url).toMatch(/\/rest\/v1\/rpc\/read_eta$/)
  expect(url).not.toContain(token)
  expect(options).toMatchObject({
    method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error',
    referrerPolicy: 'no-referrer', body: JSON.stringify({ p_token: token }),
  })
  expect(options.headers).not.toHaveProperty('Authorization')
})

it('ages locally even when polling fails', () => {
  const iso = (ms: number) => new Date(ms).toISOString()
  const data: Estimate = { state: 'live', server_at: iso(0), updated_at: iso(0),
    arrival_at: iso(300000), expires_at: iso(3900000) }
  expect(stateAt(data, 119999)).toBe('live')
  expect(stateAt(data, 120000)).toBe('stale')
  expect(stateAt({ ...data, arrival_at: iso(500) }, 500)).toBe('stale')
  expect(stateAt(data, 3900000)).toBe('expired')
})
