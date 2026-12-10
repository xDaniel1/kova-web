import { swiftTrim } from './format'
import { displayTitle, type FavoritePlace } from './types'

// A favorite's default tint, as iOS picks it from its title (Waypoint/Models/PlaceCategoryIcon.swift
// `icon(for:)`, `defaultColorHexes(for:)`, `isDefaultColor(_:for:)`, integration/build-85 at
// c8981061). iOS's edit sheet used to save that default whenever it was saved, and a system colour
// resolves to one hex in light mode, another in dark, and two more under Increase Contrast, so two
// copies of one untouched favorite could hold two "colours" nobody picked. Both apps treat a stored
// colour that is only its title's default, in any of those appearances, as no colour
// (placeIdentity.customColorHex).
//
// The hexes are UIKit's own (`UIColor.resolvedColor(with:)` for light and dark, each with
// `accessibilityContrast` normal and high, then `hexString`), measured on the current SDK (Mac
// Catalyst, iOS SDK 27.2): keep them in step with iOS.
//
// Each rule's glyph comes too, and with it the look a favorite is drawn with everywhere (iOS round
// 15, 0cbad91f: `FavoritePlace.defaultSymbol`, `defaultTint`, `tint`): Saved, the search card, the
// map and the editor share it, so a favorite looks the same in each.

/** One tint as `#RRGGBB` in each appearance: light, dark, and each at increased contrast. */
export type Tint = readonly [light: string, dark: string, highContrastLight: string, highContrastDark: string]
const PINK: Tint = ['#FF2D55', '#FF375F', '#E7124D', '#FF8AC4']
const ORANGE: Tint = ['#FF8D28', '#FF9230', '#C55300', '#FFA056']
const BROWN: Tint = ['#AC7F5E', '#B78A66', '#956D51', '#DBA679']
const BLUE: Tint = ['#0088FF', '#0091FF', '#1E6EF4', '#5CB8FF']
const PURPLE: Tint = ['#CB30E0', '#DB34F2', '#B02FC2', '#EA8DFF']
const RED: Tint = ['#FF383C', '#FF4245', '#E9152D', '#FF6165']
const GREEN: Tint = ['#34C759', '#30D158', '#008932', '#4AD968']
const YELLOW: Tint = ['#FFCC00', '#FFD600', '#A16A00', '#FEDF43']
const CYAN: Tint = ['#00C0E8', '#3CD3FE', '#007EAE', '#6DD9FF']
const INDIGO: Tint = ['#6155F5', '#6D7CFF', '#564ADE', '#A7AAFF']
/** Color(red: 0.32, green: 0.74, blue: 0.93): one hex in every appearance. */
const HOME: Tint = ['#52BDED', '#52BDED', '#52BDED', '#52BDED']
/** Apple's pink for an unmatched favorite, Color(red: 0.91, green: 0.28, blue: 0.41): one hex in
 *  every appearance. */
const PIN: Tint = ['#E84769', '#E84769', '#E84769', '#E84769']

/** The Material Symbol each of iOS's SF Symbols is drawn as here (`house.fill`, `fork.knife`, ...). */
const CATEGORY_ICON = {
  'home': 'home',
  'work': 'work',
  'school': 'school',
  'fitness': 'fitness_center',
  'food': 'restaurant',
  'coffee': 'local_cafe',
  'fuel': 'local_gas_station',
  'lodging': 'hotel',
  'medical': 'local_pharmacy',
  'bank': 'local_atm',
  'park': 'park',
  'grocery': 'local_grocery_store',
  'airport': 'flight_takeoff',
  'bar': 'local_bar',
  'movie': 'movie',
  'pin': 'location_on',
} as const
type Category = keyof typeof CATEGORY_ICON

/** Whole titles, trimmed (as Swift trims, `swiftTrim`) and lowercased ("Home Depot" isn't home). */
const LABELS: [titles: string[], icon: Category, tint: Tint][] = [
  [['home', 'my home', 'house'], 'home', HOME],
  [['work', 'my work', 'office'], 'work', BLUE],
  [['school', 'my school'], 'school', BROWN],
  [['gym', 'my gym'], 'fitness', PINK],
]

/** Keywords anywhere in the lowercased title, first rule first. Some carry a trailing space. */
const KEYWORDS: [keywords: string[], icon: Category, tint: Tint][] = [
  [['gym', 'fitness', 'yoga'], 'fitness', PINK],
  [['mcdonald', 'burger', 'wendy', 'kfc', 'taco bell', 'chick-fil-a', 'pizza', 'restaurant',
    'grill', 'kitchen', 'diner', 'bbq', 'sushi', 'chipotle', 'subway', 'deli'], 'food', ORANGE],
  [['starbucks', 'coffee', 'cafe', 'café', 'espresso', 'dunkin'], 'coffee', BROWN],
  [['shell', 'chevron', 'exxon', 'mobil', 'bp ', 'gas station', '76 ', 'arco'], 'fuel', BLUE],
  [['hotel', 'inn', 'motel', 'resort', 'suites'], 'lodging', PURPLE],
  [['hospital', 'medical', 'clinic', 'urgent care', 'pharmacy', 'cvs', 'walgreens'], 'medical', RED],
  [['bank', 'credit union', 'atm', 'chase', 'wells fargo'], 'bank', GREEN],
  [['school', 'university', 'college', 'academy', 'campus', 'ccny', 'cuny', 'nyu', 'suny'], 'school', BROWN],
  [['park', 'playground', 'trail', 'garden'], 'park', GREEN],
  [['grocery', 'market', 'supermarket', 'walmart', 'target', 'costco', 'trader joe', 'whole foods'], 'grocery', YELLOW],
  [['airport'], 'airport', CYAN],
  [['bar', 'pub', 'lounge', 'brewery', 'tavern'], 'bar', PURPLE],
  [['theater', 'theatre', 'cinema', 'movie'], 'movie', INDIGO],
]

