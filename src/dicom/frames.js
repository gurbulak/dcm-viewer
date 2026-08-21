import dicomParser from 'dicom-parser';
import * as jpegLosslessNS from 'jpeg-lossless-decoder-js';
import { decodeRLEFrame } from './rle.js';
import { transferSyntaxName } from './dict.js';
import { CODEC_FOR_TS, decodeCodecFrame } from './codecs.js';

// tolerate both ESM and CJS interop shapes of the package
const JpegLosslessDecoder = jpegLosslessNS.Decoder ?? jpegLosslessNS.default?.Decoder;

const TS_IMPLICIT_LE = '1.2.840.10008.1.2';
const TS_EXPLICIT_LE = '1.2.840.10008.1.2.1';
const TS_EXPLICIT_BE = '1.2.840.10008.1.2.2';
const TS_RLE = '1.2.840.10008.1.2.5';
const NATIVE_TS = new Set([TS_IMPLICIT_LE, TS_EXPLICIT_LE, TS_EXPLICIT_BE]);
const JPEG_BASELINE_TS = new Set(['1.2.840.10008.1.2.4.50', '1.2.840.10008.1.2.4.51']);
const JPEG_LOSSLESS_TS = new Set(['1.2.840.10008.1.2.4.57', '1.2.840.10008.1.2.4.70']);

export class UnsupportedTransferSyntaxError extends Error {
  constructor(uid) {
    super(`Unsupported transfer syntax:\n${transferSyntaxName(uid)}\n(${uid})`);
    this.name = 'UnsupportedTransferSyntaxError';
  }
}

function nativeFrameBytes(img, frameIndex) {
  const el = img.pixelDataElement;
  const bytesPerSample = img.bitsAllocated / 8;
  const frameSize = img.rows * img.columns * img.samplesPerPixel * bytesPerSample;
  const offset = el.dataOffset + frameIndex * frameSize;
  if (offset + frameSize > el.dataOffset + el.length) {
    throw new Error(`Pixel data truncated (frame ${frameIndex + 1})`);
  }
  // slice() copies, giving us a buffer aligned at byteOffset 0 for typed-array views
  const bytes = img.byteArray.slice(offset, offset + frameSize);
  if (img.transferSyntax === TS_EXPLICIT_BE && bytesPerSample === 2) {
    for (let i = 0; i < bytes.length; i += 2) {
      const t = bytes[i];
      bytes[i] = bytes[i + 1];
      bytes[i + 1] = t;
    }
  }
  return bytes;
}

function encapsulatedFrameBytes(img, frameIndex) {
  const el = img.pixelDataElement;
  if (el.basicOffsetTable && el.basicOffsetTable.length) {
    return dicomParser.readEncapsulatedImageFrame(img.dataSet, el, frameIndex);
  }
  const fragments = el.fragments || [];
  if (img.numberOfFrames === 1) {
    return dicomParser.readEncapsulatedPixelDataFromFragments(img.dataSet, el, 0, fragments.length);
  }
  if (fragments.length === img.numberOfFrames) {
    return dicomParser.readEncapsulatedPixelDataFromFragments(img.dataSet, el, frameIndex, 1);
  }
  throw new Error('Cannot map encapsulated fragments to frames (no offset table)');
}

// LE frame bytes → typed-array view of the stored samples.
function sampleView(img, bytes) {
  if (img.bitsAllocated === 8) return bytes;
  if (img.bitsAllocated === 16) {
    return new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1);
  }
  throw new Error(`Unsupported Bits Allocated: ${img.bitsAllocated}`);
}

