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

export interface SyncRecord {
  v: 3; rev: number; local: Snapshot; base: ServerCopy | null; dirty: boolean
  /** What this browser pushed and saw land, for up to 7 days (see journalCheck). */
  journal?: Journal
  /** Ids of unsent entries that may only add (restored from a held batch that had no base). */
  addOnly?: IdLists
}
export interface IdLists { favorites: string[]; recents: string[] }
/** One change this browser pushed and saw land as server `version` (`item` null: a deletion). */
export interface JournalEntry<T> { id: string; item: T | null; at: number; version: number }
export interface Journal { favorites: JournalEntry<FavoritePlace>[]; recents: JournalEntry<RecentSearch>[] }
/** How long a pushed change is watched for (a bridge until the after-mobile enforcement). */
export const JOURNAL_MS = 7 * 24 * 3_600_000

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

const asSnapshot = (v: unknown): Snapshot | null => (v ? parse(JSON.stringify(v)) : null)

// ---- Account storage
//
// A signed-in account's data (its record and held edits) is kept in localStorage, shared by this
// browser's tabs, only where Web Locks exist (navigator.locks: Safari 15.4+, Chrome 69+, Firefox
// 96+), since every change to it is made inside a cross-tab lock. Without them it lives only in this
// tab's memory: nothing of the account is written to disk, no edits are held across a sign-out,
// and unsent edits are sent while the tab is open or lost when it closes.

/** Whether account data is kept in localStorage (Web Locks available). */
export const persistAccounts = (): boolean => typeof navigator !== 'undefined' && !!navigator.locks
const memory = new Map<string, string>()

/** A storage write that didn't happen (quota exceeded, storage blocked). */
export class StorageFailed extends Error {}

