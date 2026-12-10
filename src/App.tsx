import { favoriteFor, favoriteFrom, removingFavorite, reopenedPlace as reopened, starTap, unsaveQuestion, updateFavorite, type FavoritePatch } from './lib/favorites'
import { backfillingAddress, identityOf, isSameNamedPlace, kept, type SpotMatches } from './lib/placeIdentity'
import { conflictMessage, conflicting, entryKeys, leftOnDevice, passAnswers, takingGuestDetails, withoutSetAside, type GuestConflict, type PendingRemoval } from './lib/guestImport'
import { ConfirmDialog } from './components/ConfirmDialog'
import type { User } from '@supabase/supabase-js'
import type { Map as MapboxMap } from 'mapbox-gl'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AccountButton, type SyncState } from './components/AccountButton'
import { CATEGORIES, CategoryChips } from './components/CategoryChips'
import { DirectionsPanel, type When } from './components/DirectionsPanel'
import { Icon } from './components/Icon'
import { SpeedLimitsLayer } from './components/SpeedLimitsLayer'
import { RoadCamerasLayer, useRouteCameras } from './components/RoadCamerasLayer'
import { TrafficCameraView } from './components/TrafficCameraView'
import type { RoadCamera } from './lib/roadCameras'
import { TransitLayer } from './components/TransitLayer'
import { TreeLayer } from './components/TreeLayer'
import { LayersControl } from './components/LayersControl'
import type { BaseMap, ResultPin } from './components/MapView'

// Mapbox GL is most of the JavaScript. Load it in parallel with the interface instead of before it.
import { MapBoundary } from './components/MapBoundary'

const MapView = lazy(() => import('./components/MapView').then((m) => ({ default: m.MapView })))
const IndoorLayer = lazy(() => import('./components/IndoorLayer').then((m) => ({ default: m.IndoorLayer })))
import { PlacePanel } from './components/PlacePanel'
import { Dock, type RailItem } from './components/Rail'
import { ResultsPanel } from './components/ResultsPanel'
import { RecentsPanel, SavedPanel } from './components/SavedPanel'
import { SearchCard } from './components/SearchCard'
import { useGeolocation } from './hooks/useGeolocation'
import { useRemoteControls } from './hooks/useRemoteControls'
import { AnnouncementBanner, Maintenance, MessageCard, UpdateNudge, UpdateRequired } from './components/RemoteGates'
import { allows } from './lib/remote'
import { prefers3D, setPrefers3D } from './lib/mapStyle'
import { VERSION_LABEL } from './lib/version'
import { config } from './lib/config'
import { listPlaces, photoTicketMsLeft, setPhotoTicketUser, toPlace, type NearbyPlace } from './lib/google'
import { retrieve, reverseGeocode } from './lib/mapbox'
import { deleteReport, fetchReports, flagReport, type Bounds, type TrafficReport } from './lib/reports'
import { fetchRoutes } from './lib/routing'
import { endedSession, persistedSession, sessionIdOf, signOut, supabase, tidiedAuthURL } from './lib/supabase'
import {
  claimLegacy, clearImportable, discardQuarantine, endAccount, fetchRemote, importable, listReadCount, setSessionCheck, loadLocal, loadRecord, mergeImportRecordingSpots, editLocal, syncAccount, ClockAhead,
  discardHeld, heldOffer, heldPending, StorageFailed, persistAccounts, markUserSignOut, userSignedOut, sessionTag, localKey, locked, pushRemote, quarantined, restoreHeld, editGuest, sweepHeld, importLanded, SyncConflict, verifyQuarantine, visibleSnapshot,
  type OwnedSnapshot, type Owner, type Snapshot,
} from './lib/sync'
import { newUUID, type FavoritePlace, type Place, type RecentSearch, type Route, type TravelMode } from './lib/types'
import { decodeView, encodeView, type Stop } from './lib/url'
import { forgetCamera, rememberCamera } from './lib/camera'

type View =
  | { kind: 'home' }
  | { kind: 'results'; query: string; label: string; back?: View }
  | { kind: 'place'; place: Place; back?: View }
  | { kind: 'directions'; stops: Stop[]; travel: TravelMode; back?: View }
  | { kind: 'saved' }
  | { kind: 'recents' }

const PANEL_WIDTH = 408
const EDGE = 16

function privateHistoryKey(): string | null {
  const state = history.state as { kovaView?: unknown; owner?: unknown } | null
  if (typeof state?.kovaView === 'string') return state.kovaView
  // Scrub URLs stored by the earlier per-account history format when opened.
  return typeof state?.owner === 'string' ? '' : null
}

function initialView(): View {
  return privateHistoryKey() === null ? viewFromURL() : { kind: 'home' }
}

function viewFromURL(): View {
  const v = decodeView(window.location.search)
  if (v.directions) return { kind: 'directions', stops: v.directions.stops, travel: v.directions.mode }
  if (v.search) return { kind: 'results', query: v.search, label: v.search }
  if (v.place) return { kind: 'place', place: v.place }
  return { kind: 'home' }
}

