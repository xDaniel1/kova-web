import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./supabase', () => ({ supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'a.b.c' } } }) } } }))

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
})