/** `text`'s glyph (a Material Symbol) and tint, as iOS `PlaceCategoryIcon.icon(for:)` picks them:
 *  a whole label first, then the first keyword rule, else Apple's pink pin. */
export function categoryIcon(text: string): { icon: string; tint: Tint } {
  const lowercased = text.normalize('NFC').toLowerCase()
  const trimmed = swiftTrim(lowercased)
  const [, category, tint] = LABELS.find(([titles]) => titles.includes(trimmed))
    ?? KEYWORDS.find(([keywords]) => keywords.some((k) => lowercased.includes(k)))
    ?? [[], 'pin', PIN]
  return { icon: CATEGORY_ICON[category], tint }
}

/** `title`'s default tint as `#RRGGBB`, in light and dark mode, each with normal and high contrast
 *  (iOS `defaultColorHexes`). Cached per title; the set is shared, so never change it. */
export function defaultColorHexes(title: string): ReadonlySet<string> {
  const cached = defaultColorHexCache.get(title)
  if (cached) return cached
  const hexes: ReadonlySet<string> = new Set(categoryIcon(title).tint)
  // A favorite list's titles: small, but never let it grow without bound.
  if (defaultColorHexCache.size >= 512) defaultColorHexCache.clear()
  defaultColorHexCache.set(title, hexes)
  return hexes
}

/** `defaultColorHexes` answers by title (iOS round 16 `defaultColorHexCache`): the guest import's
 *  `kept` and `conflicting` ask it for every pair of favorites. */
const defaultColorHexCache = new Map<string, ReadonlySet<string>>()

/** Whether `hex` is only `title`'s default tint in any appearance (iOS `isDefaultColor`): a
 *  leading or trailing "#" and the letter case don't matter. */
export function isDefaultColor(hex: string, title: string): boolean {
  return defaultColorHexes(title).has('#' + hex.replace(/^#+|#+$/g, '').toUpperCase())
}

/** `hex` as iOS `Color(hex:)` reads it, as `#RRGGBB`: any leading and trailing "#" dropped, then
 *  exactly six characters that parse as a 32-bit unsigned number in base 16 (Swift's
 *  `UInt32(_:radix:)`, which also takes a leading "+", or a "-" before zero). Null otherwise. */
export function parsedHex(hex: string | null | undefined): string | null {
  if (hex == null) return null
  const body = hex.replace(/^#+|#+$/g, '')
  if ([...body].length !== 6) return null
  const match = /^([+-]?)([0-9A-Fa-f]+)$/.exec(body)
  if (!match) return null
  const value = parseInt(match[2], 16)
  if (match[1] === '-' && value !== 0) return null
  return '#' + value.toString(16).toUpperCase().padStart(6, '0')
}

/** The glyph a favorite with no emoji is drawn with: Home's or Work's, else its shown name's
 *  (iOS `FavoritePlace.defaultSymbol`). */
export function defaultSymbol(f: FavoritePlace): string {
  return f.role === 'home' ? CATEGORY_ICON.home : f.role === 'work' ? CATEGORY_ICON.work : categoryIcon(displayTitle(f)).icon
}

/** The tint a favorite with no colour of its own is drawn in: blue for Home and Work, else its
 *  shown name's default (iOS `FavoritePlace.defaultTint`). Saved, the search card, the map and the
 *  editor all start from this, so the editor opens on the colour the person sees. */
export function defaultTint(f: FavoritePlace): Tint {
  return f.role === 'home' || f.role === 'work' ? BLUE : categoryIcon(displayTitle(f)).tint
}

/** The tint a favorite is drawn in: the colour it was given (one hex in every appearance), else
 *  `defaultTint` (iOS `FavoritePlace.tint`). */
export function tint(f: FavoritePlace): Tint {
  const own = parsedHex(f.colorHex)
  return own ? [own, own, own, own] : defaultTint(f)
}

/** `t` as the CSS custom properties the `.tinted` class reads (styles.css), so a favorite follows
 *  the browser's light or dark mode and increased contrast as a system colour does on iOS. */
export function tintVars(t: Tint): Record<string, string> {
  return { '--tint': t[0], '--tint-dark': t[1], '--tint-hc': t[2], '--tint-hc-dark': t[3] }
}
