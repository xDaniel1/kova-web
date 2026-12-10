import { config as appConfig } from './config'
import { supabase } from './supabase'
import { APP_BUILD, APP_CHANNEL, APP_VERSION } from './version'

// Kova Tower's remote controls, per kova-admin docs/app-controls-contract.md. Mirrors the iOS
// RemoteConfig.swift. Every failure means "the app works normally": only an explicit, well-formed
// value can take something away.

export type Level = 'info' | 'warning' | 'critical'

export interface Announcement {
  enabled: boolean
  title: string
  body: string
  level: Level
  url: string | null
  startsAt: string | null
  endsAt: string | null
}

export interface RemoteConfig {
  maintenance: { enabled: boolean; message: string }
  minimumVersion: { web: string | null; message: string }
  latestVersion: { web: string | null; message: string; storeURL: string | null }
  features: { indoorMaps: boolean; trafficReports: boolean; feedback: boolean; incidentFeeds: boolean; sync: boolean; speedLimits: boolean; trafficColoring: boolean; transit: boolean; voiceGuidance: boolean; placeLabels: boolean; ruralDetail: boolean; mapTrees: boolean }
  announcement: Announcement
  platformAnnouncement?: Announcement
}

export interface RemoteMessage {
  id: string
  title: string
  body: string
  level: Level
  url: string | null
  createdAt: string
}

export const NORMAL: RemoteConfig = {
  maintenance: { enabled: false, message: '' },
  minimumVersion: { web: null, message: '' },
  latestVersion: { web: null, message: '', storeURL: null },
  features: { indoorMaps: true, trafficReports: true, feedback: true, incidentFeeds: true, sync: true, speedLimits: true, trafficColoring: true, transit: true, voiceGuidance: true, placeLabels: true, ruralDetail: true, mapTrees: true },
  announcement: { enabled: false, title: '', body: '', level: 'info', url: null, startsAt: null, endsAt: null },
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const level = (v: unknown): Level => (v === 'warning' || v === 'critical' ? v : 'info')
const version = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
/** An https link that is safe to put in an href: https only (no http, javascript:, data: or
 *  mailto:), a real host, and no user:password part. Anything else is null. */
export function safeURL(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2048) return null
  try {
    const u = new URL(v)
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null
    return u.toString()
  } catch {
    return null
  }
}
/** Links from remote config and messages (announcement, store and message URLs). */
export const webURL = safeURL
const isoDate = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null)

/** Builds a config from `[{key, value}]` rows. Unknown keys are ignored; each key decodes alone. */
const FEATURE_KEYS = { indoorMaps: 'indoor_maps', trafficReports: 'traffic_reports', feedback: 'feedback', incidentFeeds: 'incident_feeds', sync: 'sync', speedLimits: 'speed_limits', trafficColoring: 'traffic_coloring', transit: 'transit', voiceGuidance: 'voice_guidance', placeLabels: 'place_labels', ruralDetail: 'rural_detail', mapTrees: 'map_trees' } as const

export function effectiveAnnouncement(c: RemoteConfig, now = Date.now()): Announcement {
  return c.platformAnnouncement && announcementLive(c.platformAnnouncement, now) ? c.platformAnnouncement : c.announcement
}

export function parseConfig(rows: unknown): RemoteConfig | null {
  if (!Array.isArray(rows)) return null
  const c: RemoteConfig = structuredClone(NORMAL)
  for (const row of rows) {
    if (!isObj(row) || typeof row.key !== 'string' || !isObj(row.value)) continue
    const v = row.value
    switch (row.key) {
      case 'maintenance':
        c.maintenance = { enabled: v.enabled === true, message: str(v.message) }
        break
      case 'min_version':
        c.minimumVersion = { web: version(v.web), message: str(v.message) }
        break
      case 'latest_version':
        c.latestVersion = { web: version(v.web), message: str(v.message), storeURL: webURL(isObj(v.store_urls) ? v.store_urls.web : null) }
        break
      case 'features':
        for (const [feature, key] of Object.entries(FEATURE_KEYS)) {
          c.features[feature as Feature] = bool(v[key], true)
        }
        break
      case 'announcement':
        c.announcement = {
          enabled: v.enabled === true,
          title: str(v.title),
          body: str(v.body),
          level: level(v.level),
          url: webURL(v.url),
          startsAt: isoDate(v.starts_at),
          endsAt: isoDate(v.ends_at),
        }
        break
    }
  }
  // Apply after decoding globals so REST row order cannot change precedence.
  const overrideRow = rows.find((r) => isObj(r) && r.key === 'platform_overrides')
  const value = isObj(overrideRow) && isObj(overrideRow.value) ? overrideRow.value.web : null
  if (isObj(value)) {
    if (isObj(value.features)) {
      for (const [feature, key] of Object.entries(FEATURE_KEYS)) {
        if (value.features[key] === false) c.features[feature as Feature] = false
      }
    }
    if (isObj(value.maintenance) && value.maintenance.enabled === true) {
      c.maintenance = { enabled: true, message: str(value.maintenance.message) || c.maintenance.message }
    }
    if (isObj(value.announcement)) {
      c.platformAnnouncement = parseConfig([{ key: 'announcement', value: value.announcement }])!.announcement
    }
  }
  return c
}

