export interface CameraPosition { longitude: number; latitude: number; zoom: number }
export const FIRST_VISIT: CameraPosition = { longitude: -73.9857, latitude: 40.7484, zoom: 12 }
/** The signed-out map position. Older builds kept everyone's position (signed in or not) under
 *  `kova.camera.v1`, so that key may hold a previous account's last location: it is never read,
 *  and is deleted the first time the camera is used. */
export const CAMERA_KEY = 'kova.camera.v2.guest'
export const LEGACY_CAMERA_KEY = 'kova.camera.v1'
const cameraKey = (owner: string | null) => owner ? `kova.camera.v2.user.${owner}` : CAMERA_KEY
function dropLegacy(): void {
  try { localStorage.removeItem(LEGACY_CAMERA_KEY) } catch { /* Storage is optional. */ }
}

export function parseCamera(value: string | null): CameraPosition | null {
  if (!value) return null
  try {
    const c = JSON.parse(value)
    if (!c || !Number.isFinite(c.longitude) || !Number.isFinite(c.latitude) || !Number.isFinite(c.zoom)) return null
    if (Math.abs(c.longitude) > 180 || Math.abs(c.latitude) > 85 || c.zoom < 0 || c.zoom > 22) return null
    return { longitude: c.longitude, latitude: c.latitude, zoom: c.zoom }
  } catch { return null }
}
export function initialCamera(owner: string | null = null): CameraPosition {
  dropLegacy()
  try { return parseCamera(localStorage.getItem(cameraKey(owner))) ?? FIRST_VISIT } catch { return FIRST_VISIT }
}
export function rememberCamera(camera: CameraPosition, owner: string | null = null): void {
  // World copies may report longitude beyond ±180; normalize before saving.
  const longitude = ((camera.longitude + 180) % 360 + 360) % 360 - 180
  try { localStorage.setItem(cameraKey(owner), JSON.stringify({ ...camera, longitude })) } catch { /* Storage is optional. */ }
}

export function forgetCamera(owner: string): void {
  try { localStorage.removeItem(cameraKey(owner)) } catch { /* Storage is optional. */ }
}
