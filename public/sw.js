// Kova Maps service worker. Caches the app shell and static files so repeat visits start fast.
// - /assets/* are content-hashed by Vite: cache-first, the oldest are dropped past 60 entries.
// - Google Fonts and Mapbox glyphs/sprites/styles: stale-while-revalidate.
// - Pages and the shell's own files (/boot.js, icon, manifest): network-first, falling back to the
//   cached copy when offline.
// - /models/* (the photo sorter, versioned path): cache-first, kept.
// Map tiles, search, routing and Supabase are never cached here.
const VERSION = 'kova-v3'
// Same-origin files the page itself loads before the app bundle (index.html). An offline start
// needs them as much as it needs '/': without /boot.js, icons and web fonts never switch on.
const SHELL_FILES = ['/', '/boot.js', '/favicon.svg', '/manifest.webmanifest']
const SHELL = `${VERSION}-shell`
const ASSETS = `${VERSION}-assets`
const RUNTIME = `${VERSION}-runtime`
const MODELS = `${VERSION}-models`

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  )
})

const isRuntime = (url) =>
  url.hostname === 'fonts.googleapis.com' ||
  url.hostname === 'fonts.gstatic.com' ||
  (url.hostname === 'api.mapbox.com' && (url.pathname.startsWith('/fonts/') || /\/styles\/v1\/mapbox\/[^/]+(\/sprite|$)/.test(url.pathname)))

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)

  // The photo sorter's model (about 4 MB, versioned path): download once, keep.
  if (url.origin === location.origin && url.pathname.startsWith('/models/')) {
    e.respondWith(
      caches.open(MODELS).then(async (c) => {
        const hit = await c.match(req)
        if (hit) return hit
        const res = await fetch(req)
        if (res.ok) await c.put(req, res.clone())
        return res
      }),
    )
    return
  }

  if (url.origin === location.origin && url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.open(ASSETS).then(async (c) => {
        const hit = await c.match(req)
        if (hit) return hit
        const res = await fetch(req)
        if (res.ok) {
          await c.put(req, res.clone())
          const keys = await c.keys()
          for (const k of keys.slice(0, Math.max(0, keys.length - 60))) c.delete(k)
        }
        return res
      }),
    )
    return
  }

  if (isRuntime(url)) {
    e.respondWith(
      caches.open(RUNTIME).then(async (c) => {
        const hit = await c.match(req)
        const fresh = fetch(req).then((res) => {
          if (res.ok || res.type === 'opaque') c.put(req, res.clone())
          return res
        }).catch(() => hit)
        return hit ?? fresh
      }),
    )
    return
  }

  // The shell's own files (not content-hashed): network-first so an update arrives, the cached
  // copy when offline.
  if (url.origin === location.origin && url.pathname !== '/' && SHELL_FILES.includes(url.pathname)) {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone()
        if (res.ok) caches.open(SHELL).then((c) => c.put(url.pathname, copy))
        return res
      }).catch(async () => (await caches.match(url.pathname)) ?? Response.error()),
    )
    return
  }

  if (req.mode === 'navigate' && url.origin === location.origin) {
    // The sign-in redirect (?code=…, ?error=…) is never stored: its URL carries a one-time PKCE
    // code. Other pages are stored as a fresh Response, which keeps the body and headers but not
    // the URL it was fetched from, so no query string (a shared place, a search) is kept either.
    const authCallback = url.searchParams.has('code') || url.searchParams.has('error') || url.searchParams.has('error_description')
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok && !authCallback) {
          const copy = res.clone()
          copy.blob().then((body) => caches.open(SHELL).then((c) => c.put('/', new Response(body, { status: copy.status, statusText: copy.statusText, headers: copy.headers }))))
        }
        return res
      }).catch(async () => (await caches.match('/')) ?? Response.error()),
    )
  }
})