// Raw stored values → numeric values with Bits Stored masking + sign extension.
// `src` is a typed array of stored sample values (Uint8Array or Uint16Array).
function toValues(img, src) {
  const n = img.rows * img.columns;
  const out = new Int32Array(n);
  const signed = img.pixelRepresentation === 1;
  const bits = Math.min(img.bitsStored || img.bitsAllocated, img.bitsAllocated);
  const mask = bits >= 32 ? 0xffffffff : (1 << bits) - 1;
  const signBit = 1 << (bits - 1);
  const full = 1 << bits;
  const needMask = bits < img.bitsAllocated;

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    let v = src[i];
    if (needMask) v &= mask;
    if (signed && v & signBit) v -= full;
    out[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { values: out, min, max };
}

function readPaletteLUT(ds, descriptorTag, dataTag) {
  const el = ds.elements[dataTag];
  if (!el) return null;
  let entries = ds.uint16(descriptorTag, 0);
  const firstMapped = ds.uint16(descriptorTag, 1);
  const bits = ds.uint16(descriptorTag, 2) || 16;
  if (entries === 0) entries = 65536;
  const byteArray = ds.byteArray;
  let data;
  if (bits > 8) {
    const copy = byteArray.slice(el.dataOffset, el.dataOffset + el.length);
    data = new Uint16Array(copy.buffer, 0, Math.min(entries, el.length >> 1));
  } else {
    data = byteArray.slice(el.dataOffset, el.dataOffset + Math.min(entries, el.length));
  }
  return { entries: data.length, firstMapped, bits, data };
}

function applyPalette(img, gray) {
  const ds = img.dataSet;
  const r = readPaletteLUT(ds, 'x00281101', 'x00281201');
  const g = readPaletteLUT(ds, 'x00281102', 'x00281202');
  const b = readPaletteLUT(ds, 'x00281103', 'x00281203');
  if (!r || !g || !b) throw new Error('PALETTE COLOR image is missing palette LUTs');
  const n = gray.values.length;
  const rgb = new Uint8Array(n * 3);
  const lut = (l, v) => {
    let idx = v - l.firstMapped;
    if (idx < 0) idx = 0;
    else if (idx >= l.entries) idx = l.entries - 1;
    const raw = l.data[idx];
    return l.bits > 8 ? raw >> 8 : raw;
  };
  for (let i = 0; i < n; i++) {
    const v = gray.values[i];
    rgb[i * 3] = lut(r, v);
    rgb[i * 3 + 1] = lut(g, v);
    rgb[i * 3 + 2] = lut(b, v);
  }
  return rgb;
}

function toInterleavedRGB(img, bytes, planarConfiguration) {
  const n = img.rows * img.columns;
  let rgb;
  if (planarConfiguration === 1) {
    rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = bytes[i];
      rgb[i * 3 + 1] = bytes[n + i];
      rgb[i * 3 + 2] = bytes[2 * n + i];
    }
  } else {
    rgb = bytes.length === n * 3 ? bytes : bytes.slice(0, n * 3);
  }
  if (img.photometric === 'YBR_FULL') {
    for (let i = 0; i < n; i++) {
      const y = rgb[i * 3];
      const cb = rgb[i * 3 + 1] - 128;
      const cr = rgb[i * 3 + 2] - 128;
      let r = y + 1.402 * cr;
      let g = y - 0.344136 * cb - 0.714136 * cr;
      let b = y + 1.772 * cb;
      rgb[i * 3] = r < 0 ? 0 : r > 255 ? 255 : r;
      rgb[i * 3 + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      rgb[i * 3 + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }
  return rgb;
}

// Decode one frame to a displayable descriptor:
//   { type: 'gray', values: Int32Array, min, max }   raw stored values (not rescaled)
//   { type: 'rgb', rgb: Uint8Array }                 interleaved 8-bit RGB
//   { type: 'jpeg', bytes: Uint8Array }              JPEG stream for the browser decoder
export function decodeFrame(img, frameIndex) {
  if (!img.hasPixelData) throw new Error('This object contains no image (no Pixel Data)');
  const ts = img.transferSyntax;

  let src; // typed array of stored sample values (interleaved for color)
  let planar = img.planarConfiguration;
  let colorIsRGB = false; // decoder already produced RGB (skip YBR handling)
  if (NATIVE_TS.has(ts)) {
    if (img.bitsAllocated === 1) throw new Error('1-bit images are not supported');
    src = sampleView(img, nativeFrameBytes(img, frameIndex));
  } else if (ts === TS_RLE) {
    const fragment = encapsulatedFrameBytes(img, frameIndex);
    src = sampleView(img, decodeRLEFrame(fragment, {
      rows: img.rows,
      columns: img.columns,
      samplesPerPixel: img.samplesPerPixel,
      bitsAllocated: img.bitsAllocated,
    }));
    planar = 0; // RLE output is rebuilt interleaved
  } else if (JPEG_LOSSLESS_TS.has(ts)) {
    const fragment = encapsulatedFrameBytes(img, frameIndex);
    const decoder = new JpegLosslessDecoder();
    const numBytes = img.bitsAllocated <= 8 ? 1 : 2;
    src = decoder.decode(fragment.buffer, fragment.byteOffset, fragment.length, numBytes);
    const expected = img.rows * img.columns * img.samplesPerPixel;
    if (src.length < expected) {
      throw new Error(`JPEG Lossless: decoded ${src.length} samples, expected ${expected}`);
    }
    planar = 0; // decoder outputs interleaved
  } else if (CODEC_FOR_TS[ts]) {
    const fragment = encapsulatedFrameBytes(img, frameIndex);
    const { bytes, frameInfo } = decodeCodecFrame(ts, fragment);
    const expected = img.rows * img.columns * img.samplesPerPixel * (img.bitsAllocated / 8);
    if (bytes.length < expected) {
      throw new Error(`${transferSyntaxName(ts)}: decoded ${bytes.length} bytes, expected ${expected}`);
    }
    if (frameInfo && (frameInfo.width !== img.columns || frameInfo.height !== img.rows)) {
      throw new Error(`${transferSyntaxName(ts)}: frame is ${frameInfo.width}×${frameInfo.height}, header says ${img.columns}×${img.rows}`);
    }
    src = sampleView(img, bytes);
    planar = 0; // codec output is interleaved
    colorIsRGB = true; // OpenJPEG undoes ICT/RCT, CharLS output is component order
  } else if (JPEG_BASELINE_TS.has(ts)) {
    return { type: 'jpeg', bytes: encapsulatedFrameBytes(img, frameIndex) };
  } else {
    throw new UnsupportedTransferSyntaxError(ts);
  }

  if (img.samplesPerPixel === 1) {
    const gray = toValues(img, src);
    if (img.photometric === 'PALETTE COLOR') {
      return { type: 'rgb', rgb: applyPalette(img, gray) };
    }
    return { type: 'gray', ...gray };
  }
  if (img.samplesPerPixel === 3) {
    if (img.bitsAllocated !== 8) throw new Error('Only 8-bit color images are supported');
    if (colorIsRGB) return { type: 'rgb', rgb: src.length === img.rows * img.columns * 3 ? src : src.slice(0, img.rows * img.columns * 3) };
    if (img.photometric.startsWith('YBR_') && img.photometric !== 'YBR_FULL') {
      throw new Error(`Unsupported photometric interpretation: ${img.photometric}`);
    }
    return { type: 'rgb', rgb: toInterleavedRGB(img, src, planar) };
  }
  throw new Error(`Unsupported Samples Per Pixel: ${img.samplesPerPixel}`);
}
