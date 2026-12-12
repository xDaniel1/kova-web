# Kova Astra

Open index.html directly from disk. Choose a study or append #a, #b or #c to the file URL. The arrow beside Kova returns to the comparison. No server or account required.

- Current (#a) pairs a cycling route comparison with a bright street map. Select a route and toggle steps.
- Signal (#b) puts a night map above a horizontal departure board that becomes a thumb-friendly list on phones. Select a station or step through the trip.
- Folio (#c) gives an illustrated walk a facing-page itinerary and a compact mobile index. Select numbered stops to focus the map.

Drag to pan. Use + and − to zoom and the target to reset. Save toggles only in the current view. Maps, routes, clock times and transit geometry are illustrative fixtures for comparing layouts. Do not use for navigation. Reload after changing between desktop and phone widths to recalculate the initial map framing.

To refresh the gallery thumbnails, test interactions offline and export PNGs from the repository root with dependencies and Google Chrome installed, run `node astra/capture.mjs /path/to/output`. The gallery runs without the capture script.
