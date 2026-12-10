import { swiftTrim } from './format'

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

type Tint = readonly [light: string, dark: string, highContrastLight: string, highContrastDark: string]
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

/** Whole titles, trimmed (as Swift trims, `swiftTrim`) and lowercased ("Home Depot" isn't home). */
const LABELS: [titles: string[], tint: Tint][] = [
  [['home', 'my home', 'house'], HOME],
  [['work', 'my work', 'office'], BLUE],
  [['school', 'my school'], BROWN],
  [['gym', 'my gym'], PINK],
]

/** Keywords anywhere in the lowercased title, first rule first. Some carry a trailing space. */
const KEYWORDS: [keywords: string[], tint: Tint][] = [
  [['gym', 'fitness', 'yoga'], PINK],
  [['mcdonald', 'burger', 'wendy', 'kfc', 'taco bell', 'chick-fil-a', 'pizza', 'restaurant',
    'grill', 'kitchen', 'diner', 'bbq', 'sushi', 'chipotle', 'subway', 'deli'], ORANGE],
  [['starbucks', 'coffee', 'cafe', 'café', 'espresso', 'dunkin'], BROWN],
  [['shell', 'chevron', 'exxon', 'mobil', 'bp ', 'gas station', '76 ', 'arco'], BLUE],
  [['hotel', 'inn', 'motel', 'resort', 'suites'], PURPLE],
  [['hospital', 'medical', 'clinic', 'urgent care', 'pharmacy', 'cvs', 'walgreens'], RED],
  [['bank', 'credit union', 'atm', 'chase', 'wells fargo'], GREEN],
  [['school', 'university', 'college', 'academy', 'campus', 'ccny', 'cuny', 'nyu', 'suny'], BROWN],
  [['park', 'playground', 'trail', 'garden'], GREEN],
  [['grocery', 'market', 'supermarket', 'walmart', 'target', 'costco', 'trader joe', 'whole foods'], YELLOW],
  [['airport'], CYAN],
  [['bar', 'pub', 'lounge', 'brewery', 'tavern'], PURPLE],
  [['theater', 'theatre', 'cinema', 'movie'], INDIGO],
]

/** `title`'s default tint as `#RRGGBB`, in light and dark mode, each with normal and high contrast
 *  (iOS `defaultColorHexes`). */
export function defaultColorHexes(title: string): Set<string> {
  const lowercased = title.normalize('NFC').toLowerCase()
  const trimmed = swiftTrim(lowercased)
  const tint = LABELS.find(([titles]) => titles.includes(trimmed))?.[1]
    ?? KEYWORDS.find(([keywords]) => keywords.some((k) => lowercased.includes(k)))?.[1]
    ?? PIN
  return new Set(tint)
}

/** Whether `hex` is only `title`'s default tint in any appearance (iOS `isDefaultColor`): a
 *  leading or trailing "#" and the letter case don't matter. */
export function isDefaultColor(hex: string, title: string): boolean {
  return defaultColorHexes(title).has('#' + hex.replace(/^#+|#+$/g, '').toUpperCase())
}
