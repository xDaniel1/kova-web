import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { corsPhotoLoaded, retryPhotoWithoutCors } from '../lib/photoMode'

interface Props {
  src: string
  alt?: string
  className?: string
  /** Set when the pixels will be read (the photo sorter). */
  crossOrigin?: 'anonymous'
  onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void
}

/**
 * A Google photo that is requested only once its slot is on screen. Each request is a billed
 * Place Photo call, and Chrome's loading="lazy" starts loading 1,250–2,500 px before a slot is
 * visible, which in a short side panel means everything at once. Once shown, it stays.
 */
export function VisiblePhoto({ src, alt = '', className, crossOrigin, onLoad }: Props) {
  const slot = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  // If the photo host ever answers without CORS headers, show the photo anyway (unsorted).
  const [cors, setCors] = useState(crossOrigin)
  const loaded = (e: SyntheticEvent<HTMLImageElement>) => {
    if (cors) corsPhotoLoaded()
    onLoad?.(e)
  }

  useEffect(() => {
    if (visible || !slot.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: '64px' })
    observer.observe(slot.current)
    return () => observer.disconnect()
  }, [visible])

  if (!visible) return <span ref={slot} className={`${className ?? ''} photo-slot`} aria-hidden="true" />
  return <img key={cors ?? 'plain'} className={className} src={src} alt={alt} crossOrigin={cors} onLoad={loaded} onError={cors ? () => { if (retryPhotoWithoutCors()) setCors(undefined) } : undefined} />
}
