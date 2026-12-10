import { config } from './config'
import { supabase } from './supabase'
import type { Place } from './types'

// Everything here goes through the Supabase Edge Function in supabase/functions/google, which
// holds the Google key. The browser only ever sees the publishable Supabase key.

const BASE = `${config.supabase.url}/functions/v1/google`

const INSTALL_KEY = 'kova.install'
let sessionInstall: string | null = null

/** A random id for this browser, kept so the proxy can give it a budget of its own (x-kova-install).
 *  Not tied to the account; a private window gets a fresh one per session. */
export function installId(): string {
  const fresh = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : '00000000-0000-4000-8000-000000000000'.replace(/0/g, () => Math.floor(Math.random() * 16).toString(16)))
  try {
    const kept = localStorage.getItem(INSTALL_KEY)
    if (kept && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(kept)) return kept
    const id = fresh().toLowerCase()
    localStorage.setItem(INSTALL_KEY, id)
    return id
  } catch {
    return (sessionInstall ??= fresh().toLowerCase())
  }
}

function baseHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', apikey: config.supabase.anonKey, 'x-kova-platform': 'web', 'x-kova-install': installId() }
}

/** Headers for the proxy: the public key, the signed-in user's token when there is one (so the
 *  user spends from their own budget), and this browser's install id. */
export async function proxyHeaders(): Promise<Record<string, string>> {
  const headers = baseHeaders()
  try {
    const { data } = await supabase.auth.getSession()
    const token = data.session?.access_token
    if (token) headers.Authorization = `Bearer ${token}`
  } catch {
    // signed out or storage blocked: anonymous
  }
  return headers
}

async function call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(BASE + path, {
    method: 'POST',
    signal,
    headers: await proxyHeaders(),
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err?.error?.message ?? err?.error ?? `Google request failed (${res.status})`)
  }
  return (await res.json()) as T
}

export interface PlacePhoto {
  name: string
  widthPx: number
  heightPx: number
  authorAttributions?: { displayName: string; uri?: string }[]
}

export interface PlaceReview {
  rating: number
  relativePublishTimeDescription: string
  text?: { text: string }
  authorAttribution?: { displayName: string; photoUri?: string }
}

export interface PlaceDetails {
  id: string
  displayName?: { text: string }
  primaryTypeDisplayName?: { text: string }
  formattedAddress?: string
  location?: { latitude: number; longitude: number }
  internationalPhoneNumber?: string
  websiteUri?: string
  googleMapsUri?: string
  rating?: number
  userRatingCount?: number
  priceLevel?: string
  businessStatus?: string
  currentOpeningHours?: { openNow?: boolean; weekdayDescriptions?: string[] }
  photos?: PlacePhoto[]
  reviews?: PlaceReview[]
  editorialSummary?: { text: string }
}

export async function lookupPlace(place: Place, signal?: AbortSignal): Promise<PlaceDetails | null> {
  const query = place.subtitle ? `${place.title}, ${place.subtitle}` : place.title
  const data = await call<{ places?: PlaceDetails[] }>('/places/search', { query, near: { latitude: place.latitude, longitude: place.longitude } }, signal)
  const first = data.places?.[0]
  if (!first?.location) return null
  // Reject matches that landed somewhere else entirely (a same-named shop across town).
  const dLat = first.location.latitude - place.latitude
  const dLng = (first.location.longitude - place.longitude) * Math.cos((place.latitude * Math.PI) / 180)
  const meters = Math.sqrt(dLat * dLat + dLng * dLng) * 111_320
  return meters < 400 ? first : null
}

/** The three widths iPhone asks for (400, 800, 1600), so each photo is fetched and cached at most three ways. */
export const PHOTO_WIDTHS = [400, 800, 1600] as const
export function photoWidth(wanted: number): number {
  const dpr = typeof window === 'undefined' ? 1 : Math.min(2, window.devicePixelRatio || 1)
  return PHOTO_WIDTHS.find((w) => w >= wanted * dpr) ?? PHOTO_WIDTHS[PHOTO_WIDTHS.length - 1]
}
export function photoURL(photo: PlacePhoto, maxWidth = 800): string {
  maxWidth = photoWidth(maxWidth)
  // A photo keeps the URL it was first shown with until the signed-in user changes: a ticket that
  // arrives after the photo is on screen must not change its URL, which would load (and bill) it
  // a second time.
  const key = `${maxWidth}|${photo.name}`
  const known = photoURLs.get(key)
  if (known) return known
  const q = new URLSearchParams({ name: photo.name, maxWidth: String(maxWidth), apikey: config.supabase.anonKey })
  if (ticket) q.set('t', ticket.value)
  const url = `${BASE}/places/photo?${q}`
  if (photoURLs.size >= 2000) photoURLs.clear()
  photoURLs.set(key, url)
  return url
}
const photoURLs = new Map<string, string>()

