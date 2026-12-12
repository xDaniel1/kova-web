import { config } from './config'

export type Estimate = {
  state: 'live' | 'stale'
  arrival_at: string
  updated_at: string
  expires_at: string
  server_at: string
}
export type Result = Estimate | { state: 'expired' | 'invalid' | 'stopped' }

export async function readEta(token: string): Promise<Result> {
  if (!/^[a-f0-9]{64}$/.test(token)) return { state: 'invalid' }
  const response = await fetch(config.supabase.url + '/rest/v1/rpc/read_eta', {
    method: 'POST',
    headers: { apikey: config.supabase.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token: token }),
    cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error('Unavailable')
  return response.json()
}

export function stateAt(data: Estimate, now: number) {
  if (now >= Date.parse(data.expires_at)) return 'expired'
  if (now >= Date.parse(data.arrival_at) || now - Date.parse(data.updated_at) >= 120000) return 'stale'
  return data.state
}
