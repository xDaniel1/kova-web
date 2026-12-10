import { describe, expect, it } from 'vitest'
import { formatDistance, formatDuration, swiftTrim, websiteLink } from './format'

describe('formatDistance', () => {
  it('rounds short imperial distances to tens of feet', () => {
    expect(formatDistance(100)).toBe('330 ft')
  })
  it('switches to miles with one decimal under ten miles', () => {
    expect(formatDistance(1609.344)).toBe('1.0 mi')
    expect(formatDistance(5 * 1609.344)).toBe('5.0 mi')
  })
  it('drops the decimal at ten miles and above', () => {
    expect(formatDistance(16093.44)).toBe('10 mi')
  })
  it('handles metric', () => {
    expect(formatDistance(850, 'metric')).toBe('850 m')
    expect(formatDistance(2500, 'metric')).toBe('2.5 km')
  })
})

describe('formatDuration', () => {
  it('never shows zero minutes', () => {
    expect(formatDuration(20)).toBe('1 min')
  })
  it('shows minutes under an hour', () => {
    expect(formatDuration(25 * 60)).toBe('25 min')
  })
  it('shows hours and minutes', () => {
    expect(formatDuration(3600)).toBe('1 hr')
    expect(formatDuration(3600 + 5 * 60)).toBe('1 hr 5 min')
  })
})

describe('websiteLink', () => {
  it('keeps http(s) sites and labels them by host', () => {
    expect(websiteLink('https://www.example.com/menu')).toEqual({ href: 'https://www.example.com/menu', label: 'example.com' })
    expect(websiteLink('http://cafe.example')).toEqual({ href: 'http://cafe.example/', label: 'cafe.example' })
  })
  it('drops anything else instead of throwing or linking it', () => {
    for (const raw of [undefined, '', 'not a url', 'javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://example.com', 'https://user:pw@example.com', 'mailto:a@b.c']) {
      expect(websiteLink(raw)).toBeNull()
    }
  })
})

describe('swiftTrim (Swift trimmingCharacters(in: .whitespacesAndNewlines))', () => {
  it('strips NEL, line and paragraph separators and every space separator, and keeps the BOM', () => {
    expect(swiftTrim('home\u0085')).toBe('home')
    expect(swiftTrim('\uFEFFhome')).toBe('\uFEFFhome')
    expect(swiftTrim('\u2028\u2029\u00A0\u3000\t\n\v\f\r home \u202F\u205F')).toBe('home')
    expect(swiftTrim('my  home')).toBe('my  home')
    expect(swiftTrim(' \u0085 ')).toBe('')
    // U+200B ZERO WIDTH SPACE is in Foundation's .whitespacesAndNewlines, though not Zs.
    expect(swiftTrim('\u200BHome\u200B')).toBe('Home')
    expect(swiftTrim('\u200B')).toBe('')
    expect(swiftTrim('Ho\u200Bme')).toBe('Ho\u200Bme')
    // JS .trim() disagrees on exactly these two.
    expect('home\u0085'.trim()).toBe('home\u0085')
    expect('\uFEFFhome'.trim()).toBe('home')
  })
})
