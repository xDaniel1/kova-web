import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLAIN_FOR_MS, corsPhotoLoaded, photoCrossOrigin, plainRetryLoaded, resetPhotoMode, retryPhotoWithoutCors } from './photoMode'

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
