import { beforeEach, describe, expect, it } from 'vitest'
import { corsPhotoLoaded, photoCrossOrigin, plainRetryLoaded, resetPhotoMode, retryPhotoWithoutCors } from './photoMode'

describe('session photo mode', () => {
  beforeEach(resetPhotoMode)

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
})