export function parseMessages(rows: unknown): RemoteMessage[] {
  if (!Array.isArray(rows)) return []
  return rows
    .filter(isObj)
    .filter((r) => typeof r.id === 'string' && typeof r.title === 'string' && typeof r.body === 'string')
    .map((r) => ({
      id: r.id as string,
      title: r.title as string,
      body: r.body as string,
      level: level(r.level),
      url: webURL(r.url),
      createdAt: isoDate(r.created_at) ?? '1970-01-01T00:00:00Z',
    }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}

function parts(s: string): number[] | null {
  const p = s.trim().split('.')
  if (!p.length || p.some((x) => !/^\d+$/.test(x))) return null
  return p.map(Number)
}

/** Dotted-integer comparison; anything unparseable is never "below". */
export function isVersionBelow(current: string, target: string): boolean {
  const c = parts(current)
  const t = parts(target)
  if (!c || !t) return false
  for (let i = 0; i < Math.max(c.length, t.length); i++) {
    const a = c[i] ?? 0
    const b = t[i] ?? 0
    if (a !== b) return a < b
  }
  return false
}

export function requiresUpdate(cfg: RemoteConfig, current = APP_VERSION): boolean {
  return !!cfg.minimumVersion.web && isVersionBelow(current, cfg.minimumVersion.web)
}

export function updateAvailable(cfg: RemoteConfig, current = APP_VERSION): boolean {
  return !!cfg.latestVersion.web && !requiresUpdate(cfg, current) && isVersionBelow(current, cfg.latestVersion.web)
}

export type Feature = keyof RemoteConfig['features']
/** Whether a network feature may run. Maintenance pauses all of them. */
export function allows(cfg: RemoteConfig, feature: Feature): boolean {
  return !cfg.maintenance.enabled && cfg.features[feature]
}

export function announcementLive(a: Announcement, now = Date.now()): boolean {
  if (!a.enabled || (!a.title && !a.body)) return false
  if (a.startsAt && now < Date.parse(a.startsAt)) return false
  if (a.endsAt && now >= Date.parse(a.endsAt)) return false
  return true
}

export const announcementKey = (a: Announcement) => `${a.title}|${a.body}|${a.startsAt ?? ''}`

// ---- storage (every access guarded; a blocked localStorage must not break the app)
const K = { config: 'kova.remoteConfig.v1', seen: 'kova.remoteConfig.seenMessages', ann: 'kova.remoteConfig.dismissedAnnouncement', upd: 'kova.remoteConfig.dismissedUpdate', install: 'kova.installID', checkIn: 'kova.checkInHour' }
function get(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function put(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* ignore */
  }
}

export function cachedConfig(): RemoteConfig {
  try {
    const raw = get(K.config)
    if (raw) {
      const cached = JSON.parse(raw) as RemoteConfig
      return { ...structuredClone(NORMAL), ...cached, features: { ...NORMAL.features, ...cached.features } }
    }
  } catch {
    /* fall through */
  }
  return structuredClone(NORMAL)
}
export const cacheConfig = (c: RemoteConfig) => put(K.config, JSON.stringify(c))
export const seenMessages = (): string[] => {
  try {
    return JSON.parse(get(K.seen) ?? '[]') as string[]
  } catch {
    return []
  }
}
export const markSeen = (id: string) => put(K.seen, JSON.stringify([...seenMessages().filter((x) => x !== id), id].slice(-500)))
export const dismissedAnnouncement = () => get(K.ann)
export const dismissAnnouncement = (a: Announcement) => put(K.ann, announcementKey(a))
export const dismissedUpdate = () => get(K.upd)
export const dismissUpdate = (v: string) => put(K.upd, v)

export function installID(): string {
  const existing = get(K.install)
  if (existing) return existing
  const id = crypto.randomUUID()
  put(K.install, id)
  return id
}

// ---- network
const REST = `${appConfig.supabase.url}/rest/v1`

async function headers(): Promise<Record<string, string>> {
  let token = appConfig.supabase.anonKey
  try {
    const { data } = await supabase.auth.getSession()
    if (data.session?.access_token) token = data.session.access_token
  } catch {
    /* anon */
  }
  return { apikey: appConfig.supabase.anonKey, Authorization: `Bearer ${token}` }
}

async function getJSON(path: string): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${REST}${path}`, { headers: await headers(), signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchConfig(): Promise<RemoteConfig | null> {
  try {
    return parseConfig(await getJSON('/app_config?select=key,value'))
  } catch {
    return null
  }
}

export async function fetchMessages(): Promise<RemoteMessage[] | null> {
  try {
    return parseMessages(await getJSON('/app_messages?select=id,title,body,level,url,created_at&limit=20'))
  } catch {
    return null
  }
}

export async function recordRead(messageID: string, userID: string): Promise<void> {
  try {
    await fetch(`${REST}/app_message_reads`, {
      method: 'POST',
      headers: { ...(await headers()), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ message_id: messageID, user_id: userID }),
    })
  } catch {
    /* 409 / 23505 and network errors are all fine */
  }
}

/** The Tower keys and switches this build honours (sent as config_keys). Keep in step with parseConfig and App's gates. */
export const CONFIG_KEYS = ['maintenance', 'min_version', 'latest_version', 'announcement', 'platform_overrides',
  'features.indoor_maps', 'features.traffic_reports', 'features.sync', 'features.speed_limits', 'features.traffic_coloring', 'features.transit', 'features.voice_guidance', 'features.place_labels', 'features.rural_detail', 'features.map_trees']

/** The UTC hour a check-in counts for, e.g. "2026-12-10T14". */
export const utcHour = (now: Date) => now.toISOString().slice(0, 13)

/** Minutes east of UTC (New York in winter is -300), or null outside the range Tower accepts (-12:00 to +14:00). */
export function utcOffsetMinutes(now: Date): number | null {
  const raw = -now.getTimezoneOffset()
  const m = raw === 0 ? 0 : raw // UTC gives -0; send 0 (NaN stays NaN and is refused below)
  return Number.isInteger(m) && m >= -720 && m <= 840 ? m : null
}

// Once Tower answers that report_client_hour does not exist (0028 not applied), use report_client for the rest of the page.
let legacyCheckIn = false
let checkInFlight: Promise<void> | null = null
let checkedInHour: string | null = null

/**
 * Checks in with Tower (install id, browser, version, channel, the config keys this build honours, and the
 * UTC offset) at most once per UTC hour, shared by every tab through localStorage. Called when the app opens
 * and whenever the tab comes back into view, so Tower's usage chart counts the hours the app is used.
 * The hour is remembered only after Tower answers 2xx, so a failed check-in is tried again on the next
 * return. Concurrent calls share one request. Fire and forget: it never throws.
 */
export function reportClient(now: Date = new Date()): Promise<void> {
  // Automated browsers that identify themselves (navigator.webdriver: Playwright end-to-end runs, WebDriver
  // tools) are not installs. Error reports use the same gate (reportError in errors.ts).
  if (typeof navigator !== 'undefined' && navigator.webdriver) return Promise.resolve()
  const hour = utcHour(now)
  if (checkedInHour === hour || get(K.checkIn) === hour) return Promise.resolve()
  if (checkInFlight) return checkInFlight
  checkInFlight = (async () => {
    try {
      const ua = navigator.userAgent
      const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : 'Browser'
      const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : 'Web'
      const body = { install_id: installID(), platform: 'web', app_version: APP_VERSION, build: APP_BUILD.slice(0, 32), os_version: `${browser} on ${os}`.slice(0, 64), channel: APP_CHANNEL, config_keys: CONFIG_KEYS }
      const post = async (fn: string, payload: object) =>
        fetch(`${REST}/rpc/${fn}`, { method: 'POST', headers: { ...(await headers()), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      let res: Response | null = null
      if (!legacyCheckIn) {
        res = await post('report_client_hour', { ...body, utc_offset_minutes: utcOffsetMinutes(now) })
        if (res.status === 404 && (await missingFunction(res))) {
          legacyCheckIn = true
          res = null
        }
      }
      if (!res) res = await post('report_client', body)
      if (res.ok) {
        checkedInHour = hour
        put(K.checkIn, hour)
      }
    } catch {
      /* fire and forget: tried again on the next return to the tab */
    } finally {
      checkInFlight = null
    }
  })()
  return checkInFlight
}

/** PostgREST's "no such function" answer (PGRST202). Any other 404 is an ordinary failure. */
async function missingFunction(res: Response): Promise<boolean> {
  try {
    const j = (await res.json()) as { code?: unknown }
    return j?.code === 'PGRST202'
  } catch {
    return false
  }
}

/** Tests only: forget the in-memory check-in state. */
export function resetCheckInForTests() {
  legacyCheckIn = false
  checkInFlight = null
  checkedInHour = null
}