// An <img> can't send the user's token, so a signed-in user's photo URLs carry a photo ticket
// instead (the proxy's POST /photo-ticket): the photos then spend from that user's budget, not the
// anonymous share. One ticket per user per 4-hour UTC window, so photo URLs stay the same within
// it and the browser's cached redirects keep working, while a ticket copied out of a URL is only
// good for a few hours. The ticket names no user id (it holds a keyed hash).
/** `endsAt` is on performance.now()'s clock (from the proxy's secondsLeft), so a device whose date
 *  is wrong still renews when the window really ends. */
let ticket: { user: string; value: string; endsAt: number } | null = null
let ticketWanted: string | null = null


/** The ticket for `user` (null: signed out, no ticket). Fetches one when there is none for today.
 *  Resolves false when that failed (offline, the proxy busy) and is worth retrying: photos stay
 *  anonymous meanwhile. True when there is nothing more to do (a ticket for today, signed out, or
 *  the user changed while it ran). */
export async function setPhotoTicketUser(user: string | null): Promise<boolean> {
  // Another account (or signing out): photo URLs made for the previous one, with its ticket, are
  // never reused. Signing in keeps the ticketless URLs already on screen (no second load).
  if (ticketWanted !== null && user !== ticketWanted) {
    photoURLs.clear()
    workingRetries.clear()
    firstLoads.clear()
  }
  ticketWanted = user
  if (!user) {
    ticket = null
    return true
  }
  if (ticket?.user === user && performance.now() < ticket.endsAt) return true
  if (ticket?.user !== user) ticket = null
  // A renewal already asking for this user (the timer, coming online and a tab shown again can
  // all fire together) is shared, so one ticket is asked for, not several.
  if (ticketAsk?.user === user) return ticketAsk.done
  const done = askTicket(user).finally(() => { if (ticketAsk?.done === done) ticketAsk = null })
  ticketAsk = { user, done }
  return done
}
let ticketAsk: { user: string; done: Promise<boolean> } | null = null

async function askTicket(user: string): Promise<boolean> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (ticketWanted !== user) return true
    if (session?.user.id !== user) return false
    const headers = { ...baseHeaders(), Authorization: `Bearer ${session.access_token}` }
    const res = await fetch(`${BASE}/photo-ticket`, { method: 'POST', headers, body: '{}' })
    if (!res.ok) return ticketWanted !== user
    const data = (await res.json()) as { ticket?: unknown; window?: unknown; secondsLeft?: unknown }
    // Only for the user it was asked for, if they are still the one signed in.
    if (ticketWanted !== user) return true
    const left = typeof data.secondsLeft === 'number' && Number.isFinite(data.secondsLeft) ? data.secondsLeft : NaN
    if (typeof data.ticket === 'string' && /^\d{10}\.[0-9a-f]{64}\.[0-9a-f]{32}$/.test(data.ticket) && typeof data.window === 'string' && data.ticket.startsWith(`${data.window}.`)
      && left > 0 && left <= 5 * 3600) {
      // The next window's ticket replacing the last: URLs made with the old one would load
      // anonymously once it lapses, so photos shown from now on get fresh URLs.
      if (ticket && ticket.value !== data.ticket) {
        photoURLs.clear()
        firstLoads.clear()
      }
      ticket = { user, value: data.ticket, endsAt: performance.now() + left * 1000 }
      return true
    }
    return false
  } catch {
    // Offline or the proxy is down: photos stay anonymous until a retry gets a ticket.
    return ticketWanted !== user
  }
}

/** The URL a photo's first load uses, decided when its slot comes on screen rather than when the
 *  list was drawn: a lazy photo whose URL was made before the ticket arrived (or with yesterday's)
 *  loads with the current ticket, so it spends from the user's budget. A URL that some photo has
 *  already started loading is never changed (that would load, and bill, it twice). */
export function photoFirstLoadURL(url: string): string {
  const known = firstLoads.get(url)
  if (known) return known
  let next = url
  const at = url.indexOf('?')
  if (ticket && at >= 0 && url.slice(0, at) === `${BASE}/places/photo`) {
    const q = new URLSearchParams(url.slice(at + 1))
    if (q.get('t') !== ticket.value) {
      q.set('t', ticket.value)
      next = `${url.slice(0, at)}?${q}`
      for (const [key, value] of photoURLs) if (value === url) photoURLs.set(key, next)
    }
  }
  if (firstLoads.size >= 2000) firstLoads.clear()
  firstLoads.set(url, next)
  firstLoads.set(next, next)
  return next
}
const firstLoads = new Map<string, string>()

/** How long until the current photo ticket's window ends (ms, as the proxy counted it), or null
 *  without one. */
export function photoTicketMsLeft(): number | null {
  return ticket ? Math.max(0, ticket.endsAt - performance.now()) : null
}

/** For tests: the current photo ticket's value. */
export function currentPhotoTicket(): string | null {
  return ticket?.value ?? null
}

