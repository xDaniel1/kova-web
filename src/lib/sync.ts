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
/** The shared server-base key of build 5b3b741: one per account for every tab, which let a
 *  stale tab rebase onto another tab's base. Only removed now. */
const legacyServerKey = (id: string) => `kova.sync-base.v2.user.${id}`
/** The server copy the pending change was made against: `{ pendingAt, base }`, where pendingAt is
 *  the pending copy's updatedAt (a record that doesn't match the pending copy is ignored). */
const pendingBaseKey = (id: string) => `kova.pending-base.v2.user.${id}`
/** A pending change kept after a sign-out the user didn't ask for (expired session, signed out
 *  everywhere): `{ heldAt, pending, base }`, offered again when the same account signs in. */
const heldKey = (id: string) => `kova.held.v2.user.${id}`
const HELD_FOR_MS = 30 * 86_400_000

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

function readJSON(key: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage blocked: the in-memory copy is still correct for this session.
  }
}

const asSnapshot = (v: unknown): Snapshot | null => (v ? parse(JSON.stringify(v)) : null)

function write(key: string, snapshot: Snapshot | null): void {
  try {
    if (snapshot) localStorage.setItem(key, JSON.stringify(snapshot))
    else localStorage.removeItem(key)
  } catch {
    // Ignore; the in-memory copy is still correct for this session.
  }
}

/**
 * Resolves the old shared key, once per page load. Nobody can tell whose places it holds: the old
 * app kept one copy for whoever used this browser, so it may be a guest's, or the places of an
 * account that has since signed out, even when someone is signed in now. So it is always
 * quarantined: never shown, imported or pushed to any account, only offered for removal, and
 * dropped once a signed-in account's server copy is seen to hold all of it (verifyQuarantine).
 */
