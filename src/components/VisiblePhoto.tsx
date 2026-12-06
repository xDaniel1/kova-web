import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import { newRetryToken, photoFirstLoadURL, photoRetryURL, rememberWorkingRetry, workingRetryToken } from '../lib/google'
import { corsPhotoFailed, corsPhotoLoaded, photoCrossOrigin, plainRetryLoaded, retryPhotoWithoutCors } from '../lib/photoMode'

interface Props {
  src: string
  alt?: string
  className?: string
  /** Set when the pixels will be read (the photo sorter). */
  crossOrigin?: 'anonymous'
  onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void
  /** Load at once, without waiting to be on screen (the place panel's hero). */
  eager?: boolean
  /** Shown while the photo can't be loaded (default: an empty slot). */
  whenMissing?: ReactNode
  /** Called once when the photo has failed and used up its timed retries. */
  onGiveUp?: () => void
}

/**
 * A Google photo that is requested only once its slot is on screen. Each request is a billed
 * Place Photo call, and Chrome's loading="lazy" starts loading 1,250–2,500 px before a slot is
 * visible, which in a short side panel means everything at once. Once shown, it stays.
 *
 * All of one photo's load state lives here (CORS mode, the plain fallback, timed retries and
 * their tokens), so give each photo its own instance (a key) and nothing carries over.
 */
export function VisiblePhoto({ src, alt = '', className, crossOrigin, onLoad, eager = false, whenMissing, onGiveUp }: Props) {
  const slot = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(() => eager || typeof IntersectionObserver === 'undefined')
  /** The first load's URL is settled once the photo is shown, with the photo ticket of that moment
   *  (lib/google photoFirstLoadURL); a timed retry makes its own. */
  const loadURL = (show: boolean, token: string) => token ? photoRetryURL(src, token) : show ? photoFirstLoadURL(src) : src
  // The load mode is decided when the photo first shows, from the session's photo mode
  // (lib/photoMode): plain straight away once the photo host is known to refuse CORS.
  const [cors, setCors] = useState<'anonymous' | undefined>(() => (crossOrigin ? photoCrossOrigin() : undefined))
  const [retried, setRetried] = useState(false)
  /** Some attempt of this photo has fallen back to a load without CORS (a second proxy call). */
  const [usedFallback, setUsedFallback] = useState(false)
  const [missing, setMissing] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [retryDue, setRetryDue] = useState(false)
  const [onScreen, setOnScreen] = useState(eager)
  // Starts from the retry URL that last worked for this photo, if one did (lib/google).
  const [retry, setRetry] = useState(() => {
    const token = workingRetryToken(src)
    return { token, url: loadURL(visible, token) }
  })
  // A new URL (a refreshed result for the same place) gets a fresh try, even after a failure.
  const [shownSrc, setShownSrc] = useState(src)
  if (shownSrc !== src) {
    setShownSrc(src)
    setMissing(false)
    setRetried(false)
    setUsedFallback(false)
    setAttempt(0)
    setRetryDue(false)
    const token = workingRetryToken(src)
    setRetry({ token, url: loadURL(visible, token) })
    setCors(crossOrigin ? photoCrossOrigin() : undefined)
  }

  useEffect(() => {
    if (visible || !slot.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setCors(crossOrigin ? photoCrossOrigin() : undefined)
        setRetry((r) => (r.token ? r : { token: '', url: photoFirstLoadURL(src) }))
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: '64px' })
    observer.observe(slot.current)
    return () => observer.disconnect()
  }, [visible, crossOrigin, src])

  // A failure may be temporary (a 429 or 503 while limits reset or during rollout): try again
  // after 30–40 s, each time with a fresh redirect (newRetryToken) and the session's photo mode at
  // that moment. A retry that comes due while the photo is off screen waits until it's back on
  // screen: a photo nobody is looking at isn't fetched.
  // Billing: the proxy pays for a photo when Google answers its media call with the image's
  // address, before the browser fetches the image itself. So a load that the proxy refused
  // (429/503) costs nothing, but one that failed afterwards (the image host refused CORS, or the
  // image didn't load) was billed. A photo that has needed the no-CORS fallback (two proxy calls in
  // one attempt) gets one timed retry; otherwise two.
  const maxRetries = usedFallback ? 1 : 2
  useEffect(() => {
    if (!missing || attempt >= maxRetries) return
    const t = setTimeout(() => setRetryDue(true), 30_000 + Math.random() * 10_000) // spread out
    return () => clearTimeout(t)
  }, [missing, attempt, maxRetries])
  useEffect(() => {
    // Also for the eager hero: its first load doesn't wait, but a retry does wait until it's seen.
    if (!missing || !slot.current) return
    const observer = new IntersectionObserver((entries) => setOnScreen(entries.some((e) => e.isIntersecting)), { rootMargin: '64px' })
    observer.observe(slot.current)
    return () => observer.disconnect()
  }, [missing])
  useEffect(() => {
    if (!missing || !retryDue || !onScreen) return
    setRetryDue(false)
    setAttempt((n) => n + 1)
    const token = newRetryToken()
    setRetry({ token, url: photoRetryURL(src, token) })
    setRetried(false)
    setCors(crossOrigin ? photoCrossOrigin() : undefined)
    setMissing(false)
  }, [missing, retryDue, onScreen, crossOrigin, src])
  // Out of retries: let the owner react (the place panel may refresh expired photo names).
  const gaveUp = missing && attempt >= maxRetries
  useEffect(() => {
    if (gaveUp) onGiveUp?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gaveUp])

  const loaded = (e: SyntheticEvent<HTMLImageElement>) => {
    if (retry.token) rememberWorkingRetry(src, retry.token)
    if (cors) corsPhotoLoaded()
    else if (retried) plainRetryLoaded()
    onLoad?.(e)
  }
  const failed = () => {
    // A CORS load that fails is tried once more without CORS, unless CORS is known to work.
    if (cors) corsPhotoFailed()
    if (cors && retryPhotoWithoutCors()) {
      setRetried(true)
      setUsedFallback(true)
      setCors(undefined)
    } else {
      setMissing(true) // a quiet empty tile instead of the browser's broken-image icon
    }
  }

  // The probe covers the fallback's box, so the observer can tell whether it's on screen.
  if (missing && whenMissing) return <><span ref={slot} className="photo-missing-probe" aria-hidden="true" />{whenMissing}</>
  if (!visible || missing) return <span ref={slot} className={`${className ?? ''} photo-slot`} aria-hidden="true" />
  return <img key={`${attempt}:${cors ?? 'plain'}`} className={className} src={retry.url} alt={alt} crossOrigin={cors} onLoad={loaded} onError={failed} />
}
