import { describe, expect, it } from 'vitest'
import { categoryIcon, defaultColorHexes, defaultSymbol, defaultTint, isDefaultColor, parsedHex, tint, tintVars } from './categoryTint'
import { conflictMessage, conflicting, entryKeys, leftOnDevice, passAnswers, takingDetailsAtSameSpot, takingGuestDetails, withoutSetAside, type PendingRemoval } from './guestImport'
import { customColorHex, fillingDetails, holdsAtSameSpot, holdsDetails, identityOf, isSameAddressSpot, kept, mergingFavorites } from './placeIdentity'
import { mergeImport, type Snapshot } from './sync'
import { savedColorHex } from './favorites'
import { displayTitle, type FavoritePlace, type RecentSearch } from './types'

// Mirrors iOS Build 85 round 14 (integration/build-85 at c8981061): SecurityHardeningTests
// testADefaultTintIsNoColourOfItsOwn and testAConflictingGuestCopyCanTakeEitherVersion; and round 15
// (0cbad91f): testTheEditSheetSavesThePickedColourExactly, testAFavoriteIsDrawnAndEditedInOneTint,
// testARenamedAddressAtTheSameSpotIsImportedOnce, AccountIsolationTests
// testARenamedAddressAtOneSpotEndsWithEitherChoice, and the extended testADefaultTintIsNoColourOfItsOwn.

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
    // The renamed address stays too, and is asked about with the cafe (iOS round 15), not offered
    // again at every sign-in.
    expect(left.favorites.map((f) => f.id)).toEqual(['G', 'R'])
    expect(conflict).toEqual({ favorites: [guestCafe, renamedAddress], renamed: true })
    expect(conflictMessage(conflict!)).toBe('2 favorites are already in your account under another name.')
    expect(importing([accountAddress], snap([renamedAddress])).conflict).toEqual({ favorites: [renamedAddress], renamed: true })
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

