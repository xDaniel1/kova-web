import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { removingFavorite, roleLabel, sortedFavorites, starTap, unsaveQuestion, unsavingNeedsConfirmation, updateFavorite } from './favorites'
import type { FavoritePlace } from './types'
const rows: FavoritePlace[] = [
  { id: 'A', title: 'Old home', subtitle: '', latitude: 1, longitude: 2, role: 'home' },
  { id: 'B', title: 'Office', subtitle: '', latitude: 3, longitude: 4, role: 'work' },
  { id: 'C', title: 'New home', subtitle: '', latitude: 5, longitude: 6 },
]
describe('iOS favorite roles', () => {
  it('moves Home without changing Work or dropping future JSON fields', () => {
    const extended = { ...rows[2], futureField: 'preserve' }
    const next = updateFavorite([...rows.slice(0, 2), extended], 'C', { role: 'home' })
    expect(next.map((f) => f.role)).toEqual([null, 'work', 'home'])
    expect(next[2]).toMatchObject({ futureField: 'preserve' })
    expect(rows[0].role).toBe('home')
  })
  it('clears only the selected role and preserves it when editing the name', () => {
    expect(updateFavorite(rows, 'A', { role: null })[1].role).toBe('work')
    expect(updateFavorite(rows, 'A', { customTitle: 'My home' })[0].role).toBe('home')
    expect(updateFavorite(rows, 'missing', { role: 'home' })).toBe(rows)
  })
  it('orders Home, Work then other places without mutating input; unknown roles fall back', () => {
    expect(sortedFavorites([rows[2], rows[1], rows[0]]).map((f) => f.id)).toEqual(['A', 'B', 'C'])
    expect(roleLabel('future-role')).toBeNull()
  })
})

describe('unsaving from the star (iOS toggleUnlessConfirming)', () => {
  const plain: FavoritePlace = { id: 'P', title: 'Joe’s Coffee', subtitle: 'Coffee shop', latitude: 1, longitude: 2 }
  it('asks first for Home, Work or a custom name; a plain favorite unsaves at once', () => {
    expect(unsavingNeedsConfirmation(plain)).toBe(false)
    expect(unsavingNeedsConfirmation({ ...plain, customTitle: '   ' })).toBe(false)
    // Whitespace as Swift trims it: NEL is, the BOM isn't.
    expect(unsavingNeedsConfirmation({ ...plain, customTitle: '\u0085' })).toBe(false)
    expect(unsavingNeedsConfirmation({ ...plain, customTitle: '\uFEFF' })).toBe(true)
    expect(unsavingNeedsConfirmation({ ...plain, customTitle: '\u200B' })).toBe(false) // as Foundation trims it
    expect(unsavingNeedsConfirmation({ ...plain, emoji: '☕', colorHex: '#ff0000' })).toBe(false)
    expect(unsavingNeedsConfirmation({ ...plain, role: 'home' })).toBe(true)
    expect(unsavingNeedsConfirmation({ ...plain, role: 'work' })).toBe(true)
    expect(unsavingNeedsConfirmation({ ...plain, customTitle: 'Morning coffee' })).toBe(true)
    expect(starTap(undefined)).toEqual({ kind: 'save' })
    expect(starTap(plain)).toEqual({ kind: 'unsave', favorite: plain })
    expect(starTap({ ...plain, role: 'home' })).toMatchObject({ kind: 'confirm', favorite: { id: 'P' } })
  })
  it('says what would be lost, and Remove drops only that favorite by id', () => {
    expect(unsaveQuestion({ ...plain, role: 'home', customTitle: 'Mom’s' })).toEqual({
      title: 'Remove Mom’s from Saved?', message: 'It\'s your Home. Removing it also clears your Home.',
    })
    expect(unsaveQuestion({ ...plain, customTitle: 'Morning coffee' })).toEqual({
      title: 'Remove Morning coffee from Saved?', message: 'The name you gave it is removed with it.',
    })
    const twin = { ...plain, id: 'Q' }
    expect(removingFavorite([plain, twin], 'Q')).toEqual([plain])
  })
  it('renders the confirmation in the app’s message card', () => {
    const html = renderToStaticMarkup(createElement(ConfirmDialog, {
      ...unsaveQuestion({ ...plain, role: 'work' }), onCancel: () => {},
      actions: [{ label: 'Cancel', onClick: () => {} }, { label: 'Remove', kind: 'destructive', onClick: () => {} }],
    }))
    expect(html).toContain('role="alertdialog"')
    expect(html).toContain('Remove Joe’s Coffee from Saved?')
    expect(html).toContain('It&#x27;s your Work.')
    expect(html).toMatch(/class="gate-danger"[^>]*>Remove</)
  })
})
