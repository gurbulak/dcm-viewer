// VOI (window/level) rendering of decoded frames into RGBA buffers. Window
// center/width are in modality units (after Rescale Slope/Intercept), matching
// how they are stored in DICOM — e.g. Hounsfield units for CT.

export function renderGrayToRGBA(values, out, { ww, wc, slope, intercept, invert }) {
  const n = values.length;
  const width = Math.max(ww, 1.000001);
  // y = ((m - (wc - 0.5)) / (ww - 1) + 0.5) * 255, with m = v*slope + intercept
  const a = (255 * slope) / (width - 1);
  const b = 255 * ((intercept - wc + 0.5) / (width - 1) + 0.5);
  for (let i = 0; i < n; i++) {
    let y = values[i] * a + b;
    if (y < 0) y = 0;
    else if (y > 255) y = 255;
    if (invert) y = 255 - y;
    const o = i * 4;
    out[o] = y;
    out[o + 1] = y;
    out[o + 2] = y;
    out[o + 3] = 255;
  }
}

export function renderRGBToRGBA(rgb, out, { invert }) {
  const n = rgb.length / 3;
  for (let i = 0; i < n; i++) {
    const s = i * 3;
    const o = i * 4;
    if (invert) {
      out[o] = 255 - rgb[s];
      out[o + 1] = 255 - rgb[s + 1];
      out[o + 2] = 255 - rgb[s + 2];
    } else {
      out[o] = rgb[s];
      out[o + 1] = rgb[s + 1];
      out[o + 2] = rgb[s + 2];
    }
    out[o + 3] = 255;
  }
}

export function autoWindow(decoded, slope, intercept) {
  const lo = decoded.min * slope + intercept;
  const hi = decoded.max * slope + intercept;
  return {
    wc: (lo + hi) / 2,
    ww: Math.max(hi - lo, 1),
  };
}
