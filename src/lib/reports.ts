import { supabase } from './supabase'

// Mirrors Waypoint/Services/TrafficReportsService.swift: same table, same kind strings, same
// two-hour freshness window. Reading needs a signed-in user (RLS), filing writes as that user.

export type ReportKind = 'Accident' | 'Hazard' | 'Road Closed' | 'Slow Traffic' | 'Speed Trap'

export const REPORT_KINDS: { kind: ReportKind; icon: string; color: string }[] = [
  { kind: 'Accident', icon: '💥', color: '#ff3b30' },
  { kind: 'Hazard', icon: '⚠️', color: '#ff9500' },
  { kind: 'Road Closed', icon: '🚧', color: '#1c1c1e' },
  { kind: 'Slow Traffic', icon: '🐢', color: '#ffcc00' },
  { kind: 'Speed Trap', icon: '🚓', color: '#ff2d55' },
]

export interface TrafficReport {
  id: string
  /** Filed by the signed-in user. Other drivers' ids are never kept (the database masks them). */
  mine: boolean
  kind: ReportKind
  latitude: number
  longitude: number
  createdAt: string
}

export const STALE_AFTER_MS = 2 * 60 * 60 * 1000

export interface Bounds {
  south: number
  west: number
  north: number
  east: number
}

/** What the database shows for another driver's user_id: their id is masked to zeros. */
export const MASKED_USER_ID = '00000000-0000-0000-0000-000000000000'

/** Whether a row's user_id is the signed-in user's. Masked, missing or null ids are never "mine". */
export function isMine(rowUserID: unknown, currentUserID: string | null): boolean {
  return !!currentUserID && currentUserID !== MASKED_USER_ID && rowUserID === currentUserID
}

/** Ignore malformed or future report kinds without breaking the remaining map markers. The
 *  user_id isn't required: other drivers' come back masked (or not at all). */
export function isReportRow(r: Record<string, unknown>): boolean {
  return typeof r.id === 'string' && (r.user_id === undefined || r.user_id === null || typeof r.user_id === 'string') &&
    REPORT_KINDS.some((entry) => entry.kind === r.kind) &&
    typeof r.latitude === 'number' && Number.isFinite(r.latitude) && Math.abs(r.latitude) <= 90 &&
    typeof r.longitude === 'number' && Number.isFinite(r.longitude) && Math.abs(r.longitude) <= 180 &&
    typeof r.created_at === 'string' && Number.isFinite(Date.parse(r.created_at))
}

/** Recent reports in view. `user_id` is read only to tell the user's own reports apart, and is
 *  not kept: the result says `mine`, never whose. */
export async function fetchReports(bounds: Bounds, currentUserID: string | null): Promise<TrafficReport[]> {
  const since = new Date(Date.now() - STALE_AFTER_MS).toISOString()
  const { data, error } = await supabase
    .from('traffic_reports')
    .select('id, user_id, kind, latitude, longitude, created_at')
    .gte('created_at', since)
    .gte('latitude', bounds.south)
    .lte('latitude', bounds.north)
    .gte('longitude', bounds.west)
    .lte('longitude', bounds.east)
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) throw error
  return (data ?? []).filter(isReportRow).map((r) => ({
    id: r.id as string,
    mine: isMine(r.user_id, currentUserID),
    kind: r.kind as ReportKind,
    latitude: r.latitude as number,
    longitude: r.longitude as number,
    createdAt: r.created_at as string,
  }))
}

export async function fileReport(userID: string, kind: ReportKind, latitude: number, longitude: number): Promise<void> {
  const { error } = await supabase.from('traffic_reports').insert({ user_id: userID, kind, latitude, longitude })
  if (error) throw error
}

export async function deleteReport(id: string): Promise<void> {
  const { error } = await supabase.from('traffic_reports').delete().eq('id', id)
  if (error) throw error
}

/** Flag someone else's report; two flags from different drivers remove it (database trigger). */
export async function flagReport(id: string, userID: string): Promise<void> {
  const { error } = await supabase.from('traffic_report_flags').insert({ report_id: id, flagged_by: userID })
  if (error) throw error
}

export function ageLabel(createdAt: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((now - Date.parse(createdAt)) / 60_000))
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.round(minutes / 60)} hr ago`
}
