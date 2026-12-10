import type { CSSProperties } from 'react'
import { defaultSymbol, tint, tintVars } from '../lib/categoryTint'
import { roleLabel, sortedFavorites } from '../lib/favorites'
import { displayTitle, type FavoritePlace, type RecentSearch } from '../lib/types'
import { Icon } from './Icon'
import { VERSION_LABEL } from '../lib/version'

export function SavedPanel({ favorites, signedIn, importCount = 0, onImport, onDiscardImport, legacyCount = 0, onDiscardLegacy, onPick, onRemove }: {
  favorites: FavoritePlace[]
  signedIn: boolean
  /** Places and recents saved on this device while signed out, offered for import. */
  importCount?: number
  onImport?: () => void
  onDiscardImport?: () => void
  /** Places from an earlier version of Kova on this device whose owner can't be told. */
  legacyCount?: number
  onDiscardLegacy?: () => void
  onPick: (f: FavoritePlace) => void
  onRemove: (f: FavoritePlace) => void
}) {
  return (
    <div className="panel-body">
      <h2 className="results-title">Saved</h2>
      <p className="muted small results-sub">{signedIn ? 'Synced with the Kova Maps iPhone app' : 'Kept on this device. Sign in to sync with your iPhone.'}</p>
      {signedIn && importCount > 0 && (
        <div className="pad import-offer" role="region" aria-label="Places saved on this device">
          <p className="small">{importCount === 1 ? 'One place was' : `${importCount} places were`} saved on this device while signed out. Add {importCount === 1 ? 'it' : 'them'} to your account?</p>
          <div className="row-between">
            <button className="link-plain" onClick={onImport}>Add to my account</button>
            <button className="link-plain muted" onClick={onDiscardImport}>Remove from this device</button>
          </div>
        </div>
      )}
      {legacyCount > 0 && (
        <div className="pad import-offer" role="region" aria-label="Places from an earlier version">
          <p className="small">This browser has {legacyCount === 1 ? 'one place' : `${legacyCount} places`} from an earlier version of Kova Maps that may belong to someone else who used it. They are hidden and aren’t added to any account. Places of yours that were synced are still in your account.</p>
          <button className="link-plain" onClick={onDiscardLegacy}>Remove them from this browser</button>
        </div>
      )}
      {favorites.length === 0 && <p className="muted pad">Places you save appear here. Open a place and tap Save.</p>}
      <ul className="results">
        {sortedFavorites(favorites).map((f) => (
          <li key={f.id}>
            <button className="result" onClick={() => onPick(f)}>
              <span className="sug-icon fav tinted" style={tintVars(tint(f)) as CSSProperties}>{f.emoji ? f.emoji : <Icon name={defaultSymbol(f)} fill />}</span>
              <div className="result-text"><strong>{displayTitle(f)}</strong>{roleLabel(f.role) && <span className="favorite-role">{roleLabel(f.role)}</span>}<span className="muted">{f.subtitle}</span></div>
            </button>
            <button className="result-dir" onClick={() => onRemove(f)} aria-label={`Remove ${f.title}`} title="Remove"><Icon name="delete" /></button>
          </li>
        ))}
      </ul>
      <p className="muted tiny pad version-line">Kova Maps for web {VERSION_LABEL}</p>
    </div>
  )
}

export function RecentsPanel({ recents, onPick, onClear }: { recents: RecentSearch[]; onPick: (r: RecentSearch) => void; onClear: () => void }) {
  return (
    <div className="panel-body">
      <div className="row-between pad-x">
        <h2 className="results-title">Recents</h2>
        {recents.length > 0 && <button className="link-plain" onClick={onClear}>Clear all</button>}
      </div>
      {recents.length === 0 && <p className="muted pad">Places you look at appear here.</p>}
      <ul className="results">
        {recents.map((r) => (
          <li key={r.id}>
            <button className="result" onClick={() => onPick(r)}>
              <span className="sug-icon"><Icon name="history" /></span>
              <div className="result-text"><strong>{r.title}</strong><span className="muted">{r.subtitle}</span><span className="muted small">{new Date(r.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span></div>
            </button>
          </li>
        ))}
      </ul>
      <p className="muted tiny pad version-line">Kova Maps for web {VERSION_LABEL}</p>
    </div>
  )
}
