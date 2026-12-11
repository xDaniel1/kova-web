import { Icon } from './Icon'

export function MapHint({ icon, title, children }: { icon: string; title: string; children: string }) {
  return (
    <div className="map-hint">
      <div aria-hidden="true"><Icon name={icon} size={26} fill /></div>
      <h3>{title}</h3>
      <p className="muted">{children}</p>
    </div>
  )
}
