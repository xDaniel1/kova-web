import { supabase } from './supabase'
import type { FavoritePlace, RecentSearch } from './types'

// Same contract as SupabaseBackend.swift: one row per user in sync_snapshots, holding the
// whole favorites + recents arrays as JSON, with a database-issued `version` (+1 per change).
//
// On this device, each account's copy lives under its own key, and so does the signed-out
// (guest) copy. One account's places never show up for another account or for a guest, and guest
// places join an account only when the user chooses to import them.
//
// An account's copy is one record (`SyncRecord`): what this browser shows (`local`), the server
// copy it was last reconciled with (`base`, with its version), whether `local` holds edits not yet
// on the server (`dirty`), and a revision counted up by every edit (`rev`). Every tab changes it
// only inside the account's `kova-local:<id>` lock, reading the stored record there (never a tab's
// own state), so two tabs' edits always build on each other. A push sends `local` conditional on
// `base.version`; when it lands, `base` becomes exactly what was sent, and the record stays dirty if
// an edit came in meanwhile (its rev moved on), so only the sent edits are acknowledged.

export interface Snapshot {
  favorites: FavoritePlace[]
  recents: RecentSearch[]
  updatedAt: string
}

/** A server copy: a snapshot plus the database's version of it (null: not known, from a build
 *  before versions; it is fetched again before writing). */
export interface ServerCopy extends Snapshot { version: number | null }

export interface SyncRecord { v: 3; rev: number; local: Snapshot; base: ServerCopy | null; dirty: boolean }

/** Whose copy: a Supabase user id, or null for signed out. */
export type Owner = string | null

/** The key before copies were kept per account (see claimLegacy). */
export const LEGACY_KEY = 'kova.snapshot.v1'
export const QUARANTINE_KEY = 'kova.snapshot.v1.unowned'
const GUEST_KEY = 'kova.snapshot.v2.guest'
const recordKey = (id: string) => `kova.sync.v3.user.${id}`
/** Earlier builds' per-account keys, read once into the record (migrateV2) and then removed. */
const v2 = {
  local: (id: string) => `kova.snapshot.v2.user.${id}`,
  pending: (id: string) => `kova.pending.v2.user.${id}`,
  pendingBase: (id: string) => `kova.pending-base.v2.user.${id}`,
  synced: (id: string) => `kova.synced.v2.user.${id}`,
  serverBase: (id: string) => `kova.sync-base.v2.user.${id}`,
}
/** An earlier build's held change ({ heldAt, pending, base }): moved to the v3 held key on its own
 *  (heldPending), never dropped with the rest of the v2 keys. */
const v2HeldKey = (id: string) => `kova.held.v2.user.${id}`
/** Unsent edits kept after a sign-out the user didn't ask for (session expired): only the edits,
 *  not the account's places, for 48 hours. */
const heldKey = (id: string) => `kova.held.v3.user.${id}`
export const HELD_FOR_MS = 48 * 3_600_000

export const emptySnapshot = (): Snapshot => ({ favorites: [], recents: [], updatedAt: new Date(0).toISOString() })

