import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CORS_FAILURES_BEFORE_RECHECK, PLAIN_FOR_MS, corsPhotoFailed, corsPhotoLoaded, photoCrossOrigin, plainRetryLoaded, resetPhotoMode, retryPhotoWithoutCors } from './photoMode'

describe('session photo mode', () => {
  beforeEach(() => {
    resetPhotoMode()
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  })
  afterEach(() => vi.restoreAllMocks())

  it('starts with CORS and allows a plain retry', () => {
    expect(photoCrossOrigin()).toBe('anonymous')
    expect(retryPhotoWithoutCors()).toBe(true)
  })

  it('once CORS has worked, failures are not retried', () => {
    corsPhotoLoaded()
    expect(retryPhotoWithoutCors()).toBe(false)
    plainRetryLoaded() // a retry already in flight can't flip it back
    expect(photoCrossOrigin()).toBe('anonymous')
  })

  it('once a plain retry has worked, new photos load plain straight away', () => {
    plainRetryLoaded()
    expect(photoCrossOrigin()).toBeUndefined()
    corsPhotoLoaded() // a CORS load already in flight doesn't flip it back
    expect(photoCrossOrigin()).toBeUndefined()
  })

  it('in a long-open tab, CORS failures in a row go back to allowing a plain retry', () => {
    corsPhotoLoaded()
    for (let i = 1; i < CORS_FAILURES_BEFORE_RECHECK; i++) corsPhotoFailed()
    expect(retryPhotoWithoutCors()).toBe(false) // a couple of real failures (404s) aren't retried
    corsPhotoLoaded() // a success in between resets the count
    for (let i = 1; i < CORS_FAILURES_BEFORE_RECHECK; i++) corsPhotoFailed()
    expect(retryPhotoWithoutCors()).toBe(false)
    corsPhotoFailed()
    expect(retryPhotoWithoutCors()).toBe(true) // the host may have dropped CORS: retry plain again
  })

  it('a single passing failure turns CORS (and sorting) off for 10 minutes, not for good', () => {
    plainRetryLoaded()
    vi.mocked(Date.now).mockReturnValue(1_000_000 + PLAIN_FOR_MS - 1)
    expect(photoCrossOrigin()).toBeUndefined()
    vi.mocked(Date.now).mockReturnValue(1_000_000 + PLAIN_FOR_MS + 1)
    expect(photoCrossOrigin()).toBe('anonymous')
    corsPhotoLoaded()
    expect(retryPhotoWithoutCors()).toBe(false) // CORS works again: back to normal
  })
})

describe('photo retry URLs', () => {
  it('each timed retry gets its own URL, so no earlier retry’s cached redirect is reused', async () => {
    const { newRetryToken, photoRetryURL } = await import('./google')
    const base = 'https://x.supabase.co/functions/v1/google/places/photo?name=places%2Fp%2Fphotos%2Fq&maxWidth=400'
    expect(photoRetryURL(base, '')).toBe(base)
    // Unique by construction (a per-page prefix and a counter), not by chance.
    const tokens = Array.from({ length: 10_000 }, () => newRetryToken())
    expect(new Set(tokens).size).toBe(tokens.length)
    expect(photoRetryURL(base, tokens[0])).toMatch(/&retry=[0-9a-z]{13,}$/)
  })
})
