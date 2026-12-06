import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./supabase', () => ({ supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'a.b.c', user: { id: 'user-a' } } } }) } } }))

const TICKET = `20261205.${'a'.repeat(64)}.${'b'.repeat(32)}`

describe('photo URLs and photo tickets', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ticket: TICKET, day: '20261205' }))))
  })
  const photo = (n: string) => ({ name: `places/abc/photos/${n}`, widthPx: 800, heightPx: 600 })

  it('a photo shown before the ticket arrives keeps its URL (no second billed load); new photos carry the ticket', async () => {
    const g = await import('./google')
    await g.setPhotoTicketUser(null)
    const before = g.photoURL(photo('one'), 400)
    expect(new URL(before).searchParams.get('t')).toBeNull()
    await g.setPhotoTicketUser('user-a')
    expect(g.photoURL(photo('one'), 400)).toBe(before)
    expect(new URL(g.photoURL(photo('two'), 400)).searchParams.get('t')).toBe(TICKET)
  })

  it('signing out drops the ticket and every URL made with it', async () => {
    const g = await import('./google')
    await g.setPhotoTicketUser('user-a')
    const withTicket = g.photoURL(photo('one'), 400)
    expect(new URL(withTicket).searchParams.get('t')).toBe(TICKET)
    await g.setPhotoTicketUser(null)
    expect(g.currentPhotoTicket()).toBeNull()
    expect(new URL(g.photoURL(photo('one'), 400)).searchParams.get('t')).toBeNull()
  })

  it('a ticket that arrives after the user changed is not used', async () => {
    let answer: (r: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((done) => { answer = done })))
    const g = await import('./google')
    const pending = g.setPhotoTicketUser('user-a')
    await new Promise((r) => setTimeout(r, 0))
    await g.setPhotoTicketUser(null)
    answer(new Response(JSON.stringify({ ticket: TICKET, day: '20261205' })))
    await pending
    expect(g.currentPhotoTicket()).toBeNull()
  })

  it('a timed retry carries the current ticket, or none once signed out', async () => {
    const g = await import('./google')
    await g.setPhotoTicketUser(null)
    const shown = g.photoURL(photo('one'), 400)
    await g.setPhotoTicketUser('user-a')
    const retry = new URL(g.photoRetryURL(shown, 'tok'))
    expect(retry.searchParams.get('t')).toBe(TICKET)
    expect(retry.searchParams.get('retry')).toBe('tok')
    expect(retry.searchParams.get('name')).toBe('places/abc/photos/one')
    await g.setPhotoTicketUser(null)
    expect(new URL(g.photoRetryURL(g.photoURL(photo('two'), 400), 'tok')).searchParams.get('t')).toBeNull()
  })

  it('the next day’s ticket gives photos shown from then on fresh URLs', async () => {
    const NEXT = `20261206.${'c'.repeat(64)}.${'d'.repeat(32)}`
    const g = await import('./google')
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 23, 0), toFake: ['Date'] })
    try {
      await g.setPhotoTicketUser('user-a')
      const old = g.photoURL(photo('one'), 400)
      expect(new URL(old).searchParams.get('t')).toBe(TICKET)
      vi.setSystemTime(Date.UTC(2026, 11, 6, 0, 2))
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ticket: NEXT, day: '20261206' }))))
      await g.setPhotoTicketUser('user-a')
      expect(new URL(g.photoURL(photo('one'), 400)).searchParams.get('t')).toBe(NEXT)
    } finally {
      vi.useRealTimers()
    }
  })
})