describe('iOS round 15: a favorite is drawn and edited in one tint', () => {
  const BROWN = ['#AC7F5E', '#B78A66', '#956D51', '#DBA679'] // light, dark, light HC, dark HC
  const PINK = ['#FF2D55', '#FF375F', '#E7124D', '#FF8AC4']
  const BLUE = ['#0088FF', '#0091FF', '#1E6EF4', '#5CB8FF']

  it('the editor saves exactly the colour picked, and an untouched one keeps the colour it had (testTheEditSheetSavesThePickedColourExactly)', () => {
    const plain = place('C', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9)
    expect(savedColorHex(null, plain)).toBeNull() // untouched: still none
    for (const hex of defaultColorHexes('Joe’s Coffee')) expect(savedColorHex(hex, plain)).toBe(hex) // a default picked is still picked
    expect(savedColorHex('#00FF00', plain)).toBe('#00FF00')
    expect(savedColorHex(null, { ...plain, colorHex: '#123456' })).toBe('#123456')
    // An untouched Work favorite drawn brown stays brown.
    const work = { ...plain, role: 'work' as const, colorHex: [...defaultColorHexes('Joe’s Coffee')][0] }
    expect(savedColorHex(null, work)).toBe(work.colorHex)
    expect(tint(work)[0]).toBe(work.colorHex)
    // Only the merge reads it as no colour.
    expect(customColorHex(work)).toBeNull()
  })

  it('its own colour, else blue for Home and Work, else the shown name’s default (testAFavoriteIsDrawnAndEditedInOneTint)', () => {
    const cafe = place('C', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9)
    expect(tint(cafe)).toEqual(BROWN)
    expect(defaultSymbol(cafe)).toBe('local_cafe')
    const gym = { ...cafe, customTitle: 'Gym' }
    expect(tint(gym)).toEqual(PINK) // the shown name's default
    expect(defaultSymbol(gym)).toBe('fitness_center')
    expect(tint({ ...gym, customTitle: '' })).toEqual(BROWN) // an empty custom name shows the title
    const work = { ...gym, role: 'work' as const }
    expect(tint(work)).toEqual(BLUE) // Home and Work are blue
    expect(defaultSymbol(work)).toBe('work')
    expect(tint({ ...gym, role: 'home' as const })).toEqual(BLUE) // not Home's own label tint
    expect(defaultSymbol({ ...gym, role: 'home' as const })).toBe('home')
    expect(tint(place('H', 'Home', '', 40.7, -73.9))).toEqual(['#52BDED', '#52BDED', '#52BDED', '#52BDED']) // the title, no role
    expect(defaultTint({ ...work, colorHex: '#00FF00' })).toEqual(BLUE)
    expect(tint({ ...work, colorHex: '#00FF00' })).toEqual(['#00FF00', '#00FF00', '#00FF00', '#00FF00']) // its own wins
    expect(tint({ ...work, colorHex: '00ff00' })[0]).toBe('#00FF00')
    expect(tint({ ...work, colorHex: 'not a colour' })).toEqual(BLUE) // unreadable: the default, as Color(hex:) gives nil
    expect(defaultSymbol(place('S', '77 Varet St', '', 40.7, -73.9))).toBe('location_on') // Apple's pin
    expect(tint(place('S', '77 Varet St', '', 40.7, -73.9))).toEqual(['#E84769', '#E84769', '#E84769', '#E84769'])
    expect(displayTitle({ title: 'Joe’s Coffee', customTitle: ' ' })).toBe(' ') // not trimmed, as on iOS
    expect(tintVars(BROWN as unknown as readonly [string, string, string, string])).toEqual({
      '--tint': '#AC7F5E', '--tint-dark': '#B78A66', '--tint-hc': '#956D51', '--tint-hc-dark': '#DBA679',
    })
  })

  it('reads a stored colour as iOS Color(hex:) does', () => {
    expect(parsedHex('#00ff00')).toBe('#00FF00')
    expect(parsedHex('##00FF00#')).toBe('#00FF00')
    expect(parsedHex('#12345')).toBeNull()
    expect(parsedHex('#1234567')).toBeNull()
    expect(parsedHex('#GG0000')).toBeNull()
    expect(parsedHex('+12345')).toBe('#012345') // UInt32(_:radix:) takes a sign
    expect(parsedHex('-00000')).toBe('#000000')
    expect(parsedHex('-00001')).toBeNull()
    expect(parsedHex('')).toBeNull()
    expect(parsedHex(null)).toBeNull()
    expect(parsedHex(undefined)).toBeNull()
  })

  it('knows every tint in light, dark, and each at increased contrast, in that order (extended testADefaultTintIsNoColourOfItsOwn)', () => {
    // [title, light, light HC, dark, dark HC], as UIKit resolves them on the iOS 27.2 SDK.
    const table: [string, string, string, string, string][] = [
      ['Work', '#0088FF', '#1E6EF4', '#0091FF', '#5CB8FF'],
      ['Joe’s Coffee', '#AC7F5E', '#956D51', '#B78A66', '#DBA679'],
      ['Gym', '#FF2D55', '#E7124D', '#FF375F', '#FF8AC4'],
      ['Pizza Place', '#FF8D28', '#C55300', '#FF9230', '#FFA056'],
      ['Grand Hotel', '#CB30E0', '#B02FC2', '#DB34F2', '#EA8DFF'],
      ['City Hospital', '#FF383C', '#E9152D', '#FF4245', '#FF6165'],
      ['Central Park', '#34C759', '#008932', '#30D158', '#4AD968'],
      ['Trader Joe’s', '#FFCC00', '#A16A00', '#FFD600', '#FEDF43'],
      ['JFK Airport', '#00C0E8', '#007EAE', '#3CD3FE', '#6DD9FF'],
      ['Movie Theater', '#6155F5', '#564ADE', '#6D7CFF', '#A7AAFF'],
      ['Home', '#52BDED', '#52BDED', '#52BDED', '#52BDED'],
      ['Somewhere', '#E84769', '#E84769', '#E84769', '#E84769'],
    ]
    for (const [title, light, lightHC, dark, darkHC] of table) {
      expect(categoryIcon(title).tint).toEqual([light, dark, lightHC, darkHC])
      expect(defaultColorHexes(title)).toEqual(new Set([light, lightHC, dark, darkHC]))
    }
    // Brown at normal and Increase Contrast, light and dark: each saved is no colour of its own.
    const coffee = defaultColorHexes('Joe’s Coffee')
    expect(coffee.size).toBe(4)
    for (const hex of coffee) expect(customColorHex(place('C', 'Joe’s Coffee', 'Coffee shop', 40.7, -73.9, { colorHex: hex }))).toBeNull()
  })
})

