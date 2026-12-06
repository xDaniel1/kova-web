// The web app's Content-Security-Policy, set as a <meta> in index.html (GitHub Pages can't send
// headers). Vite's dev server injects an inline script for hot reload, so `vite dev` strips the
// meta (vite.config.ts); builds and `vite preview` keep it. csp.test.ts checks the policy.

export const CSP_DIRECTIVES: Record<string, string[]> = {
  'default-src': ["'self'"],
  // 'wasm-unsafe-eval' lets Mapbox GL's tile worker compile its WebAssembly decoder. It allows
  // WebAssembly compilation only; JavaScript eval stays blocked.
  'script-src': ["'self'", "'wasm-unsafe-eval'"],
  // Inline style attributes and the boot <style> in index.html; scripts stay strict.
  'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
  // Named hosts only: place photos and review/account avatars (Google's image host, which the
  // proxy's photo redirect points at), NYC DOT webcam stills (roadCameras.ts), Kova's own files,
  // Mapbox images, and Mapbox's canvas/blob images. csp.test.ts checks there's no bare https:.
  'img-src': [
    "'self'", 'data:', 'blob:',
    'https://fbumdslhguoytlhlrkyr.supabase.co',
    'https://*.googleusercontent.com', 'https://*.ggpht.com',
    'https://webcams.nyctmc.org',
    'https://tiles.kovamaps.com', 'https://kovamaps.com',
    'https://api.mapbox.com', 'https://*.tiles.mapbox.com',
  ],
  'connect-src': [
    "'self'",
    'https://api.mapbox.com', 'https://events.mapbox.com', 'https://*.tiles.mapbox.com',
    // Kova's own Supabase project only (src/lib/config.ts; csp.test.ts checks they match).
    'https://fbumdslhguoytlhlrkyr.supabase.co', 'wss://fbumdslhguoytlhlrkyr.supabase.co',
    'https://tiles.kovamaps.com', 'https://kovamaps.com',
    // Road cameras from OpenStreetMap (roadCameras.ts)
    'https://overpass-api.de', 'https://overpass.kumi.systems', 'https://overpass.private.coffee', 'https://maps.mail.ru',
  ],
  // Mapbox GL runs its workers from blob: URLs; sw.js is the app's own service worker.
  'worker-src': ["'self'", 'blob:'],
  'child-src': ['blob:'],
  'manifest-src': ["'self'"],
  'frame-src': ["'none'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'self'"],
}

export const CSP = Object.entries(CSP_DIRECTIVES).map(([k, v]) => `${k} ${v.join(' ')}`).join('; ')

const META = /\s*<meta http-equiv="Content-Security-Policy"[^>]*>/

/** The policy as index.html carries it. */
export function cspMeta(): string {
  return `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`
}

/** index.html without the policy, for the dev server only. */
export function stripCsp(html: string): string {
  return html.replace(META, '')
}

/** The policy in index.html, or null. */
export function cspIn(html: string): string | null {
  return /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? null
}
