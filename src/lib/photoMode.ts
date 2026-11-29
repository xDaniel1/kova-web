// Google photos load with CORS so the photo sorter can read their pixels. Every load is a billed
// Place Photo call, so how a failed CORS load is handled is shared across the session:
//
//   unknown → the first CORS load that works sets 'cors': from then on a failure is a real failure
//             (a 404, a 429 from the proxy) and isn't retried. But three CORS failures in a row,
//             with no CORS success between them, go back to 'unknown': in a tab left open for
//             days the photo host may stop sending CORS headers, and the next failure should then
//             be retried without CORS rather than leave every photo blank until a reload.
//           → a photo that fails with CORS and then loads without it sets 'plain': the photo host
//             seems to have stopped sending CORS headers, so later photos load without CORS
//             straight away (one call each, unsorted) instead of failing in CORS mode first.
//
// 'plain' lasts 10 minutes, then CORS is tried again: a single failure can be a passing 503 or
// 429, and 'plain' for good would switch photo sorting off for the rest of the session. So a CORS
// outage costs a second call only for photos loading when it is (re)discovered, at most once per
// 10 minutes; a passing failure turns sorting off for at most 10 minutes.
type Mode = 'unknown' | 'cors' | 'plain'
let mode: Mode = 'unknown'
let plainSince = 0
let corsFailuresInARow = 0
export const PLAIN_FOR_MS = 10 * 60_000
export const CORS_FAILURES_BEFORE_RECHECK = 3

function current(): Mode {
  if (mode === 'plain' && Date.now() - plainSince > PLAIN_FOR_MS) mode = 'unknown'
  return mode
}

/** The crossOrigin a new photo load should use. */
export function photoCrossOrigin(): 'anonymous' | undefined {
  return current() === 'plain' ? undefined : 'anonymous'
}

/** A photo loaded with CORS. */
export function corsPhotoLoaded(): void {
  corsFailuresInARow = 0
  if (current() === 'unknown') mode = 'cors'
}

/** A photo failed to load with CORS. */
export function corsPhotoFailed(): void {
  if (current() !== 'cors') return
  corsFailuresInARow++
  if (corsFailuresInARow >= CORS_FAILURES_BEFORE_RECHECK) {
    mode = 'unknown'
    corsFailuresInARow = 0
  }
}

/** A photo that failed with CORS loaded without it. */
export function plainRetryLoaded(): void {
  if (current() === 'unknown') {
    mode = 'plain'
    plainSince = Date.now()
  }
}

/** Whether a photo that failed with CORS should be tried once more without it. */
export function retryPhotoWithoutCors(): boolean {
  return current() !== 'cors'
}

/** For tests: back to a fresh session. */
export function resetPhotoMode(): void {
  mode = 'unknown'
  plainSince = 0
  corsFailuresInARow = 0
}
