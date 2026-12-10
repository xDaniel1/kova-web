import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CAMERA_KEY, FIRST_VISIT, LEGACY_CAMERA_KEY, initialCamera, parseCamera, rememberCamera } from './camera'

describe('last map area', () => {
  it('accepts western, Alaskan and Hawaiian map positions', () => {
    for (const point of [{ latitude: 64.8, longitude: -147.7, zoom: 12 }, { latitude: 21.3, longitude: -157.8, zoom: 14 }, { latitude: 34, longitude: -118.2, zoom: 10 }]) {
      expect(parseCamera(JSON.stringify(point))).toEqual(point)
    }
  })
  it('rejects corrupt or unsafe saved positions', () => {
    for (const raw of [null, '{', 'null', '{}', '{"latitude":91,"longitude":0,"zoom":10}', '{"latitude":20,"longitude":-155,"zoom":100}', '{"latitude":"21","longitude":-155,"zoom":10}']) expect(parseCamera(raw)).toBeNull()
  })
  it('starts new users on a city they can explore, not the whole world', () => {
    expect(FIRST_VISIT.zoom).toBeGreaterThanOrEqual(11)
    expect(parseCamera(JSON.stringify(FIRST_VISIT))).toEqual(FIRST_VISIT)
  })
})

describe('signed-out map position', () => {
  let storage: Map<string, string>
  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    })
  })
  it('never reads the old shared key (it may hold a previous account’s location) and deletes it', () => {
    storage.set(LEGACY_CAMERA_KEY, JSON.stringify({ latitude: 47.61, longitude: -122.33, zoom: 15 }))
    expect(initialCamera(null)).toEqual(FIRST_VISIT)
    expect(storage.has(LEGACY_CAMERA_KEY)).toBe(false)
  })
  it('guest and account positions are kept apart', () => {
    rememberCamera({ latitude: 21.3, longitude: -157.8, zoom: 14 }, 'user-a')
    expect(initialCamera(null)).toEqual(FIRST_VISIT)
    rememberCamera({ latitude: 34, longitude: -118.2, zoom: 10 }, null)
    expect(JSON.parse(storage.get(CAMERA_KEY)!)).toMatchObject({ latitude: 34 })
    expect(initialCamera('user-a')).toMatchObject({ latitude: 21.3 })
  })
})
