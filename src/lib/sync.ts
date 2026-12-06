import { supabase } from './supabase'
import type { FavoritePlace, RecentSearch } from './types'

// Same contract as SupabaseBackend.swift: one row per user in sync_snapshots, holding the
// whole favorites + recents arrays as JSON. Last writer wins, keyed on updated_at.
//
// On this device, each account's copy lives under its own key, and so does the signed-out
// (guest) copy. One account's places never show up for another account or for a guest, and guest
// places join an account only when the user chooses to import them.

export interface Snapshot {
  favorites: FavoritePlace[]
  recents: RecentSearch[]
  updatedAt: string
}

/** Whose copy: a Supabase user id, or null for signed out. */
export type Owner = string | null

/** The key before copies were kept per account (see claimLegacy). */
export const LEGACY_KEY = 'kova.snapshot.v1'
export const QUARANTINE_KEY = 'kova.snapshot.v1.unowned'
const GUEST_KEY = 'kova.snapshot.v2.guest'
const userKey = (id: string) => `kova.snapshot.v2.user.${id}`
const pendingKey = (id: string) => `kova.pending.v2.user.${id}`
const syncedKey = (id: string) => `kova.synced.v2.user.${id}`

export const emptySnapshot = (): Snapshot => ({ favorites: [], recents: [], updatedAt: new Date(0).toISOString() })

export function localKey(owner: Owner): string {
  return owner ? userKey(owner) : GUEST_KEY
}

/** A stored snapshot, or null when it is missing or not shaped like one. */
function parse(raw: string | null): Snapshot | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<Snapshot> | null
    if (!v || !Array.isArray(v.favorites) || !Array.isArray(v.recents) || typeof v.updatedAt !== 'string' || Number.isNaN(Date.parse(v.updatedAt))) return null
    return { favorites: v.favorites, recents: v.recents, updatedAt: v.updatedAt }
  } catch {
    return null
  }
}

function read(key: string): Snapshot | null {
  try {
    return parse(localStorage.getItem(key))
  } catch {
    return null // Private mode or blocked storage.
  }
}

function write(key: string, snapshot: Snapshot | null): void {
  try {
    if (snapshot) localStorage.setItem(key, JSON.stringify(snapshot))
    else localStorage.removeItem(key)
  } catch {
    // Ignore; the in-memory copy is still correct for this session.
  }
}

/**
 * Resolves the old shared key, once, when the session is first known.
 * - Signed in then: the old app had already synced this copy with that account (it merged the
 *   two and pushed), so it becomes that account's copy, unless the account already has one.
 * - Otherwise nobody can tell whose places these are (a guest's, or an account that signed out on
 *   this browser), so they are quarantined: never shown or imported, only offered for removal, and
 *   dropped once an account's server copy is seen to contain them (verifyQuarantine).
 */
export function claimLegacy(owner: Owner): void {
  try {
    const raw = localStorage.getItem(LEGACY_KEY)
    if (raw === null) return
    const old = parse(raw)
    if (old && hasContent(old)) {
      if (owner && !read(userKey(owner))) write(userKey(owner), old)
      else if (!localStorage.getItem(QUARANTINE_KEY)) localStorage.setItem(QUARANTINE_KEY, JSON.stringify(old))
    }
    localStorage.removeItem(LEGACY_KEY)
  } catch {
    // Storage blocked: nothing to move.
  }
}

/** The quarantined old copy, if any (for the "remove from this device" offer only). */
export function quarantined(): Snapshot | null {
  const q = read(QUARANTINE_KEY)
  return hasContent(q) ? q : null
}

/** Drops the quarantined copy when `remote` (an account's server copy) already holds every place
 *  in it: it was that account's synced data, so nothing is lost. True when dropped. */
export function verifyQuarantine(remote: Snapshot | null): boolean {
  const q = quarantined()
  if (!q || !remote) return false
  const has = (list: { id: string }[], id: string) => list.some((x) => x.id === id)
  const covered = q.favorites.every((f) => has(remote.favorites, f.id)) && q.recents.every((r) => has(remote.recents, r.id))
  if (covered) write(QUARANTINE_KEY, null)
  return covered
}

export function discardQuarantine(): void {
  write(QUARANTINE_KEY, null)
}

/** A snapshot together with whose it is, so the two always change together. */
export interface OwnedSnapshot { owner: Owner; snap: Snapshot }

const EMPTY: Snapshot = Object.freeze({ favorites: [], recents: [], updatedAt: new Date(0).toISOString() }) as Snapshot

/** What to show for `owner`: their copy, or nothing while it is still another owner's. */
export function visibleSnapshot(state: OwnedSnapshot, owner: Owner): Snapshot {
  return state.owner === owner ? state.snap : EMPTY
}

/** Applies a change made by `who`; a change from an owner that is no longer current is dropped. */
export function commitTo(state: OwnedSnapshot, who: Owner, update: (s: Snapshot) => Partial<Snapshot>, now: string): OwnedSnapshot {
  if (state.owner !== who) return state
  return { owner: who, snap: { ...state.snap, ...update(state.snap), updatedAt: now } }
}