export function localKey(owner: Owner): string {
  return owner ? recordKey(owner) : GUEST_KEY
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

/** What this browser shows for `owner`. */
export function loadLocal(owner: Owner): Snapshot {
  return owner ? loadRecord(owner).local : read(GUEST_KEY) ?? emptySnapshot()
}

/** The signed-out copy only; an account's copy changes through editLocal. */
export function saveGuest(snapshot: Snapshot): void {
  write(GUEST_KEY, snapshot)
}

function asServerCopy(v: unknown): ServerCopy | null {
  const snap = asSnapshot(v)
  if (!snap) return null
  const version = (v as { version?: unknown }).version
  return { ...snap, version: typeof version === 'number' && Number.isSafeInteger(version) ? version : null }
}

function parseRecord(raw: Record<string, unknown> | null): SyncRecord | null {
  if (!raw || raw.v !== 3 || typeof raw.rev !== 'number' || typeof raw.dirty !== 'boolean') return null
  const local = asSnapshot(raw.local)
  if (!local) return null
  return { v: 3, rev: raw.rev, local, base: asServerCopy(raw.base), dirty: raw.dirty }
}

/** The copy an earlier build kept under several keys, as one record. A change it hadn't sent is
 *  still unsent; a copy never reconciled with the server is unsent too, with no base, so it can
 *  only add to the server copy (see rebasePending). */
function migrateV2(id: string): SyncRecord {
  const local = read(v2.local(id))
  const pending = read(v2.pending(id))
  const baseRec = readJSON(v2.pendingBase(id))
  let synced = false
  try {
    synced = localStorage.getItem(v2.synced(id)) === '1'
  } catch {
    // Storage blocked.
  }
  const newest = pending && (!local || Date.parse(pending.updatedAt) >= Date.parse(local.updatedAt)) ? pending : local
  const base = pending && baseRec && baseRec.pendingAt === pending.updatedAt ? asServerCopy(baseRec.base) : null
  const rec: SyncRecord = {
    v: 3,
    rev: 0,
    local: newest ?? emptySnapshot(),
    base,
    dirty: !!pending || (!synced && hasContent(newest)),
  }
  return rec
}

/** This account's record on this device (an empty one when there is none). Never writes. */
export function loadRecord(id: string): SyncRecord {
  const rec = parseRecord(readJSON(recordKey(id)))
  if (rec) return rec
  let legacy = false
  try {
    legacy = localStorage.getItem(v2.local(id)) !== null || localStorage.getItem(v2.pending(id)) !== null
  } catch {
    // Storage blocked.
  }
  // Read only: the earlier keys become the record when it is next written (updateRecord, with its
  // session check), and are removed then.
  return legacy ? migrateV2(id) : { v: 3, rev: 0, local: emptySnapshot(), base: null, dirty: false }
}

/** Runs `fn` holding the named lock, across this browser's tabs (navigator.locks); without
 *  navigator.locks, one at a time within this tab. With `ifAvailable`, `fn` is skipped (undefined)
 *  when another tab holds the lock. */
const tabChains = new Map<string, Promise<unknown>>()
export function locked<T>(name: string, fn: () => Promise<T> | T): Promise<T>
export function locked<T>(name: string, fn: () => Promise<T> | T, opts: { ifAvailable: true }): Promise<T | undefined>
export function locked<T>(name: string, fn: () => Promise<T> | T, opts: { ifAvailable?: boolean } = {}): Promise<T | undefined> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(name, { ifAvailable: !!opts.ifAvailable }, async (lock) => (lock ? await fn() : undefined)) as Promise<T | undefined>
  }
  // No navigator.locks: an ifAvailable lock is a claim in localStorage (shared by the tabs), taken
  // only when nobody else's is fresh, and given up afterwards; an abandoned one lapses after TTL.
  if (opts.ifAvailable) {
    const token = claim(name)
    if (!token) return Promise.resolve(undefined)
    return Promise.resolve().then(fn).finally(() => unclaim(name, token))
  }
  const run = (tabChains.get(name) ?? Promise.resolve()).catch(() => {}).then(fn)
  tabChains.set(name, run.catch(() => {}))
  return run
}

/** Whether the browser's signed-in session is still the one tagged `session` (sessionTag). Set by
 *  the app (from the persisted session, so every tab sees a sign-out at once); true until then. */
let sessionIsCurrent: (session: string) => boolean = () => true
export function setSessionCheck(check: (session: string) => boolean): void {
  sessionIsCurrent = check
}

const CLAIM_TTL_MS = 2 * 60_000
const claimKey = (name: string) => `kova.claim.${name}`
/** Claims this tab holds now, by name: the token each acquisition wrote. */
const myClaims = new Map<string, string>()
/** A one-tab claim in localStorage: refused while anyone's (this tab's included) is fresh;
 *  otherwise a fresh random token is written and read back, and the claim is ours only if it is
 *  still our token (another tab writing in between wins). Returns the token, or null. */