/** The URL for a timed retry of a photo that failed. The proxy's redirect is cached for a day,
 *  but the image URL it points at can expire sooner, so a retry asks the proxy again (a fresh
 *  redirect, one billed call) instead of following the cached one to the same dead end. */
export function photoRetryURL(url: string, token: string): string {
  if (!token) return url
  // A retry is a new billed load: it carries the current ticket (or none once signed out), not the
  // one its photo was first shown with, which may have lapsed.
  const at = url.indexOf('?')
  const q = new URLSearchParams(url.slice(at + 1))
  if (ticket) q.set('t', ticket.value)
  else q.delete('t')
  q.set('retry', token)
  return `${url.slice(0, at)}?${q}`
}

/** A token for one timed retry, made when the retry starts and held for it. It's unique, so a
 *  retry never matches a redirect cached by an earlier retry of the same photo (whose image URL
 *  may since have expired). */
export function newRetryToken(): string {
  // A random prefix per page load plus a counter: unique within the page by construction, and
  // across page loads by the prefix (a day-cached redirect from an earlier visit won't match).
  return `${RETRY_PREFIX}${(++retryCount).toString(36)}`
}
// The retry URL that last worked for a photo, this session. A photo that only loaded on a retry
// (its first redirect, cached for a day, points at an expired image) is shown again from the URL
// that worked, rather than from the dead one, when the user comes back to it.
const workingRetries = new Map<string, string>()
export function rememberWorkingRetry(url: string, token: string): void {
  workingRetries.delete(url)
  workingRetries.set(url, token)
  if (workingRetries.size > 500) workingRetries.delete(workingRetries.keys().next().value!)
}
export function workingRetryToken(url: string): string {
  return workingRetries.get(url) ?? ''
}
const RETRY_PREFIX = (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/-/g, '').slice(0, 12)
let retryCount = 0

/** A list or shelf row. Pro fields only: ratings, price and hours are Enterprise and come with
 *  the place panel's own Details call instead. */
export interface NearbyPlace {
  id: string
  displayName?: { text: string }
  formattedAddress?: string
  shortFormattedAddress?: string
  location: { latitude: number; longitude: number }
  photos?: PlacePhoto[]
  primaryTypeDisplayName?: { text: string }
  businessStatus?: string
}

/** Rows worth showing: placed on the map and not closed for good. */
const listable = (p: NearbyPlace) => !!p.location && p.businessStatus !== 'CLOSED_PERMANENTLY'

/** Shelf places in Google's POPULARITY order (the request asks for it; ratings aren't fetched). */
export async function nearbyPlaces(center: { latitude: number; longitude: number }, types: string[], radius = 3000): Promise<NearbyPlace[]> {
  const data = await call<{ places?: NearbyPlace[] }>('/places/nearby', { latitude: center.latitude, longitude: center.longitude, radius, types })
  return (data.places ?? []).filter(listable)
}

/** Google-ranked list for a text query ("pizza", "Restaurants") around a point. */
export async function listPlaces(query: string, center: { latitude: number; longitude: number }, radius: number): Promise<NearbyPlace[]> {
  const data = await call<{ places?: NearbyPlace[] }>('/places/list', { query, center, radius })
  return (data.places ?? []).filter(listable)
}

export function toPlace(p: NearbyPlace | PlaceDetails): Place {
  return {
    title: p.displayName?.text ?? 'Place',
    subtitle: ('shortFormattedAddress' in p && p.shortFormattedAddress) || p.formattedAddress || '',
    latitude: p.location!.latitude,
    longitude: p.location!.longitude,
    kind: p.primaryTypeDisplayName?.text,
  }
}

// Transit (Google Routes API). Shapes trimmed to what the panel draws.
export interface TransitStep {
  travelMode: 'WALK' | 'TRANSIT'
  staticDuration?: string
  distanceMeters?: number
  polyline?: { encodedPolyline: string }
  navigationInstruction?: { instructions?: string }
  transitDetails?: {
    stopDetails: { departureStop: { name: string }; arrivalStop: { name: string }; departureTime?: string; arrivalTime?: string }
    headsign?: string
    stopCount?: number
    transitLine: { name?: string; nameShort?: string; color?: string; textColor?: string; vehicle?: { type?: string; name?: { text: string } } }
  }
}
export interface TransitRoute {
  duration: string
  distanceMeters: number
  description?: string
  polyline?: { encodedPolyline: string }
  legs: { steps: TransitStep[] }[]
  travelAdvisory?: { transitFare?: { currencyCode: string; units?: string; nanos?: number } }
}

export async function transitRoutes(
  origin: { latitude: number; longitude: number },
  destination: { latitude: number; longitude: number },
  when?: { departureTime?: string; arrivalTime?: string },
): Promise<TransitRoute[]> {
  const data = await call<{ routes?: TransitRoute[] }>('/transit', { origin, destination, ...when })
  return data.routes ?? []
}

export function parseDuration(s: string | undefined): number {
  return s ? Number(s.replace('s', '')) || 0 : 0
}