describe('iOS round 15: an address renamed at one spot', () => {
  const full = '100 Main St, Springfield, IL 62701'
  const a1 = place('A1', '100 Main St', '', 40.75360, -73.98380, { isAddress: true, address: full })
  const a2 = place('A2', '100 Main Street', '', 40.75362, -73.98381, { isAddress: true, address: full })

  it('is imported once, asked about, and taken under the guest copy’s name (testARenamedAddressAtTheSameSpotIsImportedOnce)', () => {
    expect(isSameAddressSpot(identityOf(a1), identityOf(a2))).toBe(true)
    expect(mergingFavorites([a1], [a2]).map((f) => f.id)).toEqual(['A1'])
    expect(kept(snap([a2]), [a1], []).favorites).toEqual([]) // a renamed copy is not this exact place
    // Left on the guest list, it's offered as a choice rather than at every sign-in.
    expect(conflicting([a2], [a1])).toEqual({ favorites: [a2], renamed: true })
    // "Use this browser's version": the account's copy is shown under the guest copy's name, after
    // which it holds it and the guest copy comes off.
    const taken = takingGuestDetails([a1], [a2])
    expect(taken.map((f) => f.id)).toEqual(['A1']) // nothing added or removed
    expect(taken[0].title).toBe('100 Main St')
    expect(displayTitle(taken[0])).toBe('100 Main Street')
    expect(holdsAtSameSpot(taken[0], a2)).toBe(true)
    expect(holdsAtSameSpot(a1, a2)).toBe(false)
    expect(kept(snap([a2]), taken, []).favorites).toEqual([a2])
    expect(conflicting([a2], taken)).toBeNull()
    expect(takingGuestDetails(taken, [a2])).toEqual(taken) // a second time changes nothing
    // The guest copy's own custom name is the one taken, with its emoji.
    const named = { ...a2, customTitle: 'Office', emoji: '🏢' }
    expect(takingDetailsAtSameSpot(a1, named)).toEqual({ ...a1, customTitle: 'Office', emoji: '🏢' })
    // The same shown name already: only the details it lacks.
    expect(takingDetailsAtSameSpot({ ...a1, customTitle: '100 Main Street' }, a2)).toEqual({ ...a1, customTitle: '100 Main Street' })
    // Full addresses that disagree are two buildings, even at one spot.
    const corner = place('C', '100 Main Street', '', 40.75362, -73.98381, { isAddress: true, address: '2 Oak Ave, Springfield, IL 62701' })
    expect(mergingFavorites([a1], [corner]).map((f) => f.id)).toEqual(['A1', 'C'])
    expect(conflicting([corner], [a1])).toBeNull()
    expect(takingGuestDetails([a1], [corner])).toEqual([a1])

    const f1 = place('F1', 'Bryant Park', 'New York, NY', 40.75360, -73.98380)
    const f2 = place('F2', 'Bryant Park Grill', '25 W 40th St', 40.75362, -73.98381)
    expect(mergingFavorites([f1], [f2]).map((f) => f.id)).toEqual(['F1', 'F2'])
    expect(kept(snap([f2]), [f1, f2], []).favorites).toEqual([f2])
    expect(conflicting([f2], [f1])).toBeNull() // two businesses are never a choice
    expect(takingGuestDetails([f1], [f2])).toEqual([f1]) // nor given each other's details
  })

  it('ends with either choice (testARenamedAddressAtOneSpotEndsWithEitherChoice)', () => {
    const guestHome = { ...a2, emoji: '🏡' }
    for (const useGuest of [true, false]) {
      // The import, as App.importGuestPlaces runs it.
      const { merged, left, conflict } = importing([a1], snap([guestHome]))
      expect(merged.favorites.map((f) => f.id)).toEqual(['A1']) // skipped, not added twice
      expect(conflict).toEqual({ favorites: [guestHome], renamed: true })
      expect(conflictMessage(conflict!)).toBe('1 favorite is already in your account under another name.')
      // The choice, as App.resolveConflict runs it.
      let account = merged.favorites
      let leaving = conflict!.favorites
      if (useGuest) {
        account = takingGuestDetails(account, conflict!.favorites)
        leaving = kept({ favorites: conflict!.favorites, recents: [] }, account, []).favorites
        expect(account.map((f) => f.id)).toEqual(['A1']) // nothing added
        expect(account.map(displayTitle)).toEqual(['100 Main Street'])
        expect(account.map((f) => f.emoji)).toEqual(['🏡'])
      } else {
        expect(account).toEqual([a1]) // the account's copy is unchanged
      }
      // Either way the guest copy comes off, and nothing is offered at the next sign-in.
      const guestAfter = leftOnDevice(left, { favorites: leaving, recents: [] })
      expect(guestAfter.favorites).toEqual([])
      expect(withoutSetAside(guestAfter, new Set())).toBeNull()
      expect(conflicting(left.favorites, account)).toEqual(useGuest ? null : { favorites: [guestHome], renamed: true })
    }
  })
})

describe('iOS round 15: a guest removal is answered only by a pass that read the lists after it', () => {
  it('checks the read count, the account, and that it is still the removal waiting', () => {
    const pending: PendingRemoval = { accountID: 'u', afterRead: 7 }
    expect(passAnswers(pending, pending, 'u', { read: 8 })).toBe(true)
    expect(passAnswers(pending, pending, 'u', { read: 7 })).toBe(false) // read before the change was stored
    expect(passAnswers(pending, pending, 'u', null)).toBe(false) // the pass failed
    expect(passAnswers(pending, pending, 'v', { read: 8 })).toBe(false) // another account now
    expect(passAnswers(pending, null, 'u', { read: 8 })).toBe(false) // cleared by an account change or sign-out
    expect(passAnswers(pending, { accountID: 'u', afterRead: 7 }, 'u', { read: 8 })).toBe(false) // a later removal replaced it
  })
})
