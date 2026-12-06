import { describe, expect, it } from 'vitest'
import { busTimeUrl, parseBusRequest, trimBusReply } from './bustime'

describe('MTA Bus Time requests', () => {
  it('accepts the shapes the apps send', () => {
    expect(parseBusRequest({ line: 'M15+', stopId: '308209' })).toEqual({ line: 'M15+', stopId: '308209', operator: 'MTA NYCT', maxVisits: 4 })
    expect(parseBusRequest({ line: 'Bx12+', stopId: 'MTA_100002', operator: 'MTABC', maxVisits: 2 })).toEqual({ line: 'Bx12+', stopId: '100002', operator: 'MTABC', maxVisits: 2 })
    expect(typeof parseBusRequest({ line: 'SIM1C', stopId: '1' })).toBe('object')
  })
  it('refuses anything that could change the upstream query', () => {
    for (const bad of [
      { line: 'M15&key=x', stopId: '1' }, { line: 'M15', stopId: '1&LineRef=x' }, { line: '', stopId: '1' },
      { line: 'M15', stopId: 'MTA_abc' }, { line: 'M15', stopId: '1', operator: 'NJT' }, { line: 'M15', stopId: '1', maxVisits: 50 },
      { line: 'M15', stopId: '1', key: 'mine' }, { line: 42, stopId: '1' },
    ]) expect(typeof parseBusRequest(bad as Record<string, unknown>)).toBe('string')
  })
  it('the URL is Bus Time’s fixed host, with the key the server holds', () => {
    const url = new URL(busTimeUrl({ line: 'M15+', stopId: '308209', operator: 'MTA NYCT', maxVisits: 4 }, 'secret'))
    expect(url.origin + url.pathname).toBe('https://bustime.mta.info/api/siri/stop-monitoring.json')
    expect(url.searchParams.get('key')).toBe('secret')
    expect(url.searchParams.get('LineRef')).toBe('MTA NYCT_M15+')
    expect(url.searchParams.get('MonitoringRef')).toBe('308209')
  })
})

describe('MTA Bus Time replies', () => {
  const visit = (call: Record<string, unknown>) => ({ MonitoredVehicleJourney: { LineRef: 'MTA NYCT_M15+', VehicleRef: 'MTA NYCT_1234', MonitoredCall: call } })
  it('keeps the SIRI nesting with only arrival times and stops away', () => {
    const out = trimBusReply({ Siri: { ServiceDelivery: { ResponseTimestamp: 'x', StopMonitoringDelivery: [{ MonitoredStopVisit: [
      visit({ ExpectedArrivalTime: '2026-12-06T10:00:00.000-05:00', AimedArrivalTime: '2026-12-06T09:59:00.000-05:00', Extensions: { Distances: { StopsFromCall: 2, PresentableDistance: '2 stops' } } }),
      visit({ AimedArrivalTime: '2026-12-06T10:10:00-05:00' }),
      visit({ StopPointName: 'no times' }),
    ] }] } } })
    expect(out).toEqual({ Siri: { ServiceDelivery: { StopMonitoringDelivery: [{ MonitoredStopVisit: [
      { MonitoredVehicleJourney: { MonitoredCall: { ExpectedArrivalTime: '2026-12-06T10:00:00.000-05:00', AimedArrivalTime: '2026-12-06T09:59:00.000-05:00', Extensions: { Distances: { StopsFromCall: 2 } } } } },
      { MonitoredVehicleJourney: { MonitoredCall: { AimedArrivalTime: '2026-12-06T10:10:00-05:00' } } },
    ] }] } } })
  })
  it('a stop with no buses is an empty list; a body that isn’t SIRI is null', () => {
    expect(trimBusReply({ Siri: { ServiceDelivery: {} } })).toEqual({ Siri: { ServiceDelivery: { StopMonitoringDelivery: [{ MonitoredStopVisit: [] }] } } })
    expect(trimBusReply({ error: 'bad key' })).toBeNull()
    expect(trimBusReply('<html>')).toBeNull()
  })
})
