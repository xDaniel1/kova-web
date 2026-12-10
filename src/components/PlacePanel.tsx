import { shareViewURL } from '../lib/url'
import { roleLabel, savedColorHex, type FavoritePatch } from '../lib/favorites'
import { defaultSymbol, parsedHex, tint, tintVars } from '../lib/categoryTint'
import { useEffect, useRef, useState, type CSSProperties, type SyntheticEvent } from 'react'
import { lookupPlace, photoURL, type PlaceDetails } from '../lib/google'
import { CATEGORY_LABELS, CATEGORY_ORDER, knownCategories, sortLoadedPhoto, type PhotoCategory } from '../lib/photoSorter'
import type { FavoritePlace, Place } from '../lib/types'
import { websiteLink } from '../lib/format'
import { Icon } from './Icon'
import { PRICE, Stars, openLine } from './Stars'
import { VisiblePhoto } from './VisiblePhoto'

/** How old a place's details must be before a failing photo makes the panel fetch fresh photo names. */
export const PHOTO_NAMES_STALE_MS = 30 * 60_000

interface Props {
  place: Place
  favorite: FavoritePlace | undefined
  onDirections: () => void
  onToggleFavorite: () => void
  onEditFavorite: (patch: FavoritePatch) => void
  onNearby: (place: Place) => void
  onToast: (msg: string) => void
}

const COLORS = ['#0e809c', '#2b3fa0', '#ea4335', '#fbbc04', '#34a853', '#a142f4', '#ff6d01', '#5f6368']
const EMOJI = ['★', '🏠', '💼', '☕', '🍽️', '🛒', '🏋️', '🎓', '✈️', '🏥', '🌳', '❤️']
type Tab = 'overview' | 'reviews' | 'about'

