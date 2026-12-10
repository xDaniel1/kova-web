/**
 * The refresh schedule behind useRemoteControls, kept free of React and the DOM so it can be tested.
 * Every call checks in with Tower when the page is visible (reportClient itself sends at most once per UTC
 * hour), before and regardless of the 30-second limit on reloading config and messages. A page that opens
 * hidden (a background tab, a prerender) does not check in; the visibilitychange handler does when it is shown.
 */
export const REFRESH_INTERVAL_MS = 30_000

export function createRefresher(deps: { checkIn: () => void; load: () => Promise<void>; visible: () => boolean; now: () => number }) {
  let last: number | null = null
  return async (force = false): Promise<void> => {
    if (deps.visible()) deps.checkIn()
    if (!force && last !== null && deps.now() - last < REFRESH_INTERVAL_MS) return
    last = deps.now()
    await deps.load()
  }
}
