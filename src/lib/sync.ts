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

/** The key before copies were kept per account. Nobody's data can be told apart in it, so it is
 *  moved aside (quarantined) and only ever offered for an explicit import. */
export const LEGACY_KEY = 'kova.snapshot.v1'
export const QUARANTINE_KEY = 'kova.snapshot.v1.unowned'
const GUEST_KEY = 'kova.snapshot.v2.guest'
const userKey = (id: string) => `kova.snapshot.v2.user.${id}`
const pendingKey = (id: string) => `kova.pending.v2.user.${id}`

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

/** Moves the old shared key aside, once. Call before reading anything. */
export function quarantineLegacy(): void {
  try {
    const raw = localStorage.getItem(LEGACY_KEY)
    if (raw === null) return
    const old = parse(raw)
    if (old && hasContent(old) && !localStorage.getItem(QUARANTINE_KEY)) localStorage.setItem(QUARANTINE_KEY, JSON.stringify(old))
    localStorage.removeItem(LEGACY_KEY)
  } catch {
    // Storage blocked: nothing to move.
  }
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
}

export function hasContent(s: Snapshot | null): s is Snapshot {
  return !!s && (s.favorites.length > 0 || s.recents.length > 0)
}

/** Places on this device that belong to no account: the guest copy and the quarantined old key.
 *  Offered to a signed-in user for an explicit import; null when there are none. */
export function importable(): Snapshot | null {
  const parts = [read(GUEST_KEY), read(QUARANTINE_KEY)].filter(hasContent)
  if (!parts.length) return null
  return parts.reduce((a, b) => mergeImport(a, b), emptySnapshot())
}

/** Drops the guest copy and the quarantined key (after an import, or when the user discards them). */
export function clearImportable(): void {
  write(GUEST_KEY, null)
  write(QUARANTINE_KEY, null)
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