export function claim(name: string, now = Date.now()): string | null {
  if (myClaims.has(name)) return null // this tab is already inside it
  const held = readJSON(claimKey(name))
  if (held && typeof held.at === 'number' && now - held.at >= 0 && now - held.at < CLAIM_TTL_MS) return null
  const token = `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
  writeJSON(claimKey(name), { by: token, at: now })
  if (readJSON(claimKey(name))?.by !== token) return null
  myClaims.set(name, token)
  return token
}
export function unclaim(name: string, token: string): void {
  if (myClaims.get(name) === token) myClaims.delete(name)
  if (readJSON(claimKey(name))?.by === token) writeJSON(claimKey(name), null)
}

/** Read-modify-write of an account's record inside its lock, from the stored record. `fn` returns
 *  the new record, or null to leave it. The stored record afterwards is returned. With `session`,
 *  nothing is written (SyncPaused) unless that session is still the signed-in one, checked inside
 *  the lock: a push or edit that finishes after its session ended never brings the account back. */
export function updateRecord(id: string, fn: (rec: SyncRecord) => SyncRecord | null, session?: string): Promise<SyncRecord> {
  return locked(`kova-local:${id}`, () => {
    const rec = loadRecord(id)
    const next = fn(rec)
    if (!next) return rec
    // Checked last, right before the write and in the same task (nothing in this tab can run in
    // between). With Web Locks no other tab can either; without them (older browsers) another tab's
    // sign-out could still land between this check and the write: best effort only there.
    if (session !== undefined && !sessionIsCurrent(session)) throw new SyncPaused('The session that made this change has ended')
    writeJSON(recordKey(id), next)
    for (const key of Object.values(v2)) writeJSON(key(id), null) // migrated into the record now
    return next
  })
}

/** The database clock minus this device's, learned from a refused write (a fast clock); 0 until
 *  then. Edits are stamped with Date.now() + skew. */
let clockSkewMs = 0
export const syncNow = (): number => Date.now() + clockSkewMs
export function noteServerTime(serverTime: number, now = Date.now()): void {
  if (Number.isFinite(serverTime)) clockSkewMs = Math.min(0, serverTime - now)
}
export function resetClockSkew(): void {
  clockSkewMs = 0
}

const after = (iso: string | undefined) => (iso ? Date.parse(iso) + 1 : 0)

/** An edit to an account's copy, from the stored copy (not a tab's own, maybe stale, state). */
export function editLocal(id: string, update: (s: Snapshot) => Partial<Snapshot>, now = syncNow(), session?: string): Promise<SyncRecord> {
  return updateRecord(id, (rec) => {
    const updatedAt = new Date(Math.max(now, after(rec.local.updatedAt), after(rec.base?.updatedAt))).toISOString()
    return { ...rec, rev: rec.rev + 1, dirty: true, local: { ...rec.local, ...update(rec.local), updatedAt } }
  }, session)
}

const sameContent = (a: Snapshot, b: Snapshot) =>
  JSON.stringify([a.favorites, a.recents]) === JSON.stringify([b.favorites, b.recents])

/** The record once the server copy `remote` has been fetched: with no unsent edits it simply takes
 *  the server copy; unsent edits are applied to it (rebasePending) and stay unsent. */
export function reconcileRecord(rec: SyncRecord, remote: ServerCopy | null, now = syncNow()): SyncRecord {
  if (!remote) return { ...rec, base: null, dirty: rec.dirty || hasContent(rec.local) }
  if (!rec.dirty) return { ...rec, rev: rec.rev + 1, local: remote, base: remote }
  const local = rebasePending(rec.base, rec.local, remote, new Date(now).toISOString())
  const dirty = !sameContent(local, remote)
  return { ...rec, rev: rec.rev + 1, local: dirty ? local : remote, base: remote, dirty }
}

/** The database refused a time more than 5 minutes ahead of its clock (23514). */
export class ClockAhead extends Error {
  constructor(readonly serverTime: number) {
    super('Device clock is ahead of the server')
  }
}

export class SyncPaused extends Error {}

export interface SyncDeps {
  fetch: (id: string) => Promise<ServerCopy | null>
  push: (id: string, snapshot: Snapshot, expected: number | null) => Promise<{ version: number; updatedAt: string }>
  /** False once sync was turned off or the account changed: stop before the next request. */
  current: () => boolean
  /** Called once a fetched server copy has been merged into the record. */
  fetched?: (rec: SyncRecord) => void
  /** The session (sessionTag) this sync runs for: every write checks it inside the lock. */
  session?: string
}

/**
 * Brings the server copy and this browser's record together, inside the account's `kova-sync`
 * lock (one at a time across tabs). `fetchFirst` reads the server copy before anything is sent
 * (a session's first sync). Then, while the record has unsent edits, sends them conditional on
 * the base version: on success the base becomes what was sent (newer edits stay unsent and go in
 * the next round); on a conflict the server copy is fetched and the edits applied to it. A clock
 * more than 5 minutes fast is corrected from the database time and retried once (ClockAhead
 * after that). Returns the clean record as stored at the end.
 */
export function syncAccount(id: string, deps: SyncDeps, { fetchFirst = false } = {}): Promise<SyncRecord> {
  return locked(`kova-sync:${id}`, async () => {
    let needFetch = fetchFirst
    let clockRetried = false
    let rec = loadRecord(id)
    for (let round = 0; round < 8; round++) {
      if (!deps.current()) throw new SyncPaused('Sync paused or account changed')
      if (needFetch || (rec.base && rec.base.version === null)) {
        const remote = await deps.fetch(id)
        if (!deps.current()) throw new SyncPaused('Sync paused or account changed')
        rec = await updateRecord(id, (r) => reconcileRecord(r, remote), deps.session)
        needFetch = false
        deps.fetched?.(rec)
      } else {
        rec = loadRecord(id)
      }
      if (!rec.dirty) return rec
      const sent = rec.local
      const sentRev = rec.rev
      try {
        const landed = await deps.push(id, sent, rec.base?.version ?? null)
        rec = await updateRecord(id, (r) => {
          const base: ServerCopy = { ...sent, updatedAt: landed.updatedAt, version: landed.version }
          return r.rev === sentRev
            ? { ...r, base, dirty: false, local: { ...r.local, updatedAt: landed.updatedAt } }
            : { ...r, base } // edited meanwhile: those edits stay unsent, now against what landed
        }, deps.session)
        if (!rec.dirty) return rec
      } catch (error) {
        if (error instanceof SyncConflict) {
          needFetch = true
        } else if (error instanceof ClockAhead && !clockRetried) {
          clockRetried = true
          noteServerTime(error.serverTime)
          const stamp = new Date(Math.max(error.serverTime, after(rec.base?.updatedAt))).toISOString()
          rec = await updateRecord(id, (r) => ({ ...r, local: { ...r.local, updatedAt: stamp } }), deps.session)
        } else {
          throw error
        }
      }
    }
    throw new SyncConflict('Still conflicting after several rounds')
  })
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

export async function fetchRemote(userID: string): Promise<ServerCopy | null> {
  const { data, error } = await supabase
    .from('sync_snapshots')
    .select('favorites, recents, updated_at, version')
    .eq('user_id', userID)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  return {
    favorites: (data.favorites ?? []) as FavoritePlace[],
    recents: (data.recents ?? []) as RecentSearch[],
    updatedAt: data.updated_at as string,
    version: typeof data.version === 'number' ? data.version : null,
  }
}

interface ListEdits<T> { set: T[]; removed: string[] }
/** Unsent edits relative to the server copy they were made against: entries added or changed, ids
 *  removed. With no known base (`addOnly`), the local copy can only add what the server lacks. */
export interface Edits { addOnly: boolean; favorites: ListEdits<FavoritePlace>; recents: ListEdits<RecentSearch> }

const sameEntry = (a: object | undefined, b: object) => !!a && Object.entries(b).length === Object.entries(a).length
  && Object.entries(b).every(([key, value]) => Object.hasOwn(a, key) && Reflect.get(a, key) === value)

function listEdits<T extends { id: string }>(base: T[] | null, local: T[]): ListEdits<T> {
  if (!base) return { set: local, removed: [] }
  const before = new Map(base.map((entry) => [entry.id, entry]))
  const kept = new Set(local.map((entry) => entry.id))
  return {
    set: local.filter((entry) => !sameEntry(before.get(entry.id), entry)),
    removed: base.filter((entry) => !kept.has(entry.id)).map((entry) => entry.id),
  }
}

export function diffEdits(base: Snapshot | null, local: Snapshot): Edits {
  return {
    addOnly: !base,
    favorites: listEdits(base?.favorites ?? null, local.favorites),
    recents: listEdits(base?.recents ?? null, local.recents),
  }
}

function applyList<T extends { id: string; latitude: number; longitude: number }>(target: T[], edits: ListEdits<T>, addOnly: boolean): T[] {
  const next = new Map(target.map((entry) => [entry.id, entry]))
  for (const id of edits.removed) next.delete(id)
  for (const entry of edits.set) {
    if (addOnly && [...next.values()].some((x) => x.id === entry.id || near(x, entry))) continue
    next.set(entry.id, entry)
  }
  return [...next.values()]
}

/** `edits` applied to `target`, stamped `updatedAt`. Recents stay newest first, at most 30. */
export function applyDiff(target: Snapshot, edits: Edits, updatedAt: string): Snapshot {
  return {
    favorites: applyList(target.favorites, edits.favorites, edits.addOnly),
    recents: applyList(target.recents, edits.recents, edits.addOnly)
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 30),
    updatedAt,
  }
}

/** Apply only the unsent edits (local relative to base) to a newer server copy, preserving other
 *  devices' edits. With no base, nothing on the server is changed or removed: places it lacks are
 *  added. Stamped after the server copy, so the write is newer than it. */
export function rebasePending(base: Snapshot | null, local: Snapshot, remote: Snapshot, now: string): Snapshot {
  const updatedAt = new Date(Math.max(Date.parse(now), Date.parse(local.updatedAt), Date.parse(remote.updatedAt) + 1)).toISOString()
  // Nobody else wrote since our last reconcile: the local copy goes as it is (order included).
  if (base && 'version' in base && 'version' in remote && base.version !== null && base.version === remote.version) return { favorites: local.favorites, recents: local.recents, updatedAt }
  return applyDiff(remote, diffEdits(base, local), updatedAt)
}

export class SyncConflict extends Error {}

/** Writes `snapshot` only over server version `expected` (null: only creates the row). Anything
 *  else (another device wrote first, the row exists, a skipped write) is a SyncConflict, never a
 *  success; a fast clock is ClockAhead with the database time. */
export async function pushRemote(userID: string, snapshot: Snapshot, expected: number | null): Promise<{ version: number; updatedAt: string }> {
  const table = supabase.from('sync_snapshots')
  const values = { favorites: snapshot.favorites, recents: snapshot.recents, updated_at: snapshot.updatedAt }
  const write = expected === null
    ? table.upsert({ user_id: userID, ...values }, { ignoreDuplicates: true })
    : table.update(values).eq('user_id', userID).eq('version', expected)
  const { data, error } = await write.select('updated_at, version')
  const code = (error as { code?: string } | null)?.code
  // The database refused it as stale (sync_snapshots_newest_wins): another device wrote first.
  if (code === '40001') throw new SyncConflict('Server snapshot is newer')
  if (code === '23514') {
    const at = /server_time=(\S+)/.exec((error as { details?: string }).details ?? '')?.[1]
    throw new ClockAhead(at ? Date.parse(at) : Date.now() - 60_000)
  }
  if (error) throw error
  const row = data?.length === 1 ? data[0] as { updated_at: string; version: number } : null
  if (!row || Date.parse(row.updated_at) !== Date.parse(snapshot.updatedAt) || typeof row.version !== 'number') throw new SyncConflict('Server snapshot changed')
  return { version: row.version, updatedAt: row.updated_at }
}

/** Removes this account's copy from the device (sign-out), with any v2 leftovers. Unsent edits
 *  held for it (holdPending) stay only when `keepHeld` (a session that expired on its own). */
export function forgetUser(owner: string, { keepHeld = false } = {}): void {
  if (!keepHeld) {
    writeJSON(heldKey(owner), null)
    writeJSON(v2HeldKey(owner), null)
  }
  writeJSON(recordKey(owner), null)
  for (const key of Object.values(v2)) writeJSON(key(owner), null)
}

/** The end of an account's session on this device, inside the account's lock so no edit or push
 *  is halfway through: its unsent edits are held first when `hold` (holdPending), then its copy is
 *  removed (forgetUser). */
export function endAccount(owner: string, { hold }: { hold: boolean }): Promise<void> {
  return locked(`kova-local:${owner}`, () => {
    if (hold) holdPending(owner)
    forgetUser(owner, { keepHeld: hold })
  })
}

/** A session that ended without the user asking (it expired): keeps only the account's unsent
 *  edits (never its other places), to offer when the same account signs in again within 48 hours.
 *  Nothing is kept when nothing was unsent. */
export function holdPending(owner: string, now = Date.now()): void {
  const rec = loadRecord(owner)
  if (!rec.dirty) return
  // Each expired session's edits are a batch with its own time: an older batch still expires 48
  // hours after it was held, however many later sessions add batches after it.
  writeJSON(heldKey(owner), { v: 4, batches: [...heldBatches(owner, now), { heldAt: now, edits: diffEdits(rec.base, rec.local) }] })
}

interface HeldBatch { heldAt: number; edits: Edits }
/** The unexpired held batches, oldest first; expired ones (and an unreadable record) are pruned
 *  from storage here. Reads the v3 single-batch shape too. */
function heldBatches(owner: string, now: number): HeldBatch[] {
  migrateHeldV2(owner, now)
  const rec = readJSON(heldKey(owner))
  if (!rec) return []
  const raw: unknown[] = rec.v === 4 && Array.isArray(rec.batches) ? rec.batches : rec.v === 3 ? [{ heldAt: rec.heldAt, edits: rec.edits }] : []
  const all = raw.map((b) => {
    const x = b as { heldAt?: unknown; edits?: unknown }
    const edits = asEdits(x?.edits)
    return edits && typeof x.heldAt === 'number' ? { heldAt: x.heldAt, edits } : null
  })
  const fresh = all.filter((b): b is HeldBatch => !!b && now >= b.heldAt && now - b.heldAt <= HELD_FOR_MS)
    .sort((a, b) => a.heldAt - b.heldAt)
  if (fresh.length !== raw.length || rec.v !== 4) writeJSON(heldKey(owner), fresh.length ? { v: 4, batches: fresh } : null)
  return fresh
}

function mergeLists<T extends { id: string }>(a: ListEdits<T>, b: ListEdits<T>): ListEdits<T> {
  const set = new Map(a.set.map((x) => [x.id, x]))
  for (const id of b.removed) set.delete(id)
  for (const x of b.set) set.set(x.id, x)
  const removed = new Set([...a.removed.filter((id) => !b.set.some((x) => x.id === id)), ...b.removed])
  return { set: [...set.values()], removed: [...removed] }
}
/** `later` applied after `earlier`, as one set of edits. */
function mergeEdits(earlier: Edits, later: Edits): Edits {
  return {
    addOnly: earlier.addOnly && later.addOnly,
    favorites: mergeLists(earlier.favorites, later.favorites),
    recents: mergeLists(earlier.recents, later.recents),
  }
}

/** An earlier build's held change, as v3 held edits with its original time (so it expires when it
 *  would have under the 48-hour rule); the old key is removed only once the new one is stored. */
function migrateHeldV2(owner: string, now: number): void {
  const old = readJSON(v2HeldKey(owner))
  if (!old) return
  const pending = asSnapshot(old.pending)
  const fresh = typeof old.heldAt === 'number' && now >= old.heldAt && now - old.heldAt <= HELD_FOR_MS
  if (pending && fresh && !readJSON(heldKey(owner))) {
    writeJSON(heldKey(owner), { v: 4, batches: [{ heldAt: old.heldAt, edits: diffEdits(asSnapshot(old.base), pending) }] })
    if (!readJSON(heldKey(owner))) return // not stored (storage full or blocked): keep the old one
  }
  writeJSON(v2HeldKey(owner), null)
}

function asEdits(v: unknown): Edits | null {
  const e = v as Partial<Edits> | null
  const ok = (l: unknown) => !!l && Array.isArray((l as ListEdits<unknown>).set) && Array.isArray((l as ListEdits<unknown>).removed)
    && (l as ListEdits<unknown>).removed.every((x) => typeof x === 'string')
  return e && typeof e.addOnly === 'boolean' && ok(e.favorites) && ok(e.recents) ? e as Edits : null
}

/** The edits held for this account (every unexpired batch, applied in order), or null. */
export function heldPending(owner: string, now = Date.now()): Edits | null {
  const batches = heldBatches(owner, now)
  return batches.length ? batches.map((b) => b.edits).reduce(mergeEdits) : null
}

/** What is held now, as stored, to tell whether it changed between an offer and its answer. */
export function heldRevision(owner: string): string {
  try {
    return localStorage.getItem(heldKey(owner)) ?? ''
  } catch {
    return ''
  }
}

export class HeldChanged extends Error {}

/** Adds the held edits to the account's current copy as unsent edits (with whatever this browser
 *  already had unsent), then drops the held copy, all inside the account's lock. With `revision`
 *  (heldRevision when the user was asked), nothing happens (HeldChanged) if the held edits have
 *  changed since: another tab restored or discarded them, or a session added a batch. */
export async function restoreHeld(owner: string, edits: Edits, now = syncNow(), session?: string, revision?: string): Promise<SyncRecord> {
  const rec = await updateRecord(owner, (r) => {
    if (revision !== undefined && heldRevision(owner) !== revision) throw new HeldChanged('Held edits changed')
    const updatedAt = new Date(Math.max(now, after(r.local.updatedAt), after(r.base?.updatedAt))).toISOString()
    const local = applyDiff(r.local, edits, updatedAt)
    return sameContent(local, r.local) ? null : { ...r, rev: r.rev + 1, dirty: true, local }
  }, session)
  await locked(`kova-local:${owner}`, () => {
    if (revision === undefined || heldRevision(owner) === revision) clearHeld(owner)
  })
  return rec
}

/** The user discarded the held edits: dropped inside the account's lock, and only if they are
 *  still what was offered (`revision`). False when they changed meanwhile. */
export function discardHeld(owner: string, revision: string): Promise<boolean> {
  return locked(`kova-local:${owner}`, () => {
    if (heldRevision(owner) !== revision) return false
    clearHeld(owner)
    return true
  })
}

/** Drops the held edits (restored, or discarded by the user). */
export function clearHeld(owner: string): void {
  writeJSON(heldKey(owner), null)
}

/** A short, non-reversible tag for an account's session (FNV-1a), so the sign-out marker names
 *  which session the user ended without storing the account id. */
export function sessionTag(userId: string, sessionId: string): string {
  let h = 0x811c9dc5
  for (const ch of `${userId}:${sessionId}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

/** Set just before a sign-out the user asked for, naming the session it ends (sessionTag), so
 *  every tab of this browser can tell it from a session that expired. */
const SIGN_OUT_KEY = 'kova.user-signed-out.v3'
export function markUserSignOut(tag: string, now = Date.now()): void {
  try {
    localStorage.removeItem('kova.user-signed-out.v2')
    localStorage.setItem(SIGN_OUT_KEY, JSON.stringify({ tag, at: now }))
  } catch {
    // Storage blocked: this tab still knows (its own sign-out goes through signOutClean).
  }
}
/** Whether the session `tag` was ended by the user (in any tab, in the last minute). */
export function userSignedOut(tag: string | null, now = Date.now()): boolean {
  if (!tag) return false
  const rec = readJSON(SIGN_OUT_KEY)
  return !!rec && rec.tag === tag && typeof rec.at === 'number' && now - rec.at >= 0 && now - rec.at < 60_000
}
