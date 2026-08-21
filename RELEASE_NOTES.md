# Release Notes — DCM Viewer

## 2026-08-21 — "First Light" (v0.1.0)

**Branch/commits:** `main` · initial release commit
**Status:** shipped to prod (public Railway deployment)

### Technical summary

- Initial release of a fully client-side DICOM viewer: Vite + vanilla JS, no
  backend — all parsing and rendering happens in the browser, files never
  leave the user's machine.
- Core modules: `src/dicom/parse.js` (instance model over `dicom-parser`),
  `src/dicom/frames.js` (frame decode dispatch), `src/dicom/rle.js` (own RLE
  Lossless codec, PS3.5 Annex G), `src/dicom/window.js` (VOI LUT / rescale),
  `src/main.js` (viewport, tools, series/stack management),
  `src/ui/metadata.js` (tag browser).
- Transfer syntaxes: Implicit/Explicit VR LE, Explicit VR BE, RLE Lossless,
  JPEG Baseline (browser decoder), JPEG Lossless & Lossless SV1
  (`jpeg-lossless-decoder-js`). JPEG-LS/JPEG 2000 intentionally unsupported
  (clear in-app message).
- Pixel pipeline: Bits Stored masking + sign extension, Rescale
  Slope/Intercept, MONOCHROME1/2, RGB, YBR_FULL, palette color, multi-frame.
- Test suite (`npm test`): 10 node tests assert exact pixel values across all
  decode paths against a hand-rolled DICOM writer (`samples/generate.mjs`,
  also generates the demo dataset via `npm run samples`).
- Deployment: static build (`vite build`) served by `serve` on Railway
  (Nixpacks, `railway.json`); local dev on port 8301 (see PORT_REGISTRY).
- No schema/migrations, no server-side state.

### Product summary

- A free, in-browser DICOM viewer anyone can open from a link — no install,
  no account. Drop DICOM files or whole study folders in and view them
  immediately; medical images never get uploaded anywhere.
- Radiology-style viewing tools: window/level with CT presets, zoom/pan/
  rotate/flip/invert, slice scrolling, cine playback for multi-frame loops,
  pixel value probe (HU for CT), full DICOM tag browser, PNG snapshot export.
- Handles the common compressed formats found in real exports, including the
  JPEG Lossless files produced by many PACS systems.

### Member / customer announcement

DCM Viewer is live. Open the link, drag a DICOM file or an exported study
folder into the window, and you can view it right away — no installation and
no sign-up. Your images are processed entirely inside your own browser and
are never uploaded to a server. You can adjust brightness and contrast with
presets for CT scans, scroll through slices, play image loops, inspect the
technical details of every file, and save any view as a regular image. Note
that DCM Viewer is a convenience tool for viewing images and is not intended
for medical diagnosis.
