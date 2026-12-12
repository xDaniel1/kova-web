import { readEta, stateAt, type Estimate } from './lib/eta'
import './eta.css'

const token = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
let estimate: Estimate | undefined
let offset = 0
let done = false
let offline = false

function display(status: string, title: string, detail: string, time = '') {
  for (const [key, value] of Object.entries({ status, title, detail, time })) {
    const el = document.getElementById(key)!
    if (el.textContent !== value) el.textContent = value
  }
}

function finish(state: 'expired' | 'invalid' | 'stopped') {
  done = true
  estimate = undefined
  clearInterval(ticker)
  display('Shared ETA', { expired: 'Link expired', invalid: 'Link unavailable', stopped: 'Sharing stopped' }[state],
    'Ask the sender for a new link to see their arrival estimate.')
}

function render() {
  if (!estimate) return
  const now = Date.now() + offset
  const state = stateAt(estimate, now)
  if (state === 'expired') return finish(state)
  const stale = offline || state === 'stale'
  const arrival = Date.parse(estimate.arrival_at)
  const minutes = Math.ceil((arrival - now) / 60000)
  display(offline ? 'Connection lost · Retrying' : stale ? 'Updates delayed' : 'Live · In ' + minutes + ' min',
    stale ? 'Last estimate' : 'Estimated arrival',
    'Updated ' + clock.format(Date.parse(estimate.updated_at)) + ' · Expires ' + date.format(Date.parse(estimate.expires_at)),
    date.format(arrival))
}

async function poll() {
  if (done) return
  if (!document.hidden) {
    const start = Date.now()
    try {
      const data = await readEta(token)
      if (done) return
      if (!('arrival_at' in data)) return finish(data.state)
      estimate = data
      offset = Date.parse(data.server_at) - start
      offline = false
    } catch {
      offline = true
      if (!estimate && !done) display('Connection lost', 'ETA unavailable', 'Trying again in a minute.')
    }
    render()
  }
  if (!done) setTimeout(poll, offline ? 60000 : 30000)
}

const ticker = setInterval(render, 1000)
document.addEventListener('visibilitychange', render)
void poll()