export function loadLocal(owner: Owner): Snapshot {
  return read(localKey(owner)) ?? emptySnapshot()
}

export function saveLocal(owner: Owner, snapshot: Snapshot): void {
  write(localKey(owner), snapshot)
}

/** A change for this account that hasn't reached the server yet (offline, closed tab, error). */
export function loadPending(owner: string): Snapshot | null {
  return read(pendingKey(owner))
}

export function savePending(owner: string, snapshot: Snapshot): void {
  write(pendingKey(owner), snapshot)
}

/** Clears the pending change once `pushed` is on the server, unless a newer one replaced it. */
export function clearPending(owner: string, pushed: Snapshot): void {
  const pending = loadPending(owner)
  if (pending && pending.updatedAt === pushed.updatedAt) write(pendingKey(owner), null)
}

/** Removes this account's copy from the device (sign-out). */
export function forgetUser(owner: string): void {
  write(userKey(owner), null)
  write(pendingKey(owner), null)
  try {
    localStorage.removeItem(syncedKey(owner))
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** Whether this account's copy on this device has been reconciled with its server copy before.
 *  Until it has, it may be missing places the account has elsewhere, so it must never replace the
 *  server copy (see hydrate). */
export function wasSynced(owner: string): boolean {
  try {
    return localStorage.getItem(syncedKey(owner)) === '1'
  } catch {
    return false
  }
}

export function markSynced(owner: string): void {
  try {
    localStorage.setItem(syncedKey(owner), '1')
  } catch {
    // Storage blocked: the next session merges again, which is safe.
  }
}

/**
 * The first reconcile of a session, once the server copy has been fetched: what to show and keep,
 * and whether to push it.
 * - No server copy yet: the local one (pushed, which creates it).
 * - A local copy reconciled before (`synced`): newest wins, as on iPhone, so a deletion made here
 *   or there sticks.
 * - A local copy never reconciled (a new browser, or changes made before the first fetch
 *   finished): nothing in the server copy may be lost. Local places are added to it; if that adds
 *   anything it is pushed with `now`, otherwise the server copy is used as is.
 */
export function hydrate(local: Snapshot, remote: Snapshot | null, synced: boolean, now: string): { snap: Snapshot; push: boolean } {
  if (!remote) return { snap: local, push: true }
  if (synced) {
    const snap = reconcile(local, remote)
    return { snap, push: snap === local && local.updatedAt !== remote.updatedAt }
  }
  const merged = mergeImport(remote, local)
  const added = merged.favorites.length !== remote.favorites.length
    || merged.recents.some((r) => !remote.recents.some((x) => x.id === r.id))
  return added ? { snap: { ...merged, updatedAt: now }, push: true } : { snap: remote, push: false }
}

export function hasContent(s: Snapshot | null): s is Snapshot {
  return !!s && (s.favorites.length > 0 || s.recents.length > 0)
}

/** Places saved on this device while signed out, offered to a signed-in user for an explicit
 *  import; null when there are none. The quarantined old copy is never offered. */
export function importable(): Snapshot | null {
  const guest = read(GUEST_KEY)
  return hasContent(guest) ? guest : null
}

/** Drops the guest copy (after an import, or when the user discards it). */
export function clearImportable(): void {
  write(GUEST_KEY, null)
}

const near = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) =>
  Math.abs(a.latitude - b.latitude) < 1e-5 && Math.abs(a.longitude - b.longitude) < 1e-5

/** `incoming` added to `target`: places already there (same id or same spot) are kept as they are.
 *  Recents stay newest first, at most 30. */
export function mergeImport(target: Snapshot, incoming: Snapshot): Snapshot {
  const favorites = [...target.favorites]
  for (const f of incoming.favorites) if (!favorites.some((x) => x.id === f.id || near(x, f))) favorites.push(f)
  const recents = [...target.recents]
  for (const r of incoming.recents) if (!recents.some((x) => x.id === r.id || near(x, r))) recents.push(r)
  recents.sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
  const newest = Math.max(Date.parse(target.updatedAt) || 0, Date.parse(incoming.updatedAt) || 0)
  return { favorites, recents: recents.slice(0, 30), updatedAt: new Date(newest).toISOString() }
}

export async function fetchRemote(userID: string): Promise<Snapshot | null> {
  const { data, error } = await supabase
    .from('sync_snapshots')
    .select('favorites, recents, updated_at')
    .eq('user_id', userID)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  return {
    favorites: (data.favorites ?? []) as FavoritePlace[],
    recents: (data.recents ?? []) as RecentSearch[],
    updatedAt: data.updated_at as string,
  }
}

export async function pushRemote(userID: string, snapshot: Snapshot): Promise<void> {
  const { error } = await supabase.from('sync_snapshots').upsert({
    user_id: userID,
    favorites: snapshot.favorites,
    recents: snapshot.recents,
    updated_at: snapshot.updatedAt,
  })
  if (error) throw error
}

/** Merge a local and a remote snapshot: newest wins, mirroring SyncCoordinator.swift. */
export function reconcile(local: Snapshot, remote: Snapshot | null): Snapshot {
  if (!remote) return local
  return Date.parse(remote.updatedAt) >= Date.parse(local.updatedAt) ? remote : local
}
