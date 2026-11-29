// Google photos load with CORS so the photo sorter can read their pixels. Every load is a billed
// Place Photo call, so how a failed CORS load is handled is shared across the session:
//
//   unknown → the first CORS load that works sets 'cors': from then on a failure is a real failure
//             (a 404, a 429 from the proxy) and isn't retried.
//           → a CORS load that fails and then works without CORS sets 'plain': the photo host has
//             stopped sending CORS headers, so every later photo loads without CORS straight away
//             (one call each, unsorted) instead of failing in CORS mode first.
//
// So a CORS outage costs a second call only for the photos already loading when it was found.
type Mode = 'unknown' | 'cors' | 'plain'
let mode: Mode = 'unknown'

/** The crossOrigin a new photo load should use. */
export function photoCrossOrigin(): 'anonymous' | undefined {
  return mode === 'plain' ? undefined : 'anonymous'
}

/** A photo loaded with CORS. */
export function corsPhotoLoaded(): void {
  if (mode === 'unknown') mode = 'cors'
}

/** A photo that failed with CORS loaded without it. */
export function plainRetryLoaded(): void {
  if (mode === 'unknown') mode = 'plain'
}

/** Whether a photo that failed with CORS should be tried once more without it. */
export function retryPhotoWithoutCors(): boolean {
  return mode !== 'cors'
}

/** For tests: back to a fresh session. */
export function resetPhotoMode(): void {
  mode = 'unknown'
}
