import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const insert = vi.fn(async () => ({ error: null }))
vi.mock('./supabase', () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: null } }) },
    from: () => ({ insert }),
  },
}))

const page = { location: { origin: 'https://app.kovamaps.com', pathname: '/' } }

describe('reportError', () => {
  beforeEach(() => {
    vi.resetModules()
    insert.mockClear()
    Object.defineProperty(globalThis, 'window', { value: page, configurable: true })
  })
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'navigator')
  })

  it('never reports from an automated browser', async () => {
    Object.defineProperty(globalThis, 'navigator', { value: { webdriver: true, userAgent: 'HeadlessChrome' }, configurable: true })
    const { reportError } = await import('./errors')
    await reportError('boom')
    expect(insert).not.toHaveBeenCalled()
  })

  it('a skipped report uses up neither the dedupe nor the budget', async () => {
    const nav = { webdriver: true, userAgent: 'HeadlessChrome' }
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true })
    const { reportError } = await import('./errors')
    for (let i = 0; i < 12; i++) await reportError(`skipped ${i}`)
    await reportError('boom')
    nav.webdriver = false
    await reportError('boom')
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }))
  })

  it('reports once per message for a person', async () => {
    Object.defineProperty(globalThis, 'navigator', { value: { webdriver: false, userAgent: 'Mozilla/5.0 Chrome/130.0' }, configurable: true })
    const { reportError } = await import('./errors')
    await reportError('boom', 'at x')
    await reportError('boom', 'at x')
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ app: 'web', message: 'boom', stack: 'at x', user_id: null }))
  })
})
