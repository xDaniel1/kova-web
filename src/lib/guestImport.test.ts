import { describe, expect, it } from 'vitest'
import { defaultColorHexes, isDefaultColor } from './categoryTint'
import { conflictMessage, conflicting, entryKeys, leftOnDevice, takingGuestDetails, withoutSetAside } from './guestImport'
import { customColorHex, fillingDetails, holdsDetails, kept } from './placeIdentity'
import { mergeImport, type Snapshot } from './sync'
import type { FavoritePlace, RecentSearch } from './types'

// Mirrors iOS Build 85 round 14 (integration/build-85 at c8981061): SecurityHardeningTests
// testADefaultTintIsNoColourOfItsOwn and testAConflictingGuestCopyCanTakeEitherVersion.

const T = '2026-12-01T00:00:00.000Z'
const snap = (favorites: FavoritePlace[], recents: RecentSearch[] = []): Snapshot => ({ favorites, recents, updatedAt: T })
const place = (id: string, title: string, subtitle: string, latitude: number, longitude: number, extra: Partial<FavoritePlace> = {}): FavoritePlace =>
  ({ id, title, subtitle, latitude, longitude, ...extra })

/** A guest import as App.importGuestPlaces runs it: merged, then only what the account holds leaves. */
function importing(account: FavoritePlace[], guest: Snapshot) {
  const merged = mergeImport(snap(account), guest)
  const cleared = kept(guest, merged.favorites, merged.recents)
  return { merged, cleared, left: leftOnDevice(guest, cleared), conflict: conflicting(guest.favorites, merged.favorites) }
}

describe('a partial guest import', () => {
  const account = [place('A', 'Joe’s Coffee', 'Coffee shop', 40.7002, -73.9, { customTitle: 'Work coffee' })]
  const guestCafe = place('G', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9, { customTitle: 'Mom’s coffee' })
  const guestPark = place('P', 'Central Park', 'New York', 40.78, -73.96)
  const guest = snap([guestCafe, guestPark])

  it('counts what stayed on this device and doesn’t offer it again this session', () => {
    const { cleared, left } = importing(account, guest)
    expect(cleared.favorites).toEqual([guestPark])
    expect(left.favorites).toEqual([guestCafe])
    expect(left.favorites.length + left.recents.length).toBe(1) // "Added. 1 kept on this device."
    const setAside = new Set(entryKeys(left))
    // What the guest copy holds after clearImportable: the kept entry only. The banner stays away.
    expect(withoutSetAside(snap([guestCafe]), setAside)).toBeNull()
    // A place saved since is offered, and so is the kept one once it changes.
    const saved = { ...guestPark, id: 'N', title: 'Bryant Park' }
    expect(withoutSetAside(snap([guestCafe, saved]), setAside)?.favorites).toEqual([saved])
    const renamed = { ...guestCafe, customTitle: 'Mom’s café' }
    expect(withoutSetAside(snap([renamed]), setAside)?.favorites).toEqual([renamed])
    expect(withoutSetAside(guest, new Set())).toEqual(guest)
    expect(withoutSetAside(null, setAside)).toBeNull()
  })

  it('asks only about places the account holds another way', () => {
    const renamedAddress = place('R', '100 Main Street', '', 40.75, -73.98, { isAddress: true, address: null })
    const accountAddress = place('S', '100 Main St', '', 40.75, -73.98, { isAddress: true, address: null })
    const { left, conflict } = importing([...account, accountAddress], snap([guestCafe, guestPark, renamedAddress]))
    // The renamed address stays too, but the account has no copy of it by the strict rule.
    expect(left.favorites.map((f) => f.id)).toEqual(['G', 'R'])
    expect(conflict).toEqual({ favorites: [guestCafe], renamed: true })
    expect(conflictMessage(conflict!)).toBe('1 favorite is already in your account under another name.')
    // An emoji the account lacks: the import gave it, no question.
    expect(importing(account, snap([{ ...guestCafe, customTitle: null, emoji: '☕' }])).conflict).toBeNull()
    // A colour someone picked: asked, "with another pin".
    const colour = importing([{ ...account[0], customTitle: null, colorHex: '#00FF00' }], snap([{ ...guestCafe, customTitle: null, colorHex: '#123456' }]))
    expect(colour.conflict?.renamed).toBe(false)
    expect(conflictMessage({ ...colour.conflict!, favorites: [guestCafe, guestCafe] })).toBe('2 favorites are already in your account with another pin.')
  })

  it('"Use this browser’s version" gives the account’s copy the guest’s details; then the guest copy leaves', () => {
    const guestCopy = place('G', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9, { customTitle: 'Mom’s coffee', emoji: '☕️' })
    const accountCopy = place('A', 'Joe’s Coffee', 'Coffee shop', 40.7002, -73.9, { customTitle: 'Work coffee', emoji: '🍩', colorHex: '#FF0000', role: 'work' })
    const other = place('O', 'Gym', 'Oak St', 40.75, -73.9)
    expect(conflicting([guestCopy], [other, accountCopy])?.favorites).toEqual([guestCopy])
    expect(conflicting([guestCopy], [other])).toBeNull()
    const taken = takingGuestDetails([other, accountCopy], [guestCopy])
    expect(taken.map((f) => f.id)).toEqual(['O', 'A'])
    expect(taken[1]).toEqual({ ...accountCopy, customTitle: 'Mom’s coffee', emoji: '☕️' })
    expect(taken[0]).toBe(other)
    expect(kept(snap([guestCopy]), taken, []).favorites).toEqual([guestCopy])
    expect(conflicting([guestCopy], taken)).toBeNull()
    expect(takingGuestDetails(taken, [guestCopy])).toEqual(taken)
    // A default tint isn't taken as a colour.
    const brown = [...defaultColorHexes('Joe’s Coffee')][0]
    expect(takingGuestDetails([accountCopy], [{ ...guestCopy, colorHex: brown }])[0].colorHex).toBe('#FF0000')
  })

  it('"Keep account version" leaves the account’s copy as it is', () => {
    const { merged, conflict } = importing(account, guest)
    expect(merged.favorites.find((f) => f.id === 'A')?.customTitle).toBe('Work coffee')
    expect(conflict?.favorites).toEqual([guestCafe])
  })
})

