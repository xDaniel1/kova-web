import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CSP, CSP_DIRECTIVES, cspIn, stripCsp } from './csp'
import { config } from '../src/lib/config'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')

describe('Content-Security-Policy', () => {
  it('index.html carries exactly the policy in scripts/csp.ts', () => {
    expect(cspIn(html)).toBe(CSP)
  })
  it('is strict where it matters', () => {
    expect(CSP_DIRECTIVES['script-src']).toEqual(["'self'", "'wasm-unsafe-eval'"])
    expect(CSP_DIRECTIVES['object-src']).toEqual(["'none'"])
    expect(CSP_DIRECTIVES['base-uri']).toEqual(["'none'"])
    expect(CSP_DIRECTIVES['worker-src']).toContain('blob:')
    for (const host of ['https://api.mapbox.com', 'https://events.mapbox.com']) expect(CSP_DIRECTIVES['connect-src']).toContain(host)
    // Only Kova's own Supabase project, not any project on supabase.co.
    expect(CSP_DIRECTIVES['connect-src'].filter((h) => h.includes('supabase'))).toEqual([config.supabase.url, config.supabase.url.replace('https://', 'wss://')])
    expect(CSP).not.toContain('*.supabase.co')
    // Images from named hosts only: Google's photo host, Kova's project, NYC webcams.
    expect(CSP_DIRECTIVES['img-src']).not.toContain('https:')
    for (const host of [config.supabase.url, 'https://*.googleusercontent.com', 'https://webcams.nyctmc.org']) expect(CSP_DIRECTIVES['img-src']).toContain(host)
    expect(CSP).not.toMatch(/'unsafe-eval'|'unsafe-inline'[^;]*;?\s*$/)
    expect(CSP_DIRECTIVES['script-src']).not.toContain("'unsafe-inline'")
    expect(CSP_DIRECTIVES['script-src']).not.toContain("'unsafe-eval'")
  })
  it('index.html has no inline scripts or inline event handlers the policy would block', () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
    expect(html).not.toMatch(/\son[a-z]+=/i)
  })
  it('the dev server copy drops only the policy', () => {
    const dev = stripCsp(html)
    expect(cspIn(dev)).toBeNull()
    expect(dev.length).toBeLessThan(html.length)
    expect(dev).toContain('<title>Kova Maps</title>')
  })
})
