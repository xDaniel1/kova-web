import { photoURL, type NearbyPlace } from '../lib/google'
import { Icon } from './Icon'
import { VisiblePhoto } from './VisiblePhoto'

interface Props {
  title: string
  results: NearbyPlace[] | 'loading' | 'error'
  hovered: string | null
  onHover: (id: string | null) => void
  onPick: (p: NearbyPlace) => void
  onDirections: (p: NearbyPlace) => void
}

/** Google-style results list: name, category, address, thumbnail. Ratings and hours are
 *  Enterprise fields, so they show on the place panel, not here. */
export function ResultsPanel({ title, results, hovered, onHover, onPick, onDirections }: Props) {
  return (
    <div className="panel-body">
      <h2 className="results-title">Results</h2>
      <p className="muted small results-sub">{title}</p>
      {results === 'loading' && <div className="loading-rows">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton" />)}</div>}
      {results === 'error' && <p className="muted pad">Couldn't search right now. Try again in a moment.</p>}
      {Array.isArray(results) && results.length === 0 && <p className="muted pad">No results in this area. Try zooming out.</p>}
      {Array.isArray(results) && (
        <ul className="results">
          {results.map((r) => {
            return (
              <li key={r.id} className={hovered === r.id ? 'hover' : ''} onMouseEnter={() => onHover(r.id)} onMouseLeave={() => onHover(null)}>
                <button className="result" onClick={() => onPick(r)}>
                  <div className="result-text">
                    <strong>{r.displayName?.text}</strong>
                    <span className="muted">{[r.primaryTypeDisplayName?.text, r.shortFormattedAddress].filter(Boolean).join(' · ')}</span>
                  </div>
                  {r.photos?.[0] && <VisiblePhoto className="result-thumb" src={photoURL(r.photos[0], 160)} crossOrigin="anonymous" />}
                </button>
                <button className="result-dir" onClick={() => onDirections(r)} aria-label={`Directions to ${r.displayName?.text}`} title="Directions">
                  <Icon name="directions" />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <p className="muted tiny pad">Results and photos from Google.</p>
    </div>
  )
}