describe('a default tint is no colour of its own (iOS customColorHex)', () => {
  it('knows each title’s light and dark default, each with normal and high contrast, as UIKit resolves them', () => {
    expect(defaultColorHexes('Joe’s Coffee')).toEqual(new Set(['#AC7F5E', '#B78A66', '#956D51', '#DBA679'])) // .brown
    expect(defaultColorHexes('Home')).toEqual(new Set(['#52BDED']))
    expect(defaultColorHexes('  Office ')).toEqual(new Set(['#0088FF', '#0091FF', '#1E6EF4', '#5CB8FF'])) // whole title: .blue
    expect(defaultColorHexes('Home Depot')).toEqual(new Set(['#E84769'])) // no rule: Apple's pink pin
    expect(defaultColorHexes('Planet Fitness')).toEqual(new Set(['#FF2D55', '#FF375F', '#E7124D', '#FF8AC4']))
    expect(defaultColorHexes('BP Station')).toEqual(new Set(['#0088FF', '#0091FF', '#1E6EF4', '#5CB8FF'])) // "bp " with its space
    expect(defaultColorHexes('Chase Bank')).toEqual(new Set(['#34C759', '#30D158', '#008932', '#4AD968']))
    expect(isDefaultColor('b78a66', 'Joe’s Coffee')).toBe(true)
    expect(isDefaultColor('#B78A66#', 'Joe’s Coffee')).toBe(true)
    expect(isDefaultColor('#B78A66', 'Gym')).toBe(false)
  })

  it('knows every tint’s Increase Contrast hexes; Home and the pin don’t change', () => {
    const tints: [title: string, highContrastLight: string, highContrastDark: string][] = [
      ['Gym', '#E7124D', '#FF8AC4'], ['Pizza Place', '#C55300', '#FFA056'], ['Joe’s Coffee', '#956D51', '#DBA679'],
      ['Work', '#1E6EF4', '#5CB8FF'], ['Grand Hotel', '#B02FC2', '#EA8DFF'], ['City Hospital', '#E9152D', '#FF6165'],
      ['Central Park', '#008932', '#4AD968'], ['Trader Joe’s', '#A16A00', '#FEDF43'], ['JFK Airport', '#007EAE', '#6DD9FF'],
      ['Movie Theater', '#564ADE', '#A7AAFF'],
    ]
    for (const [title, light, dark] of tints) {
      expect(defaultColorHexes(title).size).toBe(4)
      expect(isDefaultColor(light, title)).toBe(true)
      expect(isDefaultColor(dark.toLowerCase(), title)).toBe(true)
    }
    expect(defaultColorHexes('Home')).toEqual(new Set(['#52BDED']))
    expect(defaultColorHexes('Somewhere')).toEqual(new Set(['#E84769']))
  })

  it('reads whole titles trimmed as Swift trims them', () => {
    expect(defaultColorHexes('home\u0085')).toEqual(new Set(['#52BDED'])) // NEL is whitespace to Swift
    expect(defaultColorHexes('\uFEFFhome')).toEqual(new Set(['#E84769'])) // the BOM isn't: no rule
    expect(defaultColorHexes('\u2028Work\u3000')).toEqual(new Set(['#0088FF', '#0091FF', '#1E6EF4', '#5CB8FF']))
  })

  it('stops a light and a dark default from conflicting, and is never filled in', () => {
    const [light, dark] = [...defaultColorHexes('Joe’s Coffee')].slice(0, 2)
    const guestCopy = place('G', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9, { colorHex: light })
    const account = place('A', 'Joe’s Coffee', 'Coffee shop', 40.7002, -73.9, { colorHex: dark })
    expect(customColorHex(guestCopy)).toBeNull()
    expect(customColorHex(account)).toBeNull()
    expect(holdsDetails(account, guestCopy)).toBe(true)
    expect(kept(snap([guestCopy]), [account], []).favorites).toEqual([guestCopy])
    expect(conflicting([guestCopy], [account])).toBeNull()
    expect(customColorHex({ ...guestCopy, colorHex: dark.toLowerCase() })).toBeNull()
    const noColour = { ...account, colorHex: null }
    expect(holdsDetails(noColour, guestCopy)).toBe(true)
    expect(fillingDetails(noColour, guestCopy).colorHex).toBeNull()
    // A colour someone picked still counts.
    const picked = { ...guestCopy, colorHex: '#00FF00' }
    expect(customColorHex(picked)).toBe('#00FF00')
    expect(holdsDetails(account, picked)).toBe(false)
    expect(fillingDetails(noColour, picked).colorHex).toBe('#00FF00')
    // Another title's default is a real colour: brown is no default for a gym.
    expect(customColorHex(place('Y', 'Gym', 'Oak St', 40.7, -73.9, { colorHex: light }))).toBe(light)
  })

  it('a high-contrast default saved on an iPhone with Increase Contrast is no colour either', () => {
    const highContrast = '#956D51' // .brown, light with high contrast
    const guestCopy = place('G', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9, { colorHex: highContrast })
    const account = place('A', 'Joe’s Coffee', 'Coffee shop', 40.7002, -73.9, { colorHex: '#B78A66' })
    const noColour = { ...account, colorHex: null }
    expect(isDefaultColor(highContrast, 'Joe’s Coffee')).toBe(true)
    expect(customColorHex(guestCopy)).toBeNull()
    expect(customColorHex({ ...account, colorHex: '#dba679' })).toBeNull()
    // holdsDetails, kept and conflicting: a default on either side is no colour to hold or lose.
    expect(holdsDetails(account, guestCopy)).toBe(true)
    expect(holdsDetails(noColour, guestCopy)).toBe(true)
    expect(holdsDetails(guestCopy, account)).toBe(true)
    expect(kept(snap([guestCopy]), [account], []).favorites).toEqual([guestCopy])
    expect(kept(snap([guestCopy]), [noColour], []).favorites).toEqual([guestCopy])
    expect(conflicting([guestCopy], [account])).toBeNull()
    expect(conflicting([guestCopy], [{ ...account, colorHex: '#FF0000' }])).toBeNull()
    // fillingDetails, the import and "Use this browser’s version" never give it as a colour.
    expect(fillingDetails(noColour, guestCopy).colorHex).toBeNull()
    expect(takingGuestDetails([noColour], [guestCopy])[0].colorHex).toBeNull()
    expect(takingGuestDetails([{ ...account, colorHex: '#FF0000' }], [guestCopy])[0].colorHex).toBe('#FF0000')
    const { merged, cleared, conflict } = importing([noColour], snap([guestCopy]))
    expect(merged.favorites.map((f) => f.colorHex ?? null)).toEqual([null])
    expect(cleared.favorites).toEqual([guestCopy])
    expect(conflict).toBeNull()
    // On a gym it is a colour someone picked.
    expect(customColorHex(place('Y', 'Gym', 'Oak St', 40.7, -73.9, { colorHex: highContrast }))).toBe(highContrast)
  })
})
