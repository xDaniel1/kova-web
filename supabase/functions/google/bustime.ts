// MTA Bus Time (SIRI stop monitoring) for the iOS and Android apps, so they ship without the MTA
// key. Not a Google call: free, no spend budget, but the key has a request quota, so callers
// pass the same minute limits as Google routes and each stop/line answer is shared for 30 s.
// Contract: README.md → "POST /mta/bus-arrivals".

import { asObject } from './policy.ts'

export const BUS_TIME_URL = 'https://bustime.mta.info/api/siri/stop-monitoring.json'
/** How long one stop/line answer is shared between callers (Bus Time updates about every 30 s). */
export const BUS_CACHE_MS = 30_000

/** MTA's two bus operators, as Bus Time namespaces line ids. */
const OPERATORS = ['MTA NYCT', 'MTABC'] as const
export type BusOperator = (typeof OPERATORS)[number]

export interface BusRequest {
  line: string
  stopId: string
  operator: BusOperator
  maxVisits: number
}

/** The app's request ({ line, stopId, operator?, maxVisits? }), or an error message. */
export function parseBusRequest(b: Record<string, unknown>): BusRequest | string {
  const extra = Object.keys(b).find((k) => !['line', 'stopId', 'operator', 'maxVisits'].includes(k))
  if (extra) return `unknown field ${extra}`
  // Route names: M15, M15+, Bx12+, Q44+, S79+, BM1, SIM1C, X27, B44+ …
  if (typeof b.line !== 'string' || !/^[A-Za-z]{1,4}[0-9]{1,3}[A-Za-z]?\+?$/.test(b.line)) return 'line must be a bus route like M15 or Bx12+'
  // Bus Time stop codes are numbers; the namespaced form (MTA_308209) is accepted too.
  const stop = typeof b.stopId === 'string' ? /^(?:MTA_)?([0-9]{1,9})$/.exec(b.stopId)?.[1] : undefined
  if (!stop) return 'stopId must be a Bus Time stop code'
  const operator = b.operator ?? 'MTA NYCT'
  if (!OPERATORS.includes(operator as BusOperator)) return 'operator must be MTA NYCT or MTABC'
  const maxVisits = b.maxVisits ?? 4
  if (typeof maxVisits !== 'number' || !Number.isInteger(maxVisits) || maxVisits < 1 || maxVisits > 10) return 'maxVisits must be 1-10'
  return { line: b.line, stopId: stop, operator: operator as BusOperator, maxVisits }
}

/** The Bus Time URL for a request. The key is added last and never logged or returned. */
export function busTimeUrl(r: BusRequest, key: string): string {
  const q = new URLSearchParams({
    key,
    version: '2',
    MonitoringRef: r.stopId,
    LineRef: `${r.operator}_${r.line}`,
    MaximumStopVisits: String(r.maxVisits),
  })
  return `${BUS_TIME_URL}?${q}`
}

const str = (v: unknown, max = 40) => (typeof v === 'string' && v.length <= max ? v : undefined)

/**
 * Bus Time's reply cut down to what the apps read, in the same SIRI nesting (so an app's
 * existing parser keeps working): each visit's expected and aimed arrival and stops away.
 * Null when the body isn't SIRI stop monitoring at all.
 */
export function trimBusReply(data: unknown): Record<string, unknown> | null {
  const delivery = asObject(asObject(asObject(data)?.Siri)?.ServiceDelivery)
  if (!delivery) return null
  const monitoring = delivery.StopMonitoringDelivery
  if (monitoring !== undefined && !Array.isArray(monitoring)) return null
  const visits = (Array.isArray(monitoring) ? monitoring : []).flatMap((m) => {
    const list = asObject(m)?.MonitoredStopVisit
    return Array.isArray(list) ? list : []
  })
  const out = visits.slice(0, 10).flatMap((v) => {
    const call = asObject(asObject(asObject(v)?.MonitoredVehicleJourney)?.MonitoredCall)
    if (!call) return []
    const expected = str(call.ExpectedArrivalTime)
    const aimed = str(call.AimedArrivalTime)
    if (!expected && !aimed) return []
    const stops = asObject(asObject(call.Extensions)?.Distances)?.StopsFromCall
    const stopsAway = Number.isInteger(stops) && (stops as number) >= 0 && (stops as number) < 1000 ? stops : undefined
    return [{
      MonitoredVehicleJourney: {
        MonitoredCall: {
          ...(expected ? { ExpectedArrivalTime: expected } : {}),
          ...(aimed ? { AimedArrivalTime: aimed } : {}),
          ...(stopsAway !== undefined ? { Extensions: { Distances: { StopsFromCall: stopsAway } } } : {}),
        },
      },
    }]
  })
  return { Siri: { ServiceDelivery: { StopMonitoringDelivery: [{ MonitoredStopVisit: out }] } } }
}
