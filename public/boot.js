// Runs before the app (a plain file, not inline, so the Content-Security-Policy can forbid inline
// scripts). Three jobs:
//  0. Refuse to be framed by another site (clickjacking).
//  1. Font stylesheets are fetched as media="print" so they don't block the first paint; switch
//     them on once loaded (this used to be an inline onload="this.media='all'").
//  2. Hide icon glyphs until the icon font is ready, so ligature names never flash as text.
(function () {
  // GitHub Pages can't send frame-ancestors (a <meta> CSP can't carry it), so refuse to run
  // inside another site's frame: hide the page and try to take over the top window.
  if (window.top !== window.self) {
    document.documentElement.style.display = 'none'
    try { window.top.location = window.self.location.href } catch (e) { /* sandboxed: stay hidden */ }
    return
  }
  var links = document.querySelectorAll('link[data-async-css]')
  for (var i = 0; i < links.length; i++) {
    var link = links[i]
    var on = (function (l) { return function () { l.media = 'all' } })(link)
    if (link.sheet) on()
    else link.addEventListener('load', on)
  }

  var done = function () { document.documentElement.classList.add('icons-ready') }
  if (!document.fonts || !document.fonts.load) return done()
  var tries = 0
  var check = function () {
    document.fonts.load('24px "Material Symbols Outlined"').then(function (f) {
      if (f.length || ++tries > 40) done(); else setTimeout(check, 150)
    }, done)
  }
  check()
})()