function usePrefersDark() {
  const [dark, setDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const on = (e: MediaQueryListEvent) => setDark(e.matches)
    mq?.addEventListener('change', on)
    return () => mq?.removeEventListener('change', on)
  }, [])
  return dark
}

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  // The saved places shown, and whose they are; they change together. Starts as the signed-out
  // copy and switches to the account's own copy once the session is known.
  const [owned, setOwned] = useState<OwnedSnapshot>(() => ({ owner: null, snap: loadLocal(null) }))
  const [importOffer, setImportOffer] = useState<Snapshot | null>(null)
  // Guest entries an import this session kept on this device (guestImport.withoutSetAside): not
  // offered again until the next session, or until they change. Cleared for another account.
  const setAside = useRef(new Set<string>())
  /** What the Saved banner offers to import: the guest copy without what was set aside. */
  const offerable = useCallback(() => withoutSetAside(importable(), setAside.current), [])
  // Guest favorites an import kept because the account holds the place under another name, emoji or
  // colour: one question for all of them (iOS pendingGuestConflict).
  const [conflict, setConflict] = useState<GuestConflict | null>(null)
  // Guest places imported (or a conflict answered with this browser's version) waiting for the server
  // to hold them, without Web Locks (iOS pendingGuestRemoval): `afterRead` is the sync read count
  // (listReadCount) once the change was stored, and only a pass that read the record after that
  // answers for it. Cleared when the account changes or signs out, as iOS clears it with the device
  // copy; a removal it no longer names is dropped.
  const guestRemoval = useRef<PendingRemoval | null>(null)
  // A favorite holding Home, Work or a custom name whose star was tapped: asked before it goes.
  const [pendingUnsave, setPendingUnsave] = useState<FavoritePlace | null>(null)
  const [legacyOffer, setLegacyOffer] = useState<Snapshot | null>(null)
  const [syncState, setSyncState] = useState<SyncState>('idle')
  const [view, setView] = useState<View>(initialView)
  const privateViews = useRef(new Map<string, { search: string; view: View }>())
  const poppedView = useRef<View | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [query, setQuery] = useState(() => {
    const v = initialView()
    return v.kind === 'results' ? v.query : v.kind === 'place' ? v.place.title : ''
  })
  const [results, setResults] = useState<NearbyPlace[] | 'loading' | 'error'>([])
  const [hovered, setHovered] = useState<string | null>(null)
  const [routes, setRoutes] = useState<Route[]>([])
  const [selectedRoute, setSelectedRoute] = useState(0)
  const [routeBusy, setRouteBusy] = useState(false)
  const [routeError, setRouteError] = useState<string | null>(null)
  const [webcam, setWebcam] = useState<RoadCamera | null>(null)
  const [modeTimes, setModeTimes] = useState<Partial<Record<TravelMode, number>>>({})
  const [when, setWhen] = useState<When>({ kind: 'now' })
  const [base, setBase] = useState<BaseMap>('default')
  const [traffic, setTraffic] = useState(false)
  const [speedLimits, setSpeedLimits] = useState(false)
  const [transitMap, setTransitMap] = useState(false)
  const [showReports, setShowReports] = useState(true)
  const [reports, setReports] = useState<TrafficReport[]>([])
  const [camera, setCamera] = useState<{ bounds: Bounds; center: { latitude: number; longitude: number }; zoom: number } | null>(null)
  const [flyTo, setFlyTo] = useState<{ latitude: number; longitude: number; zoom?: number } | null>(() => {
    const v = initialView()
    return v.kind === 'place' ? { latitude: v.place.latitude, longitude: v.place.longitude, zoom: 16 } : null
  })
  const [fitTo, setFitTo] = useState<Bounds | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [mapInstance, setMapInstance] = useState<MapboxMap | null>(null)
  const [is3D, setIs3D] = useState(prefers3D)
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < 760)
  const dark = usePrefersDark()
  const remote = useRemoteControls(user?.id ?? null)
  const can = (f: Parameters<typeof allows>[1]) => allows(remote.config, f)
  const syncOn = can('sync')
  const reportsOn = can('trafficReports')
  const indoorOn = can('indoorMaps')
  const speedOn = can('speedLimits')
  const trafficOn = can('trafficColoring')
  const transitOn = can('transit')
  const voiceOn = can('voiceGuidance')
  const placeLabelsOn = can('placeLabels')
  const ruralOn = can('ruralDetail')
  const treesOn = can('mapTrees')
  useEffect(() => {
    if (!voiceOn) window.speechSynthesis?.cancel()
  }, [voiceOn])
  const geo = useGeolocation()
  const pushTimer = useRef<number | null>(null)
  const syncIdentity = useRef<string | null>(null)
  syncIdentity.current = syncOn ? user?.id ?? null : null
  // Whose places should show. Until the owner's copy is loaded, nothing shows (never the previous one's).
  const owner: Owner = user?.id ?? null
  const snapshot = visibleSnapshot(owned, owner)
  const ownerRef = useRef<Owner>(null)
  const lastUserId = useRef<string | null>(null)
  const legacyClaimed = useRef(false)
  /** sessionTag of the current session, to recognise the user's own sign-out of it. */
  const sessionTagRef = useRef<string | null>(null)
  // Record writes check, inside the account lock, that the session they were made in is still the
  // one stored for this browser (a sign-out in any tab removes it first).
  useEffect(() => setSessionCheck((tag) => {
    const now = persistedSession()
    return !!now && sessionTag(now.userId, now.sessionId) === tag
  }), [])
  const reportsGen = useRef(0)
  /** The account whose server copy has been fetched and merged this session. Until then nothing is
   *  pushed for it (changes wait as unsent), so a copy that hasn't seen the server can't replace it. */
  const hydrated = useRef<string | null>(null)
  const [syncRevision, retrySync] = useState(0)
  useEffect(() => () => {
    if (pushTimer.current !== null) window.clearTimeout(pushTimer.current)
    pushTimer.current = null
  }, [user?.id, syncOn])

  useEffect(() => {
    const on = () => setIsNarrow(window.innerWidth < 760)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])

  const notify = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 3200)
  }, [])

  // ---- URL <-> view
  const userId = user?.id ?? null
  useEffect(() => {
    // Auth or popstate already owns this entry. Do not push a copy or leave a PKCE code behind.
    if (poppedView.current === view || tidiedAuthURL(window.location.href) !== null) return
    const key = privateHistoryKey()
    const previous = key === null ? undefined : privateViews.current.get(key)
    const search = encodeView(
      view.kind === 'directions'
        ? { directions: { stops: view.stops.filter((s) => s.kind === 'me' || Number.isFinite(s.place.latitude)), mode: view.travel } }
        : view.kind === 'place' ? { place: view.place }
        : view.kind === 'results' ? { search: view.query }
        : {},
    )
    const path = window.location.pathname
    if (userId && search) {
      if (previous?.search === search) return
      const entry = newUUID()
      // Browser history only gets a handle. Place names and coordinates stay in this tab's memory
      // so history, reloads and other accounts cannot retain a signed-in view.
      const entries = privateViews.current
      if (entries.size >= 100) entries.delete(entries.keys().next().value!)
      entries.set(entry, { search, view })
      if (search === window.location.search) history.replaceState({ kovaView: entry }, '', path)
      else history.pushState({ kovaView: entry }, '', path)
    } else if (key !== null && !previous) {
      history.replaceState(null, '', path + search)
    } else if (key !== null || search !== window.location.search) {
      history.pushState(null, '', path + search)
    }
  }, [view, userId])
  useEffect(() => {
    const onPop = () => {
      setRoutes([])
      const key = privateHistoryKey()
      const entry = key === null ? undefined : privateViews.current.get(key)
      const v: View = key === null ? viewFromURL() : entry?.view ?? { kind: 'home' }
      if (key !== null && !entry) history.replaceState(null, '', window.location.pathname)
      poppedView.current = v
      setView(v)
      setQuery(v.kind === 'results' ? v.query : v.kind === 'place' ? v.place.title : '')
      if (v.kind === 'place') setFlyTo({ latitude: v.place.latitude, longitude: v.place.longitude })
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // ---- auth + sync (same sync_snapshots row as the iPhone app)
  useEffect(() => {
    // The old shared key is resolved once (claimLegacy): always quarantined, whoever is signed in.
    const claim = () => {
      if (legacyClaimed.current) return
      legacyClaimed.current = true
      claimLegacy()
      setLegacyOffer(quarantined())
    }
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      const next = session?.user ?? null
      if (event === 'INITIAL_SESSION') claim()
      // Signing out leaves nothing of that account's places on this device (signOutClean has
      // already tried to send any unsynced change, and asked before dropping it).
      // The account signed in before: the one this page showed or, when a refresh refused the
      // stored session as the page started (before any account was shown), that session's.
      const ended = endedSession()
      const previous = lastUserId.current ?? (ended && ended.userId !== next?.id ? ended.userId : null)
      if (previous && previous !== next?.id) {
        if (pushTimer.current) window.clearTimeout(pushTimer.current)
        pushTimer.current = null
        if (event === 'SIGNED_OUT' || lastUserId.current === null) {
          // A session that expired on its own keeps the account's unsent edits aside (only those,
          // for 48 hours), to offer when this account signs in again. A sign-out the user asked for
          // (here or in another tab; it has already sent them or asked before dropping them), or a
          // session revoked by "sign out everywhere", leaves nothing of the account behind.
          const asked = userSignedOut(sessionTagRef.current) || (ended?.userId === previous && ended.revoked)
          void endAccount(previous, { hold: !asked }).then(({ lost }) => {
            if (lost) notify('Your session ended and this browser’s storage is full: changes to your saved places that hadn’t synced couldn’t be kept.')
          })
          forgetCamera(previous)
        }
        hydrated.current = null
        guestRemoval.current = null
        privateViews.current.clear()
        void setPhotoTicketUser(null)
        history.replaceState(null, '', window.location.pathname)
        // The lists can stay open because their data comes from the current owner.
        setView((v) => (v.kind === 'saved' || v.kind === 'recents' ? v : { kind: 'home' }))
        setRoutes([])
        setRouteError(null)
        setRouteBusy(false)
        setQuery('')
        setResults([])
        setFlyTo(null)
        setFitTo(null)
        setCamera(null)
        setMapInstance(null)
        setWebcam(null)
        setSyncState('idle')
      }
      lastUserId.current = next?.id ?? null
      ownerRef.current = lastUserId.current
      const sid = sessionIdOf(session?.access_token)
      sessionTagRef.current = next ? sessionTag(next.id, sid ?? '') : null
      setUser(next)
      // The sign-in redirect leaves the PKCE code (or "#") in the address bar; tidy it.
      const tidy = tidiedAuthURL(window.location.href)
      if (tidy !== null) history.replaceState(null, '', tidy)
    })
    return () => sub.subscription.unsubscribe()
  }, [])
  // A different account (or signing out) shows that owner's own copy, never the previous one.
  useEffect(() => {
    setOwned({ owner, snap: loadLocal(owner) })
    if (owner && !persistAccounts()) notify('This browser can’t keep saved-place changes after this tab closes: any not yet synced are lost then.')
    setAside.current = new Set()
    guestRemoval.current = null
    setConflict(null)
    setPendingUnsave(null)
    const offer = owner ? offerable() : null
    setImportOffer(offer)
    if (offer) notify('Places saved on this device while signed out can be added to your account from Saved.')
  }, [owner, notify, offerable])
  // Held edits past their 48 hours leave this browser at startup, whether or not that account
  // signs in again.
  useEffect(() => { void sweepHeld() }, [])
  // Another tab of this account (or, signed out, another signed-out tab) changed its places: show
  // (and edit from) that copy, so a change made here never starts from a stale one.
  useEffect(() => {
    const key = localKey(owner)
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea !== localStorage || (e.key !== key && e.key !== null)) return
      if (ownerRef.current !== owner) return
      setOwned((prev) => (prev.owner === owner ? { owner, snap: loadLocal(owner) } : prev))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [owner])
  /** One sync round for `id` (syncAccount): fetches first when asked, then sends unsent edits
   *  until the record is clean. Shows what landed. Throws when it couldn't finish. */
  const runSync = useCallback(async (id: string, fetchFirst = false) => {
    setSyncState('syncing')
    const session = sessionTagRef.current ?? ''
    // Show what is stored afterwards even when a push failed: a fetched server copy, merged with
    // this browser's unsent edits, is already in the record.
    const show = () => {
      if (ownerRef.current === id) setOwned((prev) => (prev.owner === id ? { owner: id, snap: loadRecord(id).local } : prev))
    }
    const rec = await syncAccount(id, {
      fetch: fetchRemote,
      push: pushRemote,
      current: () => syncIdentity.current === id && ownerRef.current === id,
      session,
      // Merged with the server copy: from now on edits may be pushed (and sign-out sends them).
      fetched: () => { if (ownerRef.current === id) hydrated.current = id },
    }, { fetchFirst }).finally(show)
    if (ownerRef.current !== id) return rec
    if (rec.base && verifyQuarantine(rec.base)) setLegacyOffer(null)
    setSyncState(rec.dirty ? 'error' : 'idle')
    return rec
  }, [])
  const syncFailed = useCallback((id: string, error: unknown) => {
    if (ownerRef.current !== id) return
    setSyncState(error instanceof ClockAhead ? 'clock' : 'error')
    if (error instanceof ClockAhead) notify('Your saved places can’t sync: this device’s clock is ahead. Check its date and time.')
  }, [notify])
  /** Unsent edits kept from a session that expired: offered once, in one tab only, after the first
   *  sync, and added to the current copy (with anything else unsent) before the held copy goes. */
  const offerHeld = useCallback(async (id: string) => {
    if (!heldPending(id)) return // nothing held: no lock needed
    await locked(`kova-held:${id}`, async () => {
      // A read-only snapshot of what is held, read once under the account lock (released before
      // asking); the answer is checked against it under that lock again (restoreHeld /
      // discardHeld), so a change meanwhile (another tab, an expiry) wins.
      const offer = await heldOffer(id)
      if (!offer || ownerRef.current !== id) return
      const session = sessionTagRef.current ?? ''
      if (window.confirm('Some changes to your saved places weren’t sent before your session ended. Add them to your account now?')) {
        const rec = await restoreHeld(id, offer, session).catch((error: unknown) => {
          // Storage full: nothing was changed and the held changes stay, offered again next time.
          if (error instanceof StorageFailed && ownerRef.current === id) notify('This browser’s storage is full, so those changes couldn’t be added. They’re kept, and offered again the next time this page opens.')
          return null
        })
        if (!rec) return
        if (ownerRef.current === id) setOwned((prev) => (prev.owner === id ? { owner: id, snap: rec.local } : prev))
        if (syncIdentity.current === id) await runSync(id).catch((error: unknown) => syncFailed(id, error))
      } else if (window.confirm('Discard those changes? Cancel keeps them to offer next time (for up to 48 hours).')) {
        await discardHeld(id, offer)
      }
    }, { ifAvailable: true })
  }, [runSync, syncFailed, notify])
  useEffect(() => {
    if (!owner || !syncOn) return
    const id = owner
    let cancelled = false
    let retry: number | null = null
    let attempt = 0
    const run = () => {
      runSync(id, true)
        .then(() => {
          if (cancelled || ownerRef.current !== id) return
          hydrated.current = id
          void offerHeld(id)
        })
        .catch((error: unknown) => {
          if (cancelled) return
          syncFailed(id, error)
          // Keep trying (2 s, 5 s, 15 s, 30 s, then every minute); edits wait as unsent meanwhile.
          retry = window.setTimeout(run, [2_000, 5_000, 15_000, 30_000][attempt++] ?? 60_000)
        })
    }
    run()
    return () => {
      cancelled = true
      if (retry) window.clearTimeout(retry)
    }
  }, [owner, syncOn, syncRevision, runSync, offerHeld, syncFailed])
  const commit = useCallback((update: (s: Snapshot) => Partial<Snapshot>, expectedOwner?: string) => {
    // The owner of this render: a change made for an account that is no longer signed in is dropped.
    const who = owner
    // A caller that read `ownerRef` (import, the conflict choice) names the account it means: in the
    // moment after another tab's sign-in moves `ownerRef` but before this render catches up, the
    // change would land in the render's account while what follows reads the new one. Dropped.
    if (expectedOwner !== undefined && who !== expectedOwner) return Promise.resolve(false)
    if (!who) {
      // Applied to the stored signed-out copy under the guest lock (editGuest), never this tab's
      // in-memory one, so another signed-out tab's places are kept.
      return editGuest(update).then((snap) => {
        if (ownerRef.current === null) setOwned((prev) => (prev.owner === null ? { owner: null, snap } : prev))
        return true
      })
    }
    // An account's copy changes from the stored copy, inside its lock (editLocal), so another
    // tab's edit is never undone by this tab's older state.
    // Resolves true once the change is stored (false: storage full, or the session ended first).
    return editLocal(who, update, undefined, sessionTagRef.current ?? '').then((rec) => {
      if (ownerRef.current !== who) return true
      setOwned((prev) => (prev.owner === who ? { owner: who, snap: rec.local } : prev))
      if (!syncOn) return true
      if (pushTimer.current) window.clearTimeout(pushTimer.current)
      pushTimer.current = window.setTimeout(() => {
        pushTimer.current = null
        if (syncIdentity.current !== who) return
        // Not merged with the server copy yet: the edit waits, and the first sync applies it to the
        // server copy instead of replacing it.
        if (hydrated.current !== who) return
        runSync(who).catch((error: unknown) => {
          if (ownerRef.current !== who) return
          syncFailed(who, error)
          if (error instanceof SyncConflict) retrySync((n) => n + 1)
        })
      }, 800)
      return true
    }, (error: unknown) => {
      // Storage full: the edit wasn't kept, and the earlier copy is untouched. A session that ended
      // first drops the edit with the account's copy, silently.
      if (error instanceof StorageFailed && ownerRef.current === who) notify('This browser’s storage is full, so that change wasn’t saved.')
      return false
    })
  }, [owner, syncOn, runSync, syncFailed])
  // Places saved while signed out join an account only when the user asks.
  const importGuestPlaces = useCallback(async () => {
    // Exactly what the offer showed (ids and content), never places saved since: those stay in the
    // signed-out copy and are offered again afterwards.
    const incoming = importOffer
    if (!incoming || !ownerRef.current) return
    // The guest copy goes only once the account's copy holding them is stored. `spots`: which
    // account favorite each guest copy it skipped at one spot was matched to (iOS importFavorites'
    // return), resolved against the account's copy the import was applied to: what `kept`,
    // `conflicting` and the choice resolve those copies to. Only this call holds it (and the
    // question it asks), so it never reaches another account.
    const importedInto = ownerRef.current
    let spots: SpotMatches = {}
    const stored = await commit((s) => {
      const merged = mergeImportRecordingSpots(s, incoming)
      spots = merged.spots
      return { favorites: merged.snapshot.favorites, recents: merged.snapshot.recents }
    }, importedInto)
    if (!stored) return
    const id = ownerRef.current
    if (!id || id !== importedInto) return
    // What the account now holds: its stored copy, or without Web Locks (the account's copy lives
    // only in this tab's memory) the server copy a clean sync returned holding every imported place.
    let holds: Snapshot = loadRecord(id).local
    if (!persistAccounts()) {
      // Only a pass that read the record after the import was stored answers for it.
      const pending: PendingRemoval = { accountID: id, afterRead: listReadCount() }
      guestRemoval.current = pending
      const rec = syncOn && hydrated.current === id ? await runSync(id).catch(() => null) : null
      const answers = passAnswers(pending, guestRemoval.current, ownerRef.current, rec)
      if (guestRemoval.current === pending) guestRemoval.current = null
      if (!answers || !rec || rec.dirty || !rec.base || !importLanded(rec.base, incoming)) {
        if (ownerRef.current !== id) return
        // Added, not yet confirmed by the server: not offered again this session.
        for (const key of entryKeys(incoming)) setAside.current.add(key)
        setImportOffer(offerable())
        notify('Added. This browser keeps its signed-out copy of these places until they reach your account.')
        return
      }
      holds = rec.base
    }
    // Only what was imported and the account really holds leaves the guest copy (iOS
    // SyncCoordinator.kept): a place another signed-out tab saved meanwhile, a guest copy whose own
    // name, emoji or colour differs from the account's, an address skipped as renamed at one spot,
    // and a recent pushed past the newest 30 stay.
    const held = kept(incoming, holds.favorites, holds.recents, spots)
    await clearImportable({ ...incoming, favorites: held.favorites, recents: held.recents })
    // Signed out or another account meanwhile: its question (and the matches) aren't asked there.
    if (ownerRef.current !== id) return
    // What stayed is kept on this device and not offered again this session (only a place saved
    // since is). A details conflict gets iOS's choice instead.
    const left = leftOnDevice(incoming, held)
    for (const key of entryKeys(left)) setAside.current.add(key)
    setImportOffer(offerable())
    const count = left.favorites.length + left.recents.length
    if (count > 0) notify(`Added. ${count} kept on this device.`)
    setConflict(conflicting(incoming.favorites, holds.favorites, spots))
  }, [importOffer, commit, syncOn, runSync, notify, offerable])
  const discardGuestPlaces = useCallback(async () => {
    const shown = importOffer ?? offerable()
    if (shown) await clearImportable(shown)
    setImportOffer(offerable())
  }, [importOffer, offerable])
  /** The conflict question answered (iOS keepAccountVersion / useGuestVersion /
   *  declineGuestConflict). "Keep account version" takes those guest copies off; "Use this
   *  browser's version" gives the account's copies their details (takingGuestDetails), then takes
   *  off the guest copies the account now holds (kept), once stored (and, without Web Locks, once
   *  the server holds them). "Not now" leaves both as they are, offered again next session. */
  const resolveConflict = useCallback(async (answered: GuestConflict, choice: 'account' | 'guest' | 'later') => {
    setConflict((c) => (c === answered ? null : c))
    const id = ownerRef.current
    if (choice === 'later' || !id) return
    let leaving = answered.favorites
    if (choice === 'guest') {
      const stored = await commit((s) => ({ favorites: takingGuestDetails(s.favorites, answered.favorites, answered.spots) }), id)
      if (!stored || ownerRef.current !== id) return
      let holds = loadRecord(id).local
      if (!persistAccounts()) {
        // A sync already out with the server read the record before this choice was stored: what
        // it agrees on lacks the new details, so only a pass that read it afterwards answers.
        const pending: PendingRemoval = { accountID: id, afterRead: listReadCount() }
        guestRemoval.current = pending
        const rec = syncOn && hydrated.current === id ? await runSync(id).catch(() => null) : null
        const answers = passAnswers(pending, guestRemoval.current, ownerRef.current, rec)
        if (guestRemoval.current === pending) guestRemoval.current = null
        if (!answers || !rec || rec.dirty || !rec.base) return
        holds = rec.base
      }
      leaving = kept({ favorites: answered.favorites, recents: [] }, holds.favorites, [], answered.spots).favorites
    }
    // Only these guest copies go, and only while unchanged (clearImportable).
    if (leaving.length) await clearImportable({ favorites: leaving, recents: [], updatedAt: importable()?.updatedAt ?? '' })
    setImportOffer(offerable())
  }, [commit, syncOn, runSync, offerable])
  /** Sign-out: any change of this account's that hasn't reached the server is sent first; if that
   *  fails the user is asked before it is dropped. Then the account's copy leaves this device. */
  const signOutClean = useCallback(async () => {
    const id = user?.id
    if (!id || ownerRef.current !== id) return
    const stopPushTimer = () => {
      if (pushTimer.current !== null) window.clearTimeout(pushTimer.current)
      pushTimer.current = null
    }
    stopPushTimer()
    // Send what is unsent (from any tab) first, for up to 5 seconds.
    let unsent = loadRecord(id).dirty
    if (unsent && syncOn && hydrated.current === id) {
      let timer: number | undefined
      unsent = await Promise.race([
        runSync(id).then((rec) => rec.dirty, () => true),
        new Promise<boolean>((done) => { timer = window.setTimeout(() => done(true), 5_000) }),
      ])
      window.clearTimeout(timer)
    }
    if (ownerRef.current !== id) return
    if (unsent && !window.confirm('Some changes to your saved places haven’t synced yet. Sign out anyway? They will be removed from this browser.')) return
    if (ownerRef.current === id) {
      stopPushTimer()
      markUserSignOut(sessionTagRef.current ?? sessionTag(id, ''))
      await signOut()
    }
  }, [user, syncOn, runSync])
  // A signed-in user's photos spend from their own budget (a photo ticket for a 4-hour window),
  // renewed just after each window ends while the page stays open. A fetch that fails (offline, the proxy busy)
  // is retried after 5 s, 15 s, 1 min, then every 5 min, and at once when the browser comes back
  // online, so photos don't stay on the anonymous allowance until the next day.
  useEffect(() => {
    const id = user?.id ?? null
    if (!id) {
      void setPhotoTicketUser(null)
      return
    }
    let t = 0
    let attempt = 0
    let stopped = false
    const renew = async () => {
      window.clearTimeout(t)
      const done = await setPhotoTicketUser(id)
      if (stopped) return
      window.clearTimeout(t)
      if (done) {
        attempt = 0
        // Every window while the page stays open, not just the first (the proxy accepts the
        // previous window's ticket for 15 minutes, so the renewal 30 s after it ends is in time).
        // From the proxy's secondsLeft on this page's monotonic clock, not the device's date.
        t = window.setTimeout(renew, Math.max(30_000, (photoTicketMsLeft() ?? 3_600_000) + 30_000))
      } else {
        t = window.setTimeout(renew, [5_000, 15_000, 60_000][attempt++] ?? 300_000)
      }
    }
    const online = () => void renew()
    // A tab left in the background (or a laptop asleep) may have slept through its renewal timer:
    // check again when it is shown. renew() only asks the proxy when the ticket has run out.
    const visible = () => { if (document.visibilityState === 'visible') void renew() }
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', visible)
    void renew()
    return () => {
      stopped = true
      window.clearTimeout(t)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [user?.id])
  const discardLegacyPlaces = useCallback(() => {
    discardQuarantine()
    setLegacyOffer(null)
  }, [])
  const addRecent = useCallback((place: Place) => {
    commit((s) => {
      const entry: RecentSearch = { id: newUUID(), title: place.title, subtitle: place.subtitle, latitude: place.latitude, longitude: place.longitude, date: new Date().toISOString() }
      // The strict place rule, as a sync merge uses: another name at the spot is another place.
      return { recents: [entry, ...s.recents.filter((r) => !isSameNamedPlace(identityOf(r), identityOf(entry)))].slice(0, 30) }
    })
  }, [commit])

  // ---- traffic reports (signed in only, per RLS)
  const reloadReports = useCallback(() => {
    // A reply for an earlier account or view is dropped: only the latest request may set reports.
    const gen = ++reportsGen.current
    if (!user || !camera || !showReports || !reportsOn || camera.zoom < 10) return setReports([])
    fetchReports(camera.bounds, user.id).then((r) => { if (gen === reportsGen.current) setReports(r) }).catch(() => {})
  }, [user, camera, showReports, reportsOn])
  useEffect(() => {
    reloadReports()
    const t = window.setInterval(reloadReports, 60_000)
    return () => window.clearInterval(t)
  }, [reloadReports])

  // ---- navigation helpers
  const openPlace = useCallback((place: Place, opts: { back?: View; fly?: boolean } = {}) => {
    setRoutes([])
    setCollapsed(false)
    setView({ kind: 'place', place, back: opts.back })
    setQuery(place.title)
    if (opts.fly !== false) setFlyTo({ latitude: place.latitude, longitude: place.longitude, zoom: 16 })
    addRecent(place)
  }, [addRecent])

  const runSearch = useCallback((q: string, label = q) => {
    setRoutes([])
    setCollapsed(false)
    setQuery(label === q ? q : label)
    setView({ kind: 'results', query: q, label })
  }, [])

  // Results: fetch for the current map area when the query or (on first load) camera is known.
  const resultsQuery = view.kind === 'results' ? view.query : null
  const cameraReady = camera !== null
  useEffect(() => {
    if (!resultsQuery || !cameraReady || !camera) return
    let cancelled = false
    setResults('loading')
    const { bounds, center } = camera
    const radius = Math.min(30000, Math.max(500, ((bounds.north - bounds.south) * 111_320) / 2))
    listPlaces(resultsQuery, center, radius)
      .then((r) => {
        if (cancelled) return
        setResults(r)
        if (r.length) {
          const lats = r.map((p) => p.location.latitude), lngs = r.map((p) => p.location.longitude)
          setFitTo({ south: Math.min(...lats), north: Math.max(...lats), west: Math.min(...lngs), east: Math.max(...lngs) })
        }
      })
      .catch(() => !cancelled && setResults('error'))
    return () => { cancelled = true }
    // Only re-run when the query changes or the camera first becomes known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resultsQuery, cameraReady])

  const resultPins: ResultPin[] = useMemo(
    () => (view.kind === 'results' && Array.isArray(results) ? results.map((r) => ({ id: r.id, place: toPlace(r), label: r.displayName?.text ?? '' })) : []),
    [view.kind, results],
  )

  const onMapClick = useCallback(async (latitude: number, longitude: number) => {
    if (view.kind === 'directions') return
    const pin: Place = { title: 'Dropped pin', subtitle: `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`, latitude, longitude }
    setCollapsed(false)
    setView({ kind: 'place', place: pin, back: view.kind === 'results' ? view : undefined })
    const named = await reverseGeocode(latitude, longitude)
    setView((v) => (v.kind === 'place' && v.place === pin ? { ...v, place: { ...named, title: named.title === 'Dropped pin' ? 'Dropped pin' : named.title } } : v))
  }, [view])

  // ---- favorites
  // The nearest saved place by the star's rule (placeIdentity.starMatch): a bank at a saved
  // dentist's spot isn't the dentist, nor a map tap on another branch 60 m away.
  // A place opened from a favorite (its pin, Saved, the search card) acts on that favorite while it
  // exists (favorites.favoriteFor), so two copies holding different roles each open their own.
  const favoriteOf = useCallback((p: Place | null) => (p ? favoriteFor(snapshot.favorites, p) : undefined), [snapshot.favorites])
  const unsave = (favorite: FavoritePlace) => {
    commit((s) => ({ favorites: removingFavorite(s.favorites, favorite.id) }))
    notify('Removed from Saved')
  }
  const toggleFavorite = (place: Place) => {
    // Home, Work or a custom name is asked about first (iOS toggleUnlessConfirming).
    const tap = starTap(favoriteOf(place))
    if (tap.kind === 'confirm') return setPendingUnsave(tap.favorite)
    if (tap.kind === 'unsave') return unsave(tap.favorite)
    commit((s) => ({ favorites: [...s.favorites, favoriteFrom(place)] }))
    notify(user ? 'Saved. It will appear on your iPhone too.' : 'Saved on this device. Sign in to sync it.')
  }
  const cancelUnsave = useCallback(() => setPendingUnsave(null), [])
  const cancelConflict = useCallback(() => { if (conflict) void resolveConflict(conflict, 'later') }, [conflict, resolveConflict])
  const editFavorite = (place: Place, patch: FavoritePatch) => {
    const existing = favoriteOf(place)
    if (!existing) return
    // Edited from an address result it was saved from before `isAddress` existed (the same title and
    // subtitle within 10 m): it is written as the address it is (placeIdentity.backfillingAddress),
    // so the next sync's strict collapse merges it with any copy saved since as an address. Only on
    // this explicit edit, never on a passive view, and never for a business under another subtitle.
    commit((s) => ({ favorites: updateFavorite(backfillingAddress(s.favorites, place, existing.id) ?? s.favorites, existing.id, patch) }))
  }

  // ---- directions
  const needsFix = view.kind === 'directions' && view.stops.some((s) => s.kind === 'me')
  // Cameras, tolls, lights and stop signs along the driving route shown, as on iPhone's drive.
  const routeCameras = useRouteCameras(view.kind === 'directions' ? routes[selectedRoute] ?? null : null, !remote.maintenance && !remote.updateRequired)
  const closeWebcam = useCallback(() => setWebcam(null), [])
  useEffect(() => {
    if (needsFix && !geo.fix && !geo.busy && !geo.error) geo.locate()
  }, [needsFix, geo])
  const resolvedStops: Place[] | null = useMemo(() => {
    if (view.kind !== 'directions') return null
    const out: Place[] = []
    for (const s of view.stops) {
      if (s.kind === 'me') {
        if (!geo.fix) return null
        out.push({ title: 'Your location', subtitle: '', latitude: geo.fix.latitude, longitude: geo.fix.longitude })
      } else {
        if (!Number.isFinite(s.place.latitude)) return null
        out.push(s.place)
      }
    }
    return out.length >= 2 ? out : null
  }, [view, geo.fix])
  const travel = view.kind === 'directions' ? view.travel : null
  useEffect(() => {
    if (!resolvedStops || !travel) return
    if (travel === 'transit' && !transitOn) {
      setRoutes([])
      setRouteBusy(false)
      setRouteError('Transit is paused right now')
      return
    }
    const controller = new AbortController()
    setRouteBusy(true)
    setRouteError(null)
    fetchRoutes(resolvedStops, travel, controller.signal, when, { speedLimits: speedOn, trafficColoring: trafficOn, transit: transitOn })
      .then((r) => {
        if (controller.signal.aborted) return
        setRoutes(r)
        setSelectedRoute(0)
        setModeTimes((t) => ({ ...t, [travel]: r[0].durationSeconds }))
      })
      .catch((e) => {
        if (controller.signal.aborted) return
        setRoutes([])
        setRouteError((e as Error).message)
      })
      .finally(() => !controller.signal.aborted && setRouteBusy(false))
    return () => controller.abort()
  }, [resolvedStops, travel, when, speedOn, trafficOn, transitOn])
  // Times under each mode icon, like Google's mode row.
  useEffect(() => {
    if (!resolvedStops) return setModeTimes({})
    const controller = new AbortController()
    setModeTimes({})
    const modes: TravelMode[] = resolvedStops.length === 2 ? ['driving', 'transit', 'walking', 'cycling'] : ['driving', 'walking', 'cycling']
    for (const m of modes.filter((m) => m !== 'transit' || transitOn)) {
      fetchRoutes(resolvedStops, m, controller.signal, when, { speedLimits: speedOn, trafficColoring: trafficOn, transit: transitOn })
        .then((r) => !controller.signal.aborted && setModeTimes((t) => ({ ...t, [m]: r[0].durationSeconds })))
        .catch(() => {})
    }
    return () => controller.abort()
  }, [resolvedStops, when, speedOn, trafficOn, transitOn])

  const startDirections = (to?: Place) => {
    setCollapsed(false)
    const back = view.kind === 'home' ? undefined : view
    const dest: Stop = to ? { kind: 'place', place: to } : { kind: 'place', place: { title: '', subtitle: '', latitude: NaN, longitude: NaN } }
    setView({ kind: 'directions', stops: [{ kind: 'me' }, dest], travel: 'driving', back })
  }

  const closePanel = () => {
    setRoutes([])
    setQuery('')
    setView({ kind: 'home' })
  }
  const goBack = () => {
    setRoutes([])
    const back = 'back' in view ? view.back : undefined
    if (back) {
      setView(back)
      setQuery(back.kind === 'results' ? back.label : back.kind === 'place' ? back.place.title : '')
    } else closePanel()
  }

  // Esc closes like Google Maps; while a confirmation is open, Esc answers that instead (ConfirmDialog).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && view.kind !== 'home' && !pendingUnsave && !conflict && document.activeElement?.tagName !== 'INPUT') goBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  useEffect(() => {
    if (geo.fix && view.kind === 'home') setFlyTo({ latitude: geo.fix.latitude, longitude: geo.fix.longitude, zoom: 15 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geo.fix])

  const panelOpen = view.kind !== 'home' && !collapsed
  const leftInset = isNarrow ? 0 : (panelOpen ? EDGE + PANEL_WIDTH : 0)
  const selected = view.kind === 'place' ? view.place : null
  const directionsError = routeError ?? (needsFix && !geo.fix && !geo.busy ? geo.error ?? 'Allow location access, or choose a starting point.' : null)
  const activeChip = view.kind === 'results' ? CATEGORIES.find((c) => c.query === view.query)?.label ?? null : null

  return (
    <div className={'app' + (panelOpen ? ' panel-open' : '') + (view.kind === 'directions' ? ' directions-mode' : '')}>
      <MapBoundary
        onFail={() => {
          // No map means no camera; search around the user's position, or midtown Manhattan like the map's start.
          const c = geo.fix ?? { latitude: 40.7484, longitude: -73.9857 }
          setCamera((cur) => cur ?? { center: c, zoom: 13, bounds: { south: c.latitude - 0.04, north: c.latitude + 0.04, west: c.longitude - 0.06, east: c.longitude + 0.06 } })
        }}
      >
      <Suspense fallback={<div className="map map-loading" aria-hidden />}>
      <MapView
        key={owner ?? 'guest'}
        cameraOwner={owner}
        base={base}
        dark={dark}
        traffic={traffic && trafficOn} trafficColoring={trafficOn}
        ruralDetail={ruralOn} placeLabels={placeLabelsOn}
        selected={selected}
        results={resultPins}
        hoveredResult={hovered}
        favorites={snapshot.favorites}
        routes={routes}
        selectedRoute={selectedRoute}
        stops={view.kind === 'directions' ? resolvedStops ?? [] : []}
        user={geo.fix}
        reports={showReports ? reports : []}
        flyTo={flyTo}
        fitTo={fitTo}
        leftInset={leftInset}
        onSelectRoute={setSelectedRoute}
        onReportDelete={(id) => deleteReport(id).then(reloadReports).catch(() => notify('Could not remove the report.'))}
        onReportFlag={(id) => user && flagReport(id, user.id).then(() => { notify('Thanks, flagged.'); reloadReports() }).catch(() => notify('Already flagged, or not allowed.'))}
        onMoveEnd={(bounds, center, zoom) => {
          if (lastUserId.current !== owner) return
          rememberCamera({ ...center, zoom }, owner)
          setCamera({ bounds, center, zoom })
        }}
        onMapClick={onMapClick}
        onPoiClick={(p) => openPlace(p, { back: view.kind === 'results' ? view : undefined, fly: false })}
        onResultClick={(id) => {
          const r = Array.isArray(results) ? results.find((x) => x.id === id) : undefined
          if (r && view.kind === 'results') openPlace(toPlace(r), { back: view, fly: false })
        }}
        onReady={setMapInstance}
      />
      {mapInstance && <TreeLayer map={mapInstance} enabled={treesOn && base !== 'satellite' && !remote.maintenance && !remote.updateRequired} />}
      {mapInstance && <TransitLayer map={mapInstance} enabled={transitMap && transitOn && !remote.maintenance && !remote.updateRequired} />}
      {mapInstance && <RoadCamerasLayer map={mapInstance} data={routeCameras} onOpenWebcam={setWebcam} />}
      {mapInstance && <SpeedLimitsLayer map={mapInstance} enabled={speedLimits && speedOn && !remote.maintenance && !remote.updateRequired} />}
      {mapInstance && <IndoorLayer map={mapInstance} enabled={indoorOn} placeLabels={placeLabelsOn} dark={dark && base !== 'satellite'} left={(isNarrow ? 8 : leftInset + 16) + (isNarrow ? 72 : 92)} />}
      </Suspense>
      </MapBoundary>


      {view.kind !== 'directions' && (
        <div className="search-wrap" style={{ left: isNarrow ? 8 : EDGE + 16 }}>
          <SearchCard
            value={query}
            near={camera?.center ?? geo.fix}
            favorites={snapshot.favorites}
            recents={snapshot.recents}
            showClose={view.kind !== 'home'}
            onValue={setQuery}
            onSuggestion={async (s) => {
              if (s.kind === 'category') return runSearch(s.name)
              try { openPlace(await retrieve(s)) } catch { notify('Could not open that place.') }
            }}
            onSubmit={(q) => runSearch(q)}
            onFavorite={(f) => openPlace(reopened(f))}
            onRecent={(r) => openPlace(r)}
            onDirections={() => startDirections()}
            onClose={closePanel}
            onCategory={(label, q) => runSearch(q, label)}
            accessory={isNarrow ? <span className="search-account"><AccountButton user={user} syncState={syncState} syncOn={syncOn} onSignOut={signOutClean} /></span> : undefined}
          />
          {!panelOpen && (
            <div className="dock">
              <Dock active={view.kind === 'saved' || view.kind === 'recents' ? (view.kind as RailItem) : null} savedCount={snapshot.favorites.length} onSelect={(item) => { setCollapsed(false); setRoutes([]); setView(view.kind === item ? { kind: 'home' } : { kind: item }) }} />
              <CategoryChips active={activeChip} onPick={(label, q) => runSearch(q, label)} />
            </div>
          )}
        </div>
      )}

      {view.kind !== 'home' && (
        <aside className={'side-panel' + (collapsed ? ' collapsed' : '') + (view.kind === 'directions' ? ' with-header' : '')} style={isNarrow ? undefined : { left: EDGE, width: PANEL_WIDTH }} aria-label="Details">
          {view.kind === 'directions' && (
            <div className="dir-header">
              <button className="icon-btn" onClick={goBack} aria-label="Close directions"><Icon name="close" /></button>
              <strong>Directions</strong>
            </div>
          )}
          {view.kind !== 'directions' && 'back' in view && view.back && (
            <button className="back-btn" onClick={goBack}><Icon name="arrow_back" size={18} /> Back to {view.back.kind === 'results' ? view.back.label : 'results'}</button>
          )}
          {view.kind === 'results' && (
            <ResultsPanel
              title={`${view.label} near ${camera ? 'this area' : 'you'}`}
              results={results}
              hovered={hovered}
              onHover={setHovered}
              onPick={(r) => openPlace(toPlace(r), { back: view })}
              onDirections={(r) => startDirections(toPlace(r))}
            />
          )}
          {view.kind === 'place' && (
            <PlacePanel
              place={view.place}
              favorite={favoriteOf(view.place)}
              onDirections={() => startDirections(view.place)}
              onToggleFavorite={() => toggleFavorite(view.place)}
              onEditFavorite={(patch) => editFavorite(view.place, patch)}
              onNearby={(p) => { setFlyTo({ latitude: p.latitude, longitude: p.longitude, zoom: 16 }); runSearch('restaurants', 'Restaurants') }}
              onToast={notify}
            />
          )}
          {view.kind === 'directions' && (
            <DirectionsPanel
              transitAvailable={transitOn}
              speedLimitsAvailable={speedOn}
              trafficAvailable={trafficOn}
              stops={view.stops}
              routes={routes}
              selectedRoute={selectedRoute}
              mode={view.travel}
              busy={routeBusy || (needsFix && !geo.fix && geo.busy)}
              error={directionsError}
              near={camera?.center ?? geo.fix}
              when={when}
              modeTimes={modeTimes}
              onStops={(stops) => { setRoutes([]); setView({ ...view, stops }) }}
              onMode={(t) => { setRoutes([]); setView({ ...view, travel: t }) }}
              onWhen={setWhen}
              onSelectRoute={setSelectedRoute}
              onToast={notify}
              cameras={routeCameras.onRoute}
              camerasPending={routeCameras.active ? routeCameras.pending : undefined}
              camerasUnchecked={routeCameras.unchecked}
              camerasCheckedMeters={routeCameras.checkedMeters}
              webcams={routeCameras.webcams}
              onOpenWebcam={setWebcam}
            />
          )}
          {view.kind === 'saved' && (
            <SavedPanel
              favorites={snapshot.favorites}
              signedIn={!!user}
              importCount={importOffer ? importOffer.favorites.length + importOffer.recents.length : 0}
              onImport={importGuestPlaces}
              onDiscardImport={discardGuestPlaces}
              legacyCount={legacyOffer ? legacyOffer.favorites.length + legacyOffer.recents.length : 0}
              onDiscardLegacy={discardLegacyPlaces}
              onPick={(f) => openPlace(reopened(f), { back: { kind: 'saved' } as View })}
              onRemove={(f) => commit((s) => ({ favorites: s.favorites.filter((x) => x.id !== f.id) }))}
            />
          )}
          {view.kind === 'recents' && (
            <RecentsPanel recents={snapshot.recents} onPick={(r) => openPlace(r)} onClear={() => commit(() => ({ recents: [] }))} />
          )}
        </aside>
      )}
      {view.kind !== 'home' && !isNarrow && (
        <button className="collapse-tab" style={{ left: collapsed ? 0 : EDGE + PANEL_WIDTH }} onClick={() => setCollapsed((c) => !c)} aria-label={collapsed ? 'Expand side panel' : 'Collapse side panel'} title={collapsed ? 'Expand side panel' : 'Collapse side panel'}>
          <Icon name={collapsed ? 'arrow_right' : 'arrow_left'} />
        </button>
      )}

      <div className="top-right">
        <a className="get-app-pill" href={config.testFlightURL} target="_blank" rel="noreferrer"><Icon name="smartphone" size={18} /> Get the iPhone app</a>
        <AccountButton user={user} syncState={syncState} syncOn={syncOn} onSignOut={signOutClean} />
      </div>

      <div className="map-controls">
        <button className={'ctrl ctrl-3d' + (is3D ? ' on' : '')} aria-pressed={is3D} onClick={() => {
          const next = !is3D
          setIs3D(next)
          setPrefers3D(next)
          mapInstance?.easeTo({ pitch: next ? 55 : 0, duration: 600 })
        }} aria-label={is3D ? 'Show the map flat (2D)' : 'Show buildings in 3D'} title={is3D ? '2D map' : '3D map'}>{is3D ? '2D' : '3D'}</button>
        <button className="ctrl" onClick={geo.locate} disabled={geo.busy} aria-label="Show your location" title="Show your location"><Icon name={geo.fix ? 'my_location' : 'location_searching'} /></button>
        <div className="ctrl-group">
          <button className="ctrl" onClick={() => mapInstance?.zoomIn()} aria-label="Zoom in"><Icon name="add" /></button>
          <button className="ctrl" onClick={() => mapInstance?.zoomOut()} aria-label="Zoom out"><Icon name="remove" /></button>
        </div>
      </div>

      {base !== 'satellite' && !isNarrow && camera && camera.zoom >= 14 && !!mapInstance?.getLayer('kova-unpaved-roads') && <div className="surface-key" title="Only roads explicitly tagged unpaved by the map provider are marked. Other surfaces may be unknown."><i />Mapped unpaved roads</div>}
      <div className="layers-wrap" style={{ left: (isNarrow ? 8 : leftInset + 16) }}>
        <LayersControl version={VERSION_LABEL} transitAvailable={transitOn} transit={transitMap} onTransit={setTransitMap} speedLimitsAvailable={speedOn} trafficAvailable={trafficOn} speedLimits={speedLimits} onSpeedLimits={setSpeedLimits} base={base} traffic={traffic} reports={showReports && reportsOn} reportsAvailable={reportsOn} signedIn={!!user} onBase={setBase} onTraffic={setTraffic} onReports={setShowReports} />
      </div>

      <div className="banners" style={{ left: isNarrow ? 8 : leftInset + 16 }}>
        {remote.announcement && <AnnouncementBanner a={remote.announcement} onDismiss={remote.dismissAnnouncement} />}
        {remote.updateNudge && <UpdateNudge message={remote.config.latestVersion.message} onDismiss={remote.dismissUpdate} />}
      </div>

      {toast && <div className="toast" role="status">{toast}</div>}
      {pendingUnsave && (() => {
        const q = unsaveQuestion(pendingUnsave)
        return (
          <ConfirmDialog title={q.title} message={q.message} onCancel={cancelUnsave} actions={[
            { label: 'Cancel', onClick: cancelUnsave },
            { label: 'Remove', kind: 'destructive', onClick: () => { setPendingUnsave(null); unsave(pendingUnsave) } },
          ]} />
        )
      })()}
      {!pendingUnsave && conflict && (
        <ConfirmDialog title="Already in your account" message={conflictMessage(conflict)} onCancel={cancelConflict} actions={[
          { label: 'Not now', onClick: cancelConflict },
          { label: 'Use this browser’s version', onClick: () => void resolveConflict(conflict, 'guest') },
          { label: 'Keep account version', kind: 'primary', onClick: () => void resolveConflict(conflict, 'account') },
        ]} />
      )}
      {webcam && <TrafficCameraView camera={webcam} onClose={closeWebcam} />}

      {/* Tower gates. Update-required wins over maintenance; messages never sit on top of either. */}
      {remote.updateRequired ? (
        <UpdateRequired message={remote.config.minimumVersion.message} />
      ) : remote.maintenance ? (
        <Maintenance message={remote.config.maintenance.message} checking={remote.checking} onRetry={() => void remote.refresh(true)} />
      ) : remote.message ? (
        <MessageCard m={remote.message} onDone={() => remote.readMessage(remote.message!)} />
      ) : null}
    </div>
  )
}
