import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// An offline start serves the cached shell. Every same-origin script or stylesheet index.html
// loads outside the hashed /assets/ bundle must be in the service worker's shell list, or the
// offline page starts without it (as it did with /boot.js: no icons, fonts stuck on media=print).
describe('service worker shell', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
  const shell = JSON.parse((/const SHELL_FILES = (\[[^\]]*\])/.exec(sw)?.[1] ?? '[]').replace(/'/g, '"')) as string[]

  it('caches every same-origin file index.html loads outside /assets/', () => {
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="(\/[^"]*)"/g)].map((m) => m[1])
    const sheets = [...html.matchAll(/<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="(\/[^"]*)"/g)].map((m) => m[1])
    const refs = [...scripts, ...sheets]
      .filter((p) => !p.startsWith('/assets/') && !p.startsWith('//') && !p.startsWith('/src/'))
    expect(refs).toContain('/boot.js')
    for (const ref of refs) expect(shell, ref).toContain(ref)
  })

  it('never stores the sign-in redirect, and stores pages without their URL', () => {
    const nav = sw.slice(sw.indexOf("req.mode === 'navigate'"))
    expect(nav).toMatch(/searchParams\.has\('code'\)/)
    expect(nav).toMatch(/!authCallback/)
    expect(nav).toMatch(/c\.put\('\/', new Response\(/)
  })
})