function acctGet(key: string): string | null {
  if (!persistAccounts()) return memory.get(key) ?? null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function acctRead(key: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(acctGet(key) ?? 'null') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}
/** Stores an account value; throws StorageFailed when it couldn't be stored, so nothing that
 *  depends on it (dropping the copy it replaces) happens. */
function acctWrite(key: string, value: unknown): void {
  const raw = JSON.stringify(value)
  if (!persistAccounts()) {
    memory.set(key, raw)
    return
  }
  try {
    localStorage.setItem(key, raw)
  } catch (e) {
    throw new StorageFailed(`Couldn't store ${key.split('.user.')[0]}: ${(e as Error).message}`)
  }
}
/** Removes an account value (from memory, and from localStorage, where an earlier build or an
 *  earlier visit may have left it). */
function acctRemove(key: string): void {
  memory.delete(key)
  try {
    localStorage.removeItem(key)
  } catch {
    // Storage blocked: nothing there to remove.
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
  return owner ? loadRecord(owner).local : readGuest() ?? emptySnapshot()
}

/** The signed-out copy only; an account's copy changes through editLocal. Written under the
 *  `kova-guest` lock that clearImportable and editGuest also take, so an import in another tab never
 *  removes a place saved here meanwhile. Writes from one tab keep their order (the lock's queue).
 *  Without Web Locks that lock covers this tab only: across tabs it is best effort there. */
export function saveGuest(snapshot: Snapshot): Promise<void> {
  return locked(GUEST_LOCK, () => writeGuest(snapshot))
}
const GUEST_LOCK = 'kova-guest'

/** The signed-out copy as this tab last read or wrote it. Storage that is blocked (getItem throws)
 *  or full (setItem throws) never loses a signed-out edit: the copy carries on in memory, and while
 *  the last write didn't reach storage, memory is the copy (what storage holds is older). */
const withoutId = (x: { id: string }) => JSON.stringify({ ...x, id: undefined })
function addMissing<T extends { id: string }>(into: T[], mine: T[]): T[] {
  const out = [...into]
  for (const x of mine) if (!out.some((y) => y.id === x.id || withoutId(y) === withoutId(x))) out.push(x)
  return out
}
let guestMem: Snapshot | null = null
let guestMemAhead = false
/** The raw stored value this tab's copy was last read from or written as: while this tab is ahead,
 *  a different stored value means another tab saved meanwhile. */
let guestBase: string | null = null
function readGuest(): Snapshot | null {
  let raw: string | null
  try {
    raw = localStorage.getItem(GUEST_KEY)
  } catch {
    return guestMem // blocked storage: this tab's copy
  }
  if (!guestMemAhead) {
    guestBase = raw
    guestMem = parse(raw)
    return guestMem
  }
  if (raw === guestBase) return guestMem // nobody else wrote: this tab's newer copy stands
  // Another tab saved while this tab's last edits couldn't be stored: take its copy and re-apply
  // this tab's unsaved difference (by id) on top, instead of either side overwriting the other.
  const stored = parse(raw) ?? emptySnapshot()
  const mine = guestMem ?? emptySnapshot()
  const updatedAt = new Date(Math.max(Date.parse(stored.updatedAt) + 1, Date.parse(mine.updatedAt))).toISOString()
  const base = parse(guestBase)
  guestMem = base
    ? applyDiff(stored, diffEdits(base, mine), updatedAt)
    // Nothing was stored when this tab started: all of its places are its own unsaved edits. Each is
    // added unless the other tab's copy has that id or the very same entry (not just the same spot).
    : { ...stored, favorites: addMissing(stored.favorites, mine.favorites), recents: addMissing(stored.recents, mine.recents).sort((x, y) => Date.parse(y.date) - Date.parse(x.date)).slice(0, 30), updatedAt }
  guestBase = raw
  return guestMem
}
function writeGuest(snapshot: Snapshot | null): void {
  guestMem = snapshot
  try {
    const raw = snapshot ? JSON.stringify(snapshot) : null
    if (raw) localStorage.setItem(GUEST_KEY, raw)
    else localStorage.removeItem(GUEST_KEY)
    guestBase = raw
    guestMemAhead = false
  } catch {
    guestMemAhead = true // kept in memory for this tab (guestBase stays what storage held)
  }
}

/** A signed-out edit: `update` applied to the stored signed-out copy (read, changed and written
 *  inside the `kova-guest` lock), so a place another signed-out tab saved is never overwritten by
 *  this tab's older in-memory copy. Returns the copy as stored. */
export function editGuest(update: (s: Snapshot) => Partial<Snapshot>, now = Date.now()): Promise<Snapshot> {
  return locked(GUEST_LOCK, () => {
    const cur = readGuest() ?? emptySnapshot()
    const next = { ...cur, ...update(cur), updatedAt: new Date(Math.max(now, Date.parse(cur.updatedAt) + 1)).toISOString() }
    writeGuest(next)
    return next
  })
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
  const rec: SyncRecord = { v: 3, rev: raw.rev, local, base: asServerCopy(raw.base), dirty: raw.dirty }
  const journal = asJournal(raw.journal)
  if (journal) rec.journal = journal
  const addOnly = asIdLists(raw.addOnly)
  if (addOnly) rec.addOnly = addOnly
  return rec
}
function asIdLists(v: unknown): IdLists | null {
  const x = v as Partial<IdLists> | null
  const ok = (l: unknown) => Array.isArray(l) && l.every((id) => typeof id === 'string')
  return x && ok(x.favorites) && ok(x.recents) ? { favorites: x.favorites!, recents: x.recents! } : null
}
function asJournal(v: unknown): Journal | null {
  const x = v as Partial<Journal> | null
  const ok = (l: unknown) => Array.isArray(l) && l.every((e) => !!e && typeof e.id === 'string' && typeof e.at === 'number' && typeof e.version === 'number' && (e.item === null || (typeof e.item === 'object' && e.item.id === e.id)))
  return x && ok(x.favorites) && ok(x.recents) ? x as Journal : null
}

/** The copy an earlier build kept under several keys, as one record. A change it hadn't sent is
 *  still unsent; a copy never reconciled with the server is unsent too, with no base, so it can
 *  only add to the server copy (see rebasePending). */
function migrateV2(id: string): SyncRecord {
  const local = parse(acctGet(v2.local(id)))
  const pending = parse(acctGet(v2.pending(id)))
  const baseRec = acctRead(v2.pendingBase(id))
  const synced = acctGet(v2.synced(id)) === '1'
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
  const rec = parseRecord(acctRead(recordKey(id)))
  if (rec) return rec
  const legacy = acctGet(v2.local(id)) !== null || acctGet(v2.pending(id)) !== null
  // Read only: the earlier keys become the record when it is next written (updateRecord, with its
  // session check), and are removed then.
  return legacy ? migrateV2(id) : { v: 3, rev: 0, local: emptySnapshot(), base: null, dirty: false }
}

/** Runs `fn` holding the named lock, across this browser's tabs (navigator.locks). Without Web
 *  Locks, account data is this tab's alone (persistAccounts), so a queue within the tab is enough;
 *  `ifAvailable` then always runs. With `ifAvailable`, `fn` is skipped (undefined) when another tab
 *  holds the lock. */
const tabChains = new Map<string, Promise<unknown>>()
export function locked<T>(name: string, fn: () => Promise<T> | T): Promise<T>
export function locked<T>(name: string, fn: () => Promise<T> | T, opts: { ifAvailable: true }): Promise<T | undefined>
export function locked<T>(name: string, fn: () => Promise<T> | T, opts: { ifAvailable?: boolean } = {}): Promise<T | undefined> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(name, { ifAvailable: !!opts.ifAvailable }, async (lock) => (lock ? await fn() : undefined)) as Promise<T | undefined>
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

/** Read-modify-write of an account's record inside its lock, from the stored record. `fn` returns
 *  the new record, or null to leave it. The stored record afterwards is returned. With `session`,
 *  nothing is written (SyncPaused) unless that session is still the signed-in one, checked inside
 *  the lock: a push or edit that finishes after its session ended never brings the account back. */
export function updateRecord(id: string, fn: (rec: SyncRecord) => SyncRecord | null, session?: string): Promise<SyncRecord> {
  return locked(`kova-local:${id}`, () => {
    const rec = loadRecord(id)
    const next = fn(rec)
    if (!next) return rec
    // Checked last, right before the write, in the same task and inside the cross-tab lock.
    if (session !== undefined && !sessionIsCurrent(session)) throw new SyncPaused('The session that made this change has ended')
    acctWrite(recordKey(id), next) // throws StorageFailed: then the earlier keys stay too
    for (const key of Object.values(v2)) acctRemove(key(id)) // migrated into the record now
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
    const local = { ...rec.local, ...update(rec.local), updatedAt }
    const next: SyncRecord = { ...rec, rev: rec.rev + 1, dirty: true, local }
    // An entry the user changes or removes here is their own edit now, no longer add-only.
    if (rec.addOnly) {
      const keep = <T extends { id: string }>(ids: string[], before: T[], after: T[]) =>
        ids.filter((i) => { const b = before.find((x) => x.id === i); const a = after.find((x) => x.id === i); return !!a && !!b && sameEntry(b, a) })
      next.addOnly = { favorites: keep(rec.addOnly.favorites, rec.local.favorites, local.favorites), recents: keep(rec.addOnly.recents, rec.local.recents, local.recents) }
    }
    return next
  }, session)
}

const sameContent = (a: Snapshot, b: Snapshot) =>
  JSON.stringify([a.favorites, a.recents]) === JSON.stringify([b.favorites, b.recents])

/** The record once the server copy `remote` has been fetched: with no unsent edits it simply takes
 *  the server copy; unsent edits are applied to it (rebasePending) and stay unsent. */
export function reconcileRecord(rec: SyncRecord, remote: ServerCopy | null, now = syncNow()): SyncRecord {
  if (!remote) return { ...rec, base: null, dirty: rec.dirty || hasContent(rec.local) }
  // What this browser pushed that a newer server copy lost (an older app's whole-copy save) is
  // applied again, under this browser's unsent edits, and sent again.
  const { journal, restore } = journalCheck(rec.journal, remote, Date.now())
  const target = restore ? applyDiff(remote, restore, remote.updatedAt) : remote
  const withJournal = (r: SyncRecord): SyncRecord => {
    const next = { ...r }
    if (journal) next.journal = journal
    else delete next.journal
    if (!next.dirty) delete next.addOnly // nothing unsent: nothing add-only
    return next
  }
  const stamp = new Date(Math.max(now, after(remote.updatedAt))).toISOString()
  if (!rec.dirty) {
    const dirty = !sameContent(target, remote)
    return withJournal({ ...rec, rev: rec.rev + 1, local: dirty ? { ...target, updatedAt: stamp } : remote, base: remote, dirty })
  }
  const local = rebasePending(rec.base, rec.local, target, new Date(now).toISOString(), rec.addOnly)
  const dirty = !sameContent(local, remote)
  return withJournal({ ...rec, rev: rec.rev + 1, local: dirty ? local : remote, base: remote, dirty })
}

/** The journal against a fetched server copy. Only a copy newer than an entry's own push says
 *  anything about it: an entry whose item is there as pushed (or still absent, for a deletion) is
 *  done; an item changed there was edited later by someone else, and theirs stands; an item missing
 *  (or a deleted one back) was lost to a write that never saw it, and is returned to restore.
 *  Entries older than JOURNAL_MS go. */
export function journalCheck(journal: Journal | undefined, remote: ServerCopy, now: number): { journal: Journal | null; restore: Edits | null } {
  if (!journal) return { journal: null, restore: null }
  const restore: Edits = { addOnly: false, favorites: { set: [], removed: [] }, recents: { set: [], removed: [] } }
  const check = <T extends { id: string }>(entries: JournalEntry<T>[], there: T[], out: ListEdits<T>) => entries.filter((e) => {
    if (now - e.at > JOURNAL_MS) return false
    if (remote.version === null || remote.version <= e.version) return true // not newer: nothing to learn
    const found = there.find((x) => x.id === e.id)
    if (e.item) {
      if (found) return false // there as pushed, or edited later by someone else: done either way
      out.set.push(e.item)
      return true
    }
    if (!found) return false // still deleted
    out.removed.push(e.id)
    return true
  })
  const next: Journal = {
    favorites: check(journal.favorites, remote.favorites, restore.favorites),
    recents: check(journal.recents, remote.recents, restore.recents),
  }
  const any = restore.favorites.set.length + restore.favorites.removed.length + restore.recents.set.length + restore.recents.removed.length > 0
  return { journal: next.favorites.length + next.recents.length ? next : null, restore: any ? restore : null }
}

/** `journal` with what one push changed (`edits`, relative to the copy it replaced) recorded as
 *  landed in `version`; a later entry for an id replaces the earlier one. */
export function journalPush(journal: Journal | undefined, edits: Edits, version: number, now: number): Journal | null {
  const put = <T extends { id: string }>(entries: JournalEntry<T>[], list: ListEdits<T>) => {
    const changed = new Map<string, JournalEntry<T>>()
    for (const item of list.set) changed.set(item.id, { id: item.id, item, at: now, version })
    for (const id of list.removed) changed.set(id, { id, item: null, at: now, version })
    return [...entries.filter((e) => !changed.has(e.id) && now - e.at <= JOURNAL_MS), ...changed.values()]
  }
  const next = { favorites: put(journal?.favorites ?? [], edits.favorites), recents: put(journal?.recents ?? [], edits.recents) }
  return next.favorites.length + next.recents.length ? next : null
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
      const sentEdits = diffEdits(rec.base, sent)
      try {
        const landed = await deps.push(id, sent, rec.base?.version ?? null)
        rec = await updateRecord(id, (r) => {
          const base: ServerCopy = { ...sent, updatedAt: landed.updatedAt, version: landed.version }
          // What this push changed is watched for a while (journalCheck), in case an older app's
          // whole-copy save drops it.
          const journal = journalPush(r.journal, sentEdits, landed.version, Date.now())
          const next: SyncRecord = r.rev === sentRev
            ? { ...r, base, dirty: false, local: { ...r.local, updatedAt: landed.updatedAt } }
            : { ...r, base } // edited meanwhile: those edits stay unsent, now against what landed
          if (journal) next.journal = journal
          else delete next.journal
          if (!next.dirty) delete next.addOnly // landed: nothing unsent is add-only any more
          return next
        }, deps.session)
        if (!rec.dirty) return rec
      } catch (error) {
        if (error instanceof SyncConflict) {
          needFetch = true
        } else if (error instanceof ClockAhead && !clockRetried) {
          clockRetried = true
          noteServerTime(error.serverTime)
          if (rec.base && Date.parse(rec.base.updatedAt) > error.serverTime + 5 * 60_000) {
            // The server copy this was based on is itself stamped in the future (a fast clock wrote
            // it before the check existed; the database has since moved it back): stamping after it
            // would be refused again, so read it again and rebase on the corrected clock (the
            // unsent copy's own future time is dropped first, or the rebase would keep it).
            needFetch = true
            const stamp = new Date(error.serverTime).toISOString()
            rec = await updateRecord(id, (r) => ({ ...r, local: { ...r.local, updatedAt: stamp } }), deps.session)
          } else {
            const stamp = new Date(Math.max(error.serverTime, after(rec.base?.updatedAt))).toISOString()
            rec = await updateRecord(id, (r) => ({ ...r, local: { ...r.local, updatedAt: stamp } }), deps.session)
          }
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
  const guest = readGuest()
  return hasContent(guest) ? guest : null
}

/** Drops what was imported (or discarded) from the guest copy: `shown` is the copy importable()
 *  returned. Under the guest writers' lock (cross-tab only with Web Locks; this tab only without), the stored copy is removed only if it is still exactly
 *  that; if another signed-out tab saved meanwhile, only the places that were shown (same id, same
 *  content) go and the rest stays, to be offered again. */
export function clearImportable(shown: Snapshot): Promise<void> {
  return locked(GUEST_LOCK, () => {
    const now = readGuest()
    if (!now) return
    if (JSON.stringify(now) === JSON.stringify(shown)) return writeGuest(null)
    const gone = (list: { id: string }[]) => new Set(list.map((x) => JSON.stringify(x)))
    const favs = gone(shown.favorites)
    const recs = gone(shown.recents)
    const rest: Snapshot = {
      ...now,
      favorites: now.favorites.filter((f) => !favs.has(JSON.stringify(f))),
      recents: now.recents.filter((r) => !recs.has(JSON.stringify(r))),
    }
    writeGuest(hasContent(rest) ? rest : null)
  })
}

/** True when `server` already holds every place of `incoming` (importing it again adds nothing). */
export function importLanded(server: Snapshot, incoming: Snapshot): boolean {
  const has = <T extends { id: string; latitude: number; longitude: number }>(list: T[], x: T) => list.some((y) => y.id === x.id || near(y, x))
  // A recent older than 30 newer ones is dropped by the import itself (mergeImport keeps 30).
  const oldest = server.recents.length >= 30 ? Math.min(...server.recents.map((r) => Date.parse(r.date))) : -Infinity
  return incoming.favorites.every((f) => has(server.favorites, f))
    && incoming.recents.every((r) => has(server.recents, r) || Date.parse(r.date) < oldest)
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

/** `addOnly`: ids in `set` that may only add (held edits merged from a batch that had no base):
 *  never replacing a server entry with that id, nor duplicating one at the same spot. */
interface ListEdits<T> { set: T[]; removed: string[]; addOnly?: string[] }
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
  const onlyAdd = new Set(edits.addOnly ?? [])
  for (const entry of edits.set) {
    if ((addOnly || onlyAdd.has(entry.id)) && [...next.values()].some((x) => x.id === entry.id || near(x, entry))) continue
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
export function rebasePending(base: Snapshot | null, local: Snapshot, remote: Snapshot, now: string, addOnly?: IdLists): Snapshot {
  const updatedAt = new Date(Math.max(Date.parse(now), Date.parse(local.updatedAt), Date.parse(remote.updatedAt) + 1)).toISOString()
  // Nobody else wrote since our last reconcile: the local copy goes as it is (order included).
  if (base && 'version' in base && 'version' in remote && base.version !== null && base.version === remote.version) return { favorites: local.favorites, recents: local.recents, updatedAt }
  return applyDiff(remote, withAddOnly(diffEdits(base, local), addOnly), updatedAt)
}
/** `edits` with the record's add-only ids marked on its entries. */
function withAddOnly(edits: Edits, ids?: IdLists): Edits {
  if (!ids) return edits
  const mark = <T extends { id: string }>(l: ListEdits<T>, only: string[]) => ({ ...l, addOnly: [...new Set([...(l.addOnly ?? []), ...l.set.filter((x) => only.includes(x.id)).map((x) => x.id)])] })
  return { ...edits, favorites: mark(edits.favorites, ids.favorites), recents: mark(edits.recents, ids.recents) }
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
    acctRemove(heldKey(owner))
    acctRemove(v2HeldKey(owner))
  }
  acctRemove(recordKey(owner))
  for (const key of Object.values(v2)) acctRemove(key(owner))
}

/** The end of an account's session on this device, inside the account's lock so no edit or push
 *  is halfway through: its unsent edits are held first when `hold` (holdPending), then its copy is
 *  removed (forgetUser). `lost` is true when there were unsent edits to hold and they couldn't be
 *  stored even after freeing the account's copy: the caller tells the user (never silent). */
export function endAccount(owner: string, { hold }: { hold: boolean }): Promise<{ lost: boolean }> {
  return locked(`kova-local:${owner}`, () => {
    let lost = false
    try {
      if (hold) holdPending(owner)
    } catch (e) {
      // Couldn't store them (storage full): the account still leaves this device.
      console.warn('kova: unsent edits could not be kept', (e as Error).message)
      lost = true
    }
    forgetUser(owner, { keepHeld: hold })
    return { lost }
  })
}

/** A session that ended without the user asking (it expired): keeps only the account's unsent
 *  edits (never its other places), to offer when the same account signs in again within 48 hours.
 *  Each expired session's edits are a batch with its own time, so a later one never extends an
 *  earlier one's 48 hours. Nothing is kept when nothing was unsent, or when account data isn't
 *  persisted (no Web Locks). Call inside the account lock (endAccount); expired batches are pruned
 *  and an earlier build's held change is moved over here, the old key removed only once the new
 *  record is stored (StorageFailed otherwise). If storage is full, the account's own copy (about to
 *  be removed anyway) is removed first and the write retried once with only the unsent edits; a
 *  second failure throws StorageFailed, the earlier held edits left as they were. */
export function holdPending(owner: string, now = Date.now()): void {
  if (!persistAccounts()) return
  const rec = loadRecord(owner)
  if (!rec.dirty) return
  const held = { v: 4, batches: [...heldBatches(now, readHeld(owner)), { heldAt: now, edits: withAddOnly(diffEdits(rec.base, rec.local), rec.addOnly) }] }
  try {
    acctWrite(heldKey(owner), held)
  } catch (e) {
    if (!(e instanceof StorageFailed)) throw e
    // Make room: the edits are in `held` now; the full copy they came from goes.
    acctRemove(recordKey(owner))
    for (const key of Object.values(v2)) acctRemove(key(owner))
    acctWrite(heldKey(owner), held)
  }
  acctRemove(v2HeldKey(owner))
}

interface HeldBatch { heldAt: number; edits: Edits }
/** A batch stamped up to this far after `now` still counts (another tab's clock read a moment
 *  later); beyond it the stamp is invalid. */
const HELD_SKEW_MS = 5 * 60_000
const freshBatch = (b: HeldBatch | null, now: number): b is HeldBatch => !!b && b.heldAt <= now + HELD_SKEW_MS && now - b.heldAt <= HELD_FOR_MS
function asBatch(v: unknown): HeldBatch | null {
  const x = v as { heldAt?: unknown; edits?: unknown } | null
  const edits = asEdits(x?.edits)
  return edits && typeof x?.heldAt === 'number' ? { heldAt: x.heldAt, edits } : null
}
/** The stored held values, read once: everything an offer and its revision are built from. */
interface HeldRead { held: string | null; v2: string | null }
const readHeld = (owner: string): HeldRead => ({ held: acctGet(heldKey(owner)), v2: acctGet(v2HeldKey(owner)) })
const parseObj = (raw: string | null): Record<string, unknown> | null => {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    return v && typeof v === 'object' ? v as Record<string, unknown> : null
  } catch { return null }
}
/** The unexpired held batches in `read`, oldest first: the current record (v4, or v3's single
 *  batch) and an earlier build's held change (v2). Read only. */
function heldBatches(now: number, read: HeldRead): HeldBatch[] {
  const rec = parseObj(read.held)
  const raw: unknown[] = !rec ? [] : rec.v === 4 && Array.isArray(rec.batches) ? rec.batches : rec.v === 3 ? [{ heldAt: rec.heldAt, edits: rec.edits }] : []
  const batches = raw.map(asBatch)
  const old = parseObj(read.v2)
  const pending = asSnapshot(old?.pending)
  if (old && pending) batches.push(asBatch({ heldAt: old.heldAt, edits: diffEdits(asSnapshot(old.base), pending) }))
  return batches.filter((b) => freshBatch(b, now)).sort((a, b) => a.heldAt - b.heldAt)
}

/** `later` applied after `earlier`, as one set of edits. Each entry keeps whether its own batch
 *  could only add (`aAll`/`bAll`: the whole batch had no base), so merging an add-only batch with
 *  an ordinary one never lets the add-only entries overwrite the server's. */
function mergeLists<T extends { id: string }>(a: ListEdits<T>, b: ListEdits<T>, aAll: boolean, bAll: boolean): ListEdits<T> {
  const set = new Map(a.set.map((x) => [x.id, x]))
  const onlyAdd = new Set(a.set.filter((x) => aAll || a.addOnly?.includes(x.id)).map((x) => x.id))
  for (const id of b.removed) {
    set.delete(id)
    onlyAdd.delete(id)
  }
  for (const x of b.set) {
    set.set(x.id, x)
    if (bAll || b.addOnly?.includes(x.id)) onlyAdd.add(x.id)
    else onlyAdd.delete(x.id)
  }
  const removed = new Set([...a.removed.filter((id) => !b.set.some((x) => x.id === id)), ...b.removed])
  return { set: [...set.values()], removed: [...removed], addOnly: [...onlyAdd] }
}
function mergeEdits(earlier: Edits, later: Edits): Edits {
  return {
    addOnly: earlier.addOnly && later.addOnly,
    favorites: mergeLists(earlier.favorites, later.favorites, earlier.addOnly, later.addOnly),
    recents: mergeLists(earlier.recents, later.recents, earlier.addOnly, later.addOnly),
  }
}

function asEdits(v: unknown): Edits | null {
  const e = v as Partial<Edits> | null
  const ok = (l: unknown) => !!l && Array.isArray((l as ListEdits<unknown>).set) && Array.isArray((l as ListEdits<unknown>).removed)
    && (l as ListEdits<unknown>).removed.every((x) => typeof x === 'string')
    && ((l as ListEdits<unknown>).addOnly === undefined || (Array.isArray((l as ListEdits<unknown>).addOnly) && (l as ListEdits<unknown>).addOnly!.every((x) => typeof x === 'string')))
  return e && typeof e.addOnly === 'boolean' && ok(e.favorites) && ok(e.recents) ? e as Edits : null
}

/** The edits held for this account (every unexpired batch, applied in order), or null. Read only. */
export function heldPending(owner: string, now = Date.now()): Edits | null {
  const batches = heldBatches(now, readHeld(owner))
  return batches.length ? batches.map((b) => b.edits).reduce(mergeEdits) : null
}

/** What to offer the user: the held edits and a revision naming exactly what was read (stored
 *  values and the batches still fresh), both built from ONE read made under the account's lock,
 *  which is released before the user is asked. Answered with restoreHeld or discardHeld, which
 *  re-check it. */
export interface HeldOffer { edits: Edits; revision: string }
export function heldOffer(owner: string, now?: number): Promise<HeldOffer | null> {
  return locked(`kova-local:${owner}`, () => offerFrom(readHeld(owner), now ?? Date.now()))
}
function offerFrom(read: HeldRead, now: number): HeldOffer | null {
  const batches = heldBatches(now, read)
  if (!batches.length) return null
  return { edits: batches.map((b) => b.edits).reduce(mergeEdits), revision: revisionOf(read, batches) }
}
const revisionOf = (read: HeldRead, batches: HeldBatch[]): string => JSON.stringify([read.held, read.v2, batches.map((b) => b.heldAt)])
/** True when what is held now (read under the lock, at `now`) is still exactly `offer`. */
function stillOffered(owner: string, offer: HeldOffer, now: number): boolean {
  const read = readHeld(owner)
  const batches = heldBatches(now, read)
  return batches.length > 0 && revisionOf(read, batches) === offer.revision
}

export class HeldChanged extends Error {}

/** The user accepted `offer`: under ONE hold of the account's lock, the held edits are checked to
 *  be exactly what was offered and still unexpired (HeldChanged otherwise: another tab answered,
 *  a session added a batch, or one expired meanwhile), the session to still be the signed-in one,
 *  the edits applied to the account's copy (with whatever was already unsent) and stored, and only
 *  then the held edits removed. A failed store (StorageFailed) leaves them held. */
export function restoreHeld(owner: string, offer: HeldOffer, session?: string, now?: number): Promise<SyncRecord> {
  return locked(`kova-local:${owner}`, () => {
    // The time is read once the lock is held: an offer that expired while queued is refused.
    if (!stillOffered(owner, offer, now ?? Date.now())) throw new HeldChanged('Held edits changed')
    if (session !== undefined && !sessionIsCurrent(session)) throw new SyncPaused('The session has ended')
    const r = loadRecord(owner)
    const updatedAt = new Date(Math.max(syncNow(), after(r.local.updatedAt), after(r.base?.updatedAt))).toISOString()
    const local = applyDiff(r.local, offer.edits, updatedAt)
    let next: SyncRecord = sameContent(local, r.local) ? r : { ...r, rev: r.rev + 1, dirty: true, local }
    // Entries restored from a batch that had no base stay add-only while unsent, so a rebase onto a
    // newer server copy (a conflict) still never replaces the server's entry or duplicates a spot.
    const only = <T extends { id: string }>(l: ListEdits<T>, all: T[]) =>
      l.set.filter((x) => (offer.edits.addOnly || l.addOnly?.includes(x.id)) && all.some((y) => y.id === x.id && sameEntry(y, x))).map((x) => x.id)
    const fav = only(offer.edits.favorites, local.favorites)
    const rec = only(offer.edits.recents, local.recents)
    if (next !== r && fav.length + rec.length) {
      next = { ...next, addOnly: { favorites: [...new Set([...(r.addOnly?.favorites ?? []), ...fav])], recents: [...new Set([...(r.addOnly?.recents ?? []), ...rec])] } }
    }
    if (next !== r || !acctGet(recordKey(owner))) {
      acctWrite(recordKey(owner), next)
      for (const key of Object.values(v2)) acctRemove(key(owner))
    }
    clearHeld(owner)
    return next
  })
}

/** The user discarded `offer`: removed under the account's lock, only if still exactly what was
 *  offered. False when it changed meanwhile. */
export function discardHeld(owner: string, offer: HeldOffer, now?: number): Promise<boolean> {
  return locked(`kova-local:${owner}`, () => {
    if (!stillOffered(owner, offer, now ?? Date.now())) return false
    clearHeld(owner)
    return true
  })
}

/** At startup: every account's held edits on this browser lose their expired batches, and keys
 *  left with none are removed. Expired held edits are so removed the next time Kova is opened on
 *  this browser, whether or not that account signs in again (not at the 48-hour mark itself). Each account under its `kova-local` lock. Without Web Locks no account data is
 *  kept on disk, so any held keys there are leftovers and are removed. A failed write leaves the
 *  keys as they were (the next start tries again). */
export async function sweepHeld(now?: number): Promise<void> {
  const keys: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && /^kova\.held\.v[23]\.user\./.test(k)) keys.push(k)
    }
  } catch {
    return // storage blocked
  }
  if (!persistAccounts()) {
    for (const k of keys) try { localStorage.removeItem(k) } catch { /* blocked */ }
    return
  }
  const owners = new Set(keys.map((k) => k.replace(/^kova\.held\.v[23]\.user\./, '')))
  await Promise.all([...owners].map((owner) => locked(`kova-local:${owner}`, () => pruneHeld(owner, now ?? Date.now())).catch(() => {})))
}
/** Under the account's lock, with the time read once that lock is held (a batch another tab held
 *  while the sweep waited is fresh, not from the future). */
function pruneHeld(owner: string, now: number): void {
  const read = readHeld(owner)
  const fresh = heldBatches(now, read)
  if (!fresh.length) return clearHeld(owner)
  const rec = parseObj(read.held)
  const stored = rec && rec.v === 4 && Array.isArray(rec.batches) ? rec.batches.length : rec ? 1 : 0
  if (!read.v2 && rec?.v === 4 && stored === fresh.length) return // nothing expired
  acctWrite(heldKey(owner), { v: 4, batches: fresh })
  acctRemove(v2HeldKey(owner))
}

/** Drops the held edits (this build's and an earlier build's). */
export function clearHeld(owner: string): void {
  acctRemove(heldKey(owner))
  acctRemove(v2HeldKey(owner))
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
