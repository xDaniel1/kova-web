// Google photos load with CORS so the photo sorter can read their pixels. If a load fails in
// that mode the photo is retried once without it, in case the photo host stopped sending CORS
// headers. Each retry is another billed Place Photo call, so once any photo has loaded with CORS
// this session, a failure is a real failure (a 404, a 429 from the proxy) and isn't retried.
let corsWorks = false

export function corsPhotoLoaded(): void {
  corsWorks = true
}

/** Whether a photo that failed with CORS should be tried once more without it. */
export function retryPhotoWithoutCors(): boolean {
  return !corsWorks
}
