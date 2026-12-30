# Third-Party Embedded Viewer Assets

This directory contains unmodified prebuilt offline viewer assets redistributed under their respective open-source licenses:

1. **`easyeda-viewer.html`** — [easyeda/easyeda-viewer](https://github.com/easyeda/easyeda-viewer) `v0.7.17`
   - License: **Apache License 2.0**
   - Usage: Same-origin offline schematic / PCB preview (`#emde-eda=...`), designator focusing (`selectByDesignators`), and PNG fallback export (`exportImage`).

2. **`pdf.worker.min.mjs`** — [mozilla/pdf.js (`pdfjs-dist`)](https://github.com/mozilla/pdf.js)
   - License: **Apache License 2.0**
   - Usage: Offline Web Worker for rendering local datasheet PDF page crops (`#page=N&rect=x1,y1,x2,y2`) and sidebar full-page preview.