export function claimLegacy(): void {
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
  const updatedAt = new Date(Math.max(Date.parse(now), Date.parse(state.snap.updatedAt) + 1)).toISOString()
  return { owner: who, snap: { ...state.snap, ...update(state.snap), updatedAt } }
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

/**
 * Saves the pending change. Its base (the server copy it was made against, for rebasePending):
 * - `{ base, replace: true }`: exactly `base` (the change was just rebased onto that server copy);
 * - otherwise a pending change already waiting keeps its base, since the edits it holds (from
 *   any tab) accumulated since then; with none waiting, `base` (this tab's last server copy).
 */
export function savePending(owner: string, snapshot: Snapshot, opts: { base?: Snapshot | null; replace?: boolean } = {}): void {
  const base = opts.replace ? opts.base ?? null : loadPending(owner) ? loadPendingBase(owner) : opts.base ?? null
  write(pendingKey(owner), snapshot)
  writeJSON(pendingBaseKey(owner), { pendingAt: snapshot.updatedAt, base })
}

/** The server copy the pending change was made against, or null (unknown: a rebase then keeps
 *  everything on the server and adds the pending places, never deleting). */
export function loadPendingBase(owner: string): Snapshot | null {
  const rec = readJSON(pendingBaseKey(owner))
  const pending = loadPending(owner)
  if (!rec || !pending || rec.pendingAt !== pending.updatedAt) return null
  return asSnapshot(rec.base)
}

/** Clears the pending change once `pushed` is on the server, unless a newer one replaced it. */
export function clearPending(owner: string, pushed: Snapshot): void {
  const pending = loadPending(owner)
  if (pending && JSON.stringify(pending) === JSON.stringify(pushed)) {
    write(pendingKey(owner), null)
    writeJSON(pendingBaseKey(owner), null)
  }
}

/** Sign-out the user didn't start: keeps the account's unsent change (with its base) aside, so
 *  it can be offered again when the same account signs in. Nothing when nothing is pending. */
export function holdPending(owner: string, now = Date.now()): void {
  const pending = loadPending(owner)
  if (pending) writeJSON(heldKey(owner), { heldAt: now, pending, base: loadPendingBase(owner) })
}

/** The change held for this account, if any and not older than 30 days (an older one is dropped). */
export function heldPending(owner: string, now = Date.now()): { pending: Snapshot; base: Snapshot | null } | null {
  const rec = readJSON(heldKey(owner))
  const pending = asSnapshot(rec?.pending)
  if (!rec || !pending || typeof rec.heldAt !== 'number' || now - rec.heldAt > HELD_FOR_MS) {
    if (rec) writeJSON(heldKey(owner), null)
    return null
  }
  return { pending, base: asSnapshot(rec.base) }
}

/** Drops the held change (restored as pending, or discarded by the user). */
export function clearHeld(owner: string): void {
  writeJSON(heldKey(owner), null)
}

/** Removes this account's copy from the device (sign-out). A held change (holdPending) stays only
 *  when `keepHeld` (a sign-out the user didn't ask for). */
export function forgetUser(owner: string, { keepHeld = false } = {}): void {
  if (!keepHeld) writeJSON(heldKey(owner), null)
  write(userKey(owner), null)
  write(pendingKey(owner), null)
  writeJSON(pendingBaseKey(owner), null)
  writeJSON(legacyServerKey(owner), null)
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

function applyEdits<T extends { id: string }>(base: T[], local: T[], remote: T[]): T[] {
  const before = new Map(base.map((entry) => [entry.id, entry]))
  const edited = new Map(local.map((entry) => [entry.id, entry]))
  const same = (a: T | undefined, b: T) => a && Object.entries(b).length === Object.entries(a).length
    && Object.entries(b).every(([key, value]) => Object.hasOwn(a, key) && Reflect.get(a, key) === value)
  const next = new Map(remote.map((entry) => [entry.id, entry]))
  for (const entry of base) if (!edited.has(entry.id)) next.delete(entry.id)
  for (const entry of local) if (!same(before.get(entry.id), entry)) next.set(entry.id, entry)
  return [...next.values()]
}

/** Apply only the pending changes to a newer server copy, preserving other devices' edits. */
export function rebasePending(base: Snapshot | null, local: Snapshot, remote: Snapshot, now: string): Snapshot {
  const updatedAt = new Date(Math.max(Date.parse(now), Date.parse(local.updatedAt), Date.parse(remote.updatedAt) + 1)).toISOString()
  // Nobody else wrote since our last reconcile: the pending copy goes as it is (order included).
  if (base && Date.parse(base.updatedAt) === Date.parse(remote.updatedAt)) return { favorites: local.favorites, recents: local.recents, updatedAt }
  const favorites = applyEdits(base?.favorites ?? [], local.favorites, remote.favorites)
  const recents = applyEdits(base?.recents ?? [], local.recents, remote.recents)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 30)
  return { favorites, recents, updatedAt }
}

export class SyncConflict extends Error {}

export async function pushRemote(userID: string, snapshot: Snapshot, expected: string | null): Promise<void> {
  const table = supabase.from('sync_snapshots')
  const values = { favorites: snapshot.favorites, recents: snapshot.recents, updated_at: snapshot.updatedAt }
  // Match the version we reconciled. A changed or inserted row is a conflict, never an ACK.
  const write = expected === null
    ? table.upsert({ user_id: userID, ...values }, { ignoreDuplicates: true })
    : table.update(values).eq('user_id', userID).eq('updated_at', expected)
  const { data, error } = await write.select('updated_at')
  // The database refused it as stale (sync_snapshots_newest_wins): another device wrote first.
  if (error && (error as { code?: string }).code === '40001') throw new SyncConflict('Server snapshot is newer')
  if (error) throw error
  if (data?.length !== 1 || Date.parse(data[0].updated_at) !== Date.parse(snapshot.updatedAt)) throw new SyncConflict('Server snapshot changed')
}

/** Merge a local and a remote snapshot: newest wins, mirroring SyncCoordinator.swift. */
export function reconcile(local: Snapshot, remote: Snapshot | null): Snapshot {
  if (!remote) return local
  return Date.parse(remote.updatedAt) >= Date.parse(local.updatedAt) ? remote : local
}

/** Set just before a sign-out the user asked for, so every tab of this browser can tell it from
 *  one they didn't ask for (only the time is kept, no account id). */
const SIGN_OUT_KEY = 'kova.user-signed-out.v2'
export function markUserSignOut(now = Date.now()): void {
  try {
    localStorage.setItem(SIGN_OUT_KEY, String(now))
  } catch {
    // Storage blocked: this tab still knows (its own sign-out goes through signOutClean).
  }
}
/** Whether a sign-out happening now was asked for by the user (in any tab, in the last minute). */
export function userSignedOut(now = Date.now()): boolean {
  try {
    const at = Number(localStorage.getItem(SIGN_OUT_KEY))
    return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < 60_000
  } catch {
    return false
  }
}