/** The full-height place panel: hero photo, name, rating, tabs, round actions, info rows. */
export function PlacePanel(p: Props) {
  const { place, favorite } = p
  const [details, setDetails] = useState<PlaceDetails | null | 'loading'>('loading')
  const [tab, setTab] = useState<Tab>('overview')
  const [showHours, setShowHours] = useState(false)
  const [editing, setEditing] = useState(false)
  const [photoIndex, setPhotoIndex] = useState(0)
  const [photoCats, setPhotoCats] = useState<Map<string, PhotoCategory | null>>(new Map())
  const [photoTab, setPhotoTab] = useState<PhotoCategory | null>(null)

  useEffect(() => {
    let cancelled = false
    setDetails('loading')
    setTab('overview')
    setPhotoIndex(0)
    setEditing(false)
    setShowHours(false)
    setPhotoCats(new Map())
    setPhotoTab(null)
    if (place.title === 'Dropped pin') {
      setDetails(null)
      return
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    detailsAt.current = Date.now()
    namesRefreshed.current = false
    const refreshes = new AbortController() // a photo-name refresh belongs to this opening only
    opening.current = { gen: opening.current.gen + 1, refreshes }
    lookupPlace(place, controller.signal).then((d) => {
      if (cancelled) return
      detailsAt.current = Date.now() // the names' age counts from when they arrived
      setDetails(d)
    }).catch(() => !cancelled && setDetails(null)).finally(() => clearTimeout(timeout))
    return () => {
      cancelled = true
      clearTimeout(timeout)
      controller.abort()
      refreshes.abort()
    }
  }, [place])

  // Google's photo names expire. When a photo has failed and used up its retries on a panel
  // that has been open a while, fetch the place once more for fresh names (one Details call),
  // at most once per opening of the place. The browser can't see why an image failed, so the
  // age of the details stands in for "the names may have expired".
  const detailsAt = useRef(0)
  const namesRefreshed = useRef(false)
  // Each opening of a place (even of the same Place object again) gets its own generation; its
  // refresh is aborted when the place changes and ignored if another opening has started.
  const opening = useRef({ gen: 0, refreshes: new AbortController() })
  const refreshExpiredNames = () => {
    if (namesRefreshed.current || Date.now() - detailsAt.current < PHOTO_NAMES_STALE_MS) return
    namesRefreshed.current = true
    const { gen, refreshes } = opening.current
    const timeout = setTimeout(() => refreshes.abort(), 10_000) // as the first lookup; the opening's last refresh anyway
    lookupPlace(place, refreshes.signal).then((fresh) => {
      if (!fresh || opening.current.gen !== gen) return // the user has moved on
      detailsAt.current = Date.now()
      // New names: categories (kept by name) start over, so leave any category tab, and stay on
      // the same photo when it still exists.
      setPhotoTab(null)
      setPhotoIndex((i) => (i < (fresh.photos?.length ?? 0) ? i : 0))
      setDetails(fresh)
    }).catch(() => {}).finally(() => clearTimeout(timeout))
  }

  const d = details === 'loading' ? null : details
  const website = websiteLink(d?.websiteUri)
  const photos = d?.photos ?? []
  const name = favorite?.customTitle || d?.displayName?.text || place.title
  const address = d?.formattedAddress || place.subtitle
  const hours = d?.currentOpeningHours

  // Sort the photos into Menu / Food & drink / Atmosphere on this device, as iPhone does, but
  // only the ones this page has loaded anyway (hero, grid tiles on screen): no extra downloads.
  useEffect(() => {
    if (photos.length) setPhotoCats(knownCategories(photos))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d])
  const sortWhenLoaded = (name: string) => (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    void sortLoadedPhoto(name, img).then((c) => {
      if (c !== undefined) setPhotoCats((m) => (m.get(name) === c ? m : new Map(m).set(name, c)))
    })
  }
  const inTab = (c: PhotoCategory) => photos.filter((ph) => photoCats.get(ph.name) === c)
  const menus = inTab('menu')
  const photoTabs = CATEGORY_ORDER.filter((c) => inTab(c).length > 0)
  const shownPhotos = photoTab ? inTab(photoTab) : photos
  const showPhoto = (ph: (typeof photos)[number]) => {
    setPhotoIndex(photos.indexOf(ph))
    document.querySelector('.side-panel')?.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const o = openLine(hours?.openNow, hours?.weekdayDescriptions)
  const today = (new Date().getDay() + 6) % 7

  const share = async () => {
    const url = shareViewURL({ place: p.place })
    try {
      if (navigator.share) await navigator.share({ title: name, url })
      else {
        await navigator.clipboard.writeText(url)
        p.onToast('Link copied')
      }
    } catch {
      /* cancelled */
    }
  }
  const sendToPhone = async () => {
    // Opens in the iPhone app when installed (universal link), otherwise in Safari.
    const url = shareViewURL({ place: p.place })
    try {
      await navigator.clipboard.writeText(url)
      p.onToast('Link copied. Open it on your phone, or AirDrop it.')
    } catch {
      window.prompt('Copy this link', url)
    }
  }
  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text)
      p.onToast(`${what} copied`)
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="panel-body place">
      {details === 'loading' ? (
        <div className="hero skeleton" />
      ) : photos.length > 0 ? (
        <div className="hero">
          {/* One VisiblePhoto per hero photo (keyed by it), so its load mode, CORS fallback, timed
              retries and retry tokens belong to that photo alone and never carry over to the next. */}
          <VisiblePhoto key={photos[photoIndex].name} eager src={photoURL(photos[photoIndex], 800)} alt={name}
            crossOrigin="anonymous" onLoad={sortWhenLoaded(photos[photoIndex].name)} onGiveUp={refreshExpiredNames}
            whenMissing={<div className="photo-unavailable"><Icon name="location_on" />Photo unavailable</div>} />
          {photos.length > 1 && (
            <div className="hero-nav">
              <button aria-label="Previous photo" onClick={() => setPhotoIndex((i) => (i - 1 + photos.length) % photos.length)}><Icon name="chevron_left" /></button>
              <span>{photoIndex + 1} / {photos.length}</span>
              <button aria-label="Next photo" onClick={() => setPhotoIndex((i) => (i + 1) % photos.length)}><Icon name="chevron_right" /></button>
            </div>
          )}
        </div>
      ) : null}

      <div className="place-head">
        {roleLabel(favorite?.role) && <span className="favorite-role">{roleLabel(favorite?.role)}</span>}
        <h1>{favorite?.emoji && <span className="title-emoji">{favorite.emoji}</span>}{name}</h1>
        {d?.rating !== undefined && (
          <div className="rating-line">
            <span>{d.rating.toFixed(1)}</span> <Stars rating={d.rating} /> {d.userRatingCount !== undefined && <button className="link-plain" onClick={() => setTab('reviews')}>({d.userRatingCount.toLocaleString()})</button>}
            {d.priceLevel && PRICE[d.priceLevel] && <span className="muted"> · {PRICE[d.priceLevel]}</span>}
          </div>
        )}
        <div className="muted">{d?.primaryTypeDisplayName?.text ?? (place.kind ? place.kind.replace(/_/g, ' ') : '')}</div>
        {d?.businessStatus === 'CLOSED_PERMANENTLY' && <div className="closed">Permanently closed</div>}
      </div>

      {d && (
        <div className="tabs" role="tablist">
          {(['overview', 'reviews', 'about'] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
      )}

      {tab === 'overview' && (
        <>
          <div className="round-actions">
            <button className="primary" onClick={p.onDirections}><span><Icon name="directions" fill /></span>Directions</button>
            <button onClick={p.onToggleFavorite} className={favorite ? 'on' : ''}><span><Icon name="bookmark" fill={!!favorite} /></span>{favorite ? 'Saved' : 'Save'}</button>
            <button onClick={() => p.onNearby(place)}><span><Icon name="radar" /></span>Nearby</button>
            <button onClick={sendToPhone}><span><Icon name="send_to_mobile" /></span>Send to phone</button>
            <button onClick={share}><span><Icon name="share" /></span>Share</button>
          </div>

          {favorite && (
            <div className="fav-edit-row">
              <button className="link-plain" onClick={() => setEditing((e) => !e)}><Icon name="edit" size={16} /> {editing ? 'Done editing' : 'Edit saved place'}</button>
              {editing && (
                <div className="fav-editor">
                  {/* Opens on the look the favorite is drawn with everywhere (categoryTint.tint,
                      defaultSymbol), as iOS's edit sheet does. */}
                  <span className="fav-preview tinted" style={tintVars(tint(favorite)) as CSSProperties} aria-hidden>
                    {favorite.emoji ? favorite.emoji : <Icon name={defaultSymbol(favorite)} fill />}
                  </span>
                  <fieldset className="favorite-role-picker">
                    <legend>Use this place as</legend>
                    <div className="favorite-role-options">
                      {([null, 'home', 'work'] as const).map((role) => (
                        <label key={role ?? 'none'}>
                          <input type="radio" name="favorite-role" checked={role === null ? !roleLabel(favorite.role) : favorite.role === role} onChange={() => p.onEditFavorite({ role })} />
                          {roleLabel(role) ?? 'Other'}
                        </label>
                      ))}
                    </div>
                    <p className="muted small">One Home and one Work. Choosing either moves it from your previous saved place.</p>
                  </fieldset>
                  <label>Name<input value={favorite.customTitle ?? ''} placeholder={place.title} onChange={(e) => p.onEditFavorite({ customTitle: e.target.value || null })} /></label>
                  <div className="swatches" role="radiogroup" aria-label="Colour">
                    {COLORS.map((c) => (
                      // Picked: saved exactly (savedColorHex), even a title's default. Untouched, the
                      // stored colour stays as it is (no other edit sends one).
                      <button key={c} role="radio" aria-checked={parsedHex(favorite.colorHex) === parsedHex(c)} className={parsedHex(favorite.colorHex) === parsedHex(c) ? 'on' : ''} style={{ background: c }} onClick={() => p.onEditFavorite({ colorHex: savedColorHex(c, favorite) })} aria-label={c} />
                    ))}
                  </div>
                  <div className="swatches" role="radiogroup" aria-label="Icon">
                    {EMOJI.map((e) => (
                      <button key={e} role="radio" aria-checked={favorite.emoji === e} className={'glyph ' + (favorite.emoji === e ? 'on' : '')} onClick={() => p.onEditFavorite({ emoji: e })}>{e}</button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {d?.editorialSummary && <p className="summary">{d.editorialSummary.text}</p>}

          <ul className="info-rows">
            {address && (
              <li><button onClick={() => copy(address, 'Address')} title="Copy address"><Icon name="location_on" /><span>{address}</span></button></li>
            )}
            {hours && (
              <li className="hours-row">
                <button onClick={() => setShowHours((v) => !v)} aria-expanded={showHours}>
                  <Icon name="schedule" />
                  <span><span className={o.open === undefined ? 'muted' : o.open ? 'open' : 'closed'}>{o.open === undefined ? (hours.weekdayDescriptions?.length ? 'Hours available; current status unknown' : 'Hours not provided') : o.open ? 'Open' : 'Closed'}</span>{o.text && <span> · {o.text}</span>}</span>
                  <Icon name={showHours ? 'expand_less' : 'expand_more'} className="trail" />
                </button>
                {showHours && hours.weekdayDescriptions && (
                  <table className="hours-table">
                    <tbody>
                      {hours.weekdayDescriptions.map((w, i) => {
                        const [day, ...rest] = w.split(': ')
                        return <tr key={w} className={i === today ? 'today' : ''}><td>{day}</td><td>{rest.join(': ')}</td></tr>
                      })}
                    </tbody>
                  </table>
                )}
              </li>
            )}
            {website && (
              <li><a href={website.href} target="_blank" rel="noopener noreferrer"><Icon name="public" /><span>{website.label}</span></a></li>
            )}
            {d?.internationalPhoneNumber && (
              <li><a href={`tel:${d.internationalPhoneNumber.replace(/\s/g, '')}`}><Icon name="call" /><span>{d.internationalPhoneNumber}</span></a></li>
            )}
            <li><button onClick={() => copy(`${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)}`, 'Coordinates')}><Icon name="my_location" /><span>{place.latitude.toFixed(5)}, {place.longitude.toFixed(5)}</span></button></li>
          </ul>

          {menus.length > 0 && (
            <>
              <h3 className="section-title">Menu</h3>
              <div className="menu-shelf">
                {menus.map((ph, i) => (
                  <button key={ph.name} aria-label={`Menu photo ${i + 1}`} onClick={() => showPhoto(ph)}>
                    <VisiblePhoto key={ph.name} src={photoURL(ph, 200)} crossOrigin="anonymous" onGiveUp={refreshExpiredNames} />
                  </button>
                ))}
              </div>
            </>
          )}

          {photos.length > 1 && (
            <>
              <h3 className="section-title">Photos</h3>
              {photoTabs.length > 0 && (
                <div className="photo-tabs" role="tablist" aria-label="Photo categories">
                  <button role="tab" aria-selected={photoTab === null} className={photoTab === null ? 'on' : ''} onClick={() => setPhotoTab(null)}>All</button>
                  {photoTabs.map((c) => (
                    <button key={c} role="tab" aria-selected={photoTab === c} className={photoTab === c ? 'on' : ''} onClick={() => setPhotoTab(c)}>{CATEGORY_LABELS[c]}</button>
                  ))}
                </div>
              )}
              <div className="photo-grid">
                {shownPhotos.slice(0, 9).map((ph) => (
                  <button key={ph.name} onClick={() => showPhoto(ph)}>
                    <VisiblePhoto key={ph.name} src={photoURL(ph, 200)} crossOrigin="anonymous" onLoad={sortWhenLoaded(ph.name)} onGiveUp={refreshExpiredNames} />
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'reviews' && d && (
        <div className="reviews-tab">
          {d.rating !== undefined && (
            <div className="review-summary">
              <div className="big-rating">{d.rating.toFixed(1)}</div>
              <div><Stars rating={d.rating} size={16} /><div className="muted small">{d.userRatingCount !== undefined ? `${d.userRatingCount.toLocaleString()} reviews` : 'Review count unavailable'}</div></div>
            </div>
          )}
          <ul className="reviews">
            {(d.reviews ?? []).map((r, i) => (
              <li key={i}>
                <div className="review-head">
                  {r.authorAttribution?.photoUri ? <img src={r.authorAttribution.photoUri} alt="" referrerPolicy="no-referrer" /> : <span className="avatar">{(r.authorAttribution?.displayName ?? '?')[0]}</span>}
                  <div><strong>{r.authorAttribution?.displayName ?? 'Anonymous'}</strong></div>
                </div>
                <div><Stars rating={r.rating} size={12} /> <span className="muted small">{r.relativePublishTimeDescription}</span></div>
                {r.text?.text && <p>{r.text.text}</p>}
              </li>
            ))}
            {(d.reviews ?? []).length === 0 && <li className="muted">No reviews available for this place.</li>}
          </ul>
          {d.googleMapsUri && <a className="link-plain pad" href={d.googleMapsUri} target="_blank" rel="noreferrer">More reviews on Google</a>}
        </div>
      )}

      {tab === 'about' && d && (
        <div className="about-tab">
          {d.editorialSummary && <p className="summary">{d.editorialSummary.text}</p>}
          <ul className="info-rows">
            {d.primaryTypeDisplayName && <li><span className="row"><Icon name="category" /><span>{d.primaryTypeDisplayName.text}</span></span></li>}
            {address && <li><span className="row"><Icon name="location_on" /><span>{address}</span></span></li>}
            {hours?.weekdayDescriptions && (
              <li>
                <table className="hours-table open-always">
                  <tbody>{hours.weekdayDescriptions.map((w, i) => { const [day, ...rest] = w.split(': '); return <tr key={w} className={i === today ? 'today' : ''}><td>{day}</td><td>{rest.join(': ')}</td></tr> })}</tbody>
                </table>
              </li>
            )}
          </ul>
        </div>
      )}

      {details === null && place.title !== 'Dropped pin' && <p className="muted small pad">Limited place details here. Directions, saving and coordinate sharing are still available.</p>}
      {details !== 'loading' && <a className="link-plain pad" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.latitude},${place.longitude}`)}`} target="_blank" rel="noreferrer">Open this location in Google Maps</a>}
      {d && <p className="muted tiny pad">Place details and photos from Google.</p>}
    </div>
  )
}
