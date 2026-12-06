import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installErrorReporting } from './lib/errors'
import './styles.css'

installErrorReporting()

// The page refuses to run inside another site's frame (clickjacking). boot.js does this first;
// this covers a page whose boot.js didn't load, since a <meta> CSP can't send frame-ancestors.
const framed = (() => {
  try {
    return window.top !== window.self
  } catch {
    return true
  }
})()
if (!framed) {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

// Cache static files between visits (production only; dev uses Vite's server).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}
