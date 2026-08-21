# DCM Viewer

A fully client-side DICOM (.dcm) viewer. Files never leave your machine —
parsing and rendering happen entirely in the browser.

**Live:** https://dcm-viewer-production.up.railway.app
**Repo:** https://github.com/gurbulak/dcm-viewer

## Run it

```bash
npm install
npm run dev        # → http://localhost:8301
```

No DICOM files at hand? Generate a synthetic demo set (CT series, cine loop,
RGB image, RLE and Implicit-VR variants):

```bash
npm run samples    # writes into samples/
```

Then drop the `samples/` folder (or any DICOM files/folders) onto the window.

## Features

- **Load** individual files or whole folders (button or drag & drop, recursive)
- **Series browser** — files are grouped by Series Instance UID with thumbnails;
  slices are sorted spatially (Image Position/Orientation) with fallback to
  Instance Number
- **Window / level** — drag on the image; CT presets (soft tissue, lung, bone,
  brain), auto min/max, correct Rescale Slope/Intercept handling (values shown
  in HU for CT)
- **Navigate** — mouse wheel or arrow keys scroll the stack / frames; cine
  playback with adjustable fps (uses the file's Frame Time when present)
- **Transform** — zoom (right-drag or ⌘/Ctrl+wheel), pan (middle-drag or Pan
  tool), rotate, flip, invert, fit, reset
- **Pixel probe** — hover shows coordinates and the modality value (HU for CT)
- **Tag browser** — full DICOM header with names, VRs and a filter box
- **Snapshot** — save the current view as PNG

## Supported pixel formats

| Transfer syntax | Support |
|---|---|
| Implicit VR Little Endian | ✅ |
| Explicit VR Little Endian | ✅ |
| Explicit VR Big Endian | ✅ |
| RLE Lossless | ✅ (own decoder) |
| JPEG Baseline (8-bit) | ✅ (browser JPEG decoder) |
| JPEG Lossless / JPEG Lossless SV1 | ✅ (`jpeg-lossless-decoder-js`) |
| JPEG-LS (lossless & near-lossless) | ✅ (CharLS WASM, lazy-loaded) |
| JPEG 2000 (lossless & lossy) | ✅ (OpenJPEG WASM, lazy-loaded) |

The WASM codecs (~130–250 KB each) are fetched only when a file actually
needs them.

Grayscale 8/16-bit (signed/unsigned, Bits Stored masking, MONOCHROME1/2),
RGB, YBR_FULL and PALETTE COLOR photometric interpretations are handled.
Multi-frame files are supported.

## Keyboard shortcuts

`←/→` frames · `Space` cine · `W`/`P`/`Z` tools · `A` auto window ·
`I` invert · `R` rotate · `H`/`V` flip · `F` fit · `0` reset · `T` tags · `O` open

## Development

```bash
npm test           # decode-path tests against generated fixtures
npm run build      # production build into dist/
npm start          # serve dist/ (what Railway runs in production)
```

Port **8301** is assigned to this project in `~/Documents/Projects/PORT_REGISTRY.md`.

## Deployment

Hosted on Railway (project `dcm-viewer`, Nixpacks; see `railway.json`).
To redeploy after changes:

```bash
railway up
```

> ⚠️ For viewing and development convenience only — not a medical device and
> not for diagnostic use.
