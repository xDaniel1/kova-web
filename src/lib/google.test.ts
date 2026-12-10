import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./supabase', () => ({ supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'a.b.c', user: { id: 'user-a' } } } }) } } }))

const TICKET = `2026120508.${'a'.repeat(64)}.${'b'.repeat(32)}`
const ticketReply = (ticket = TICKET, window = '2026120508', secondsLeft = 3600) => new Response(JSON.stringify({ ticket, window, secondsLeft }))

describe('photo URLs and photo tickets', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async () => ticketReply()))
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

  it('renewals that fire together (timer, online, tab shown) share one request', async () => {
    const g = await import('./google')
    const fetchMock = vi.fn(async () => ticketReply())
    vi.stubGlobal('fetch', fetchMock)
    const all = await Promise.all([g.setPhotoTicketUser('user-a'), g.setPhotoTicketUser('user-a'), g.setPhotoTicketUser('user-a')])
    expect(all).toEqual([true, true, true])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(g.currentPhotoTicket()).toBe(TICKET)
  })

  it('a ticket renews when the proxy says its window ends, whatever the device’s date says', async () => {
    const g = await import('./google')
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ['Date', 'performance'] }) // a clock years off
    try {
      vi.stubGlobal('fetch', vi.fn(async () => ticketReply(TICKET, '2026120508', 600)))
      await g.setPhotoTicketUser('user-a')
      expect(g.photoTicketMsLeft()).toBe(600_000)
      vi.advanceTimersByTime(300_000)
      expect(g.photoTicketMsLeft()).toBe(300_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a ticket that claims a window it isn’t for, or a life of more than a few hours, is not used', async () => {
    const g = await import('./google')
    vi.stubGlobal('fetch', vi.fn(async () => ticketReply(TICKET, '2026120512')))
    expect(await g.setPhotoTicketUser('user-a')).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => ticketReply(TICKET, '2026120508', 86_400)))
    expect(await g.setPhotoTicketUser('user-a')).toBe(false)
    expect(g.currentPhotoTicket()).toBeNull()
  })

  it('a failed ticket fetch reports that it is worth retrying; a later try gets the ticket', async () => {
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    const g = await import('./google')
    expect(await g.setPhotoTicketUser('user-a')).toBe(false)
    expect(g.currentPhotoTicket()).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    expect(await g.setPhotoTicketUser('user-a')).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => ticketReply()))
    expect(await g.setPhotoTicketUser('user-a')).toBe(true)
    expect(g.currentPhotoTicket()).toBe(TICKET)
    expect(await g.setPhotoTicketUser(null)).toBe(true)
  })

  it('a lazy photo whose URL was made before the ticket loads with the ticket; one already loading keeps its URL', async () => {
    const g = await import('./google')
    await g.setPhotoTicketUser(null)
    const shown = g.photoURL(photo('shown'), 400)
    expect(g.photoFirstLoadURL(shown)).toBe(shown) // on screen before any ticket
    const lazy = g.photoURL(photo('lazy'), 400)
    await g.setPhotoTicketUser('user-a')
    expect(g.photoFirstLoadURL(shown)).toBe(shown)
    const first = g.photoFirstLoadURL(lazy)
    expect(new URL(first).searchParams.get('t')).toBe(TICKET)
    expect(g.photoURL(photo('lazy'), 400)).toBe(first) // later renders use the same URL
    expect(g.photoFirstLoadURL(lazy)).toBe(first)
  })

  it('a ticket that arrives after the user changed is not used', async () => {
    let answer: (r: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((done) => { answer = done })))
    const g = await import('./google')
    const pending = g.setPhotoTicketUser('user-a')
    await new Promise((r) => setTimeout(r, 0))
    await g.setPhotoTicketUser(null)
    answer(ticketReply())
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

  it('the next window’s ticket gives photos shown from then on fresh URLs', async () => {
    const NEXT = `2026120600.${'c'.repeat(64)}.${'d'.repeat(32)}`
    const g = await import('./google')
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 23, 0), toFake: ['Date', 'performance'] })
    try {
      await g.setPhotoTicketUser('user-a')
      const old = g.photoURL(photo('one'), 400)
      expect(new URL(old).searchParams.get('t')).toBe(TICKET)
      vi.advanceTimersByTime(62 * 60_000) // past the window's end, on the page's own clock
      vi.stubGlobal('fetch', vi.fn(async () => ticketReply(NEXT, '2026120600')))
      await g.setPhotoTicketUser('user-a')
      expect(new URL(g.photoURL(photo('one'), 400)).searchParams.get('t')).toBe(NEXT)
    } finally {
      vi.useRealTimers()
    }
  })
})
