import { useEffect, useRef } from 'react'

export interface ConfirmAction {
  label: string
  onClick: () => void
  /** `primary`: the suggested choice (focused first). `destructive`: removes something. */
  kind?: 'primary' | 'secondary' | 'destructive'
}

/**
 * The dialog's keydown, listened for on `window` in the capture phase so it runs before any other
 * key listener: Escape picks `onCancel` and goes no further (the place card's own Escape, App's
 * `goBack`, must not close the card behind the dialog), and Tab cycles through `card`'s buttons.
 */
export function dialogKeydown(e: KeyboardEvent, card: HTMLElement | null, onCancel: () => void): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopImmediatePropagation()
    onCancel()
    return
  }
  if (e.key !== 'Tab' || !card) return
  const focusable = [...card.querySelectorAll<HTMLElement>('button')]
  if (!focusable.length) return
  const first = focusable[0], last = focusable[focusable.length - 1]
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
}

/**
 * A question with a few answers, in the app's message card (RemoteGates `MessageCard`): a modal
 * dialog, focus moves to the first primary or destructive answer, Tab stays inside, and Escape or a
 * tap outside picks `onCancel`. Used where iOS shows a confirmation dialog.
 */
export function ConfirmDialog({ title, message, actions, onCancel }: { title: string; message: string; actions: ConfirmAction[]; onCancel: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    const key = (e: KeyboardEvent) => dialogKeydown(e, cardRef.current, onCancel)
    window.addEventListener('keydown', key, true)
    return () => { window.removeEventListener('keydown', key, true); opener?.focus?.() }
  }, [onCancel])
  const focused = actions.findIndex((a) => a.kind === 'primary' || a.kind === 'destructive')
  return (
    <div className="message-scrim" onClick={onCancel}>
      <div ref={cardRef} className="message-card confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message" onClick={(e) => e.stopPropagation()}>
        <h2 id="confirm-title">{title}</h2>
        <p id="confirm-message">{message}</p>
        <div className="message-actions">
          {actions.map((a, i) => (
            <button key={a.label} autoFocus={i === Math.max(0, focused)}
              className={a.kind === 'destructive' ? 'gate-danger' : a.kind === 'primary' ? 'gate-primary' : 'gate-secondary'}
              onClick={a.onClick}>{a.label}</button>
          ))}
        </div>
      </div>
    </div>
  )
}
