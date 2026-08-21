// Generates synthetic DICOM files for trying out the viewer and for the tests:
//   samples/ct-demo/ct-001..020.dcm  16-bit signed CT series (Explicit VR LE, 12 bits stored)
//   samples/ct-implicit.dcm          one CT slice, Implicit VR LE
//   samples/rle-ct.dcm               one CT slice, RLE Lossless
//   samples/cine-demo.dcm            40-frame 8-bit multiframe cine clip
//   samples/rgb-demo.dcm             8-bit RGB color image
// Run: npm run samples

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { encodeRLEFrame } from '../src/dicom/rle.js';
import { loadCodec } from '../src/dicom/codecs.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const CT_SIZE = 256;
export const CT_SLICES = 20;
export const CINE_SIZE = 160;
export const CINE_FRAMES = 40;
export const RGB_SIZE = 200;

const ROOT = '1.2.826.0.1.3680043.9.7433.';
const UID = {
  study: `${ROOT}1.1`,
  ctSeries: `${ROOT}1.2`,
  implicitSeries: `${ROOT}1.3`,
  rleSeries: `${ROOT}1.4`,
  cineSeries: `${ROOT}1.5`,
  rgbSeries: `${ROOT}1.6`,
  jlsSeries: `${ROOT}1.7`,
  j2kSeries: `${ROOT}1.8`,
};
const SOP_CT = '1.2.840.10008.5.1.4.1.1.2';
const SOP_SC = '1.2.840.10008.5.1.4.1.1.7';
const TS = {
  implicit: '1.2.840.10008.1.2',
  explicit: '1.2.840.10008.1.2.1',
  rle: '1.2.840.10008.1.2.5',
  jls: '1.2.840.10008.1.2.4.80',
  j2k: '1.2.840.10008.1.2.4.90',
};

// ---------- pixel generators (exported so tests can assert exact values) ----------

export function ctRawValue(slice, x, y) {
  const c = CT_SIZE / 2;
  const dx = x - c;
  const dy = y - c;
  const r = Math.sqrt(dx * dx + dy * dy);
  let hu = -1000; // air
  if (r < 110) {
    hu = 40 + Math.round(30 * Math.sin(x / 18) * Math.cos(y / 22)); // soft tissue
    if (r >= 70 && r <= 80) hu = 700 + slice * 5; // bone ring
    const ang = (slice / CT_SLICES) * Math.PI * 2;
    const bx = c + Math.cos(ang) * 45;
    const by = c + Math.sin(ang) * 45;
    if (Math.hypot(x - bx, y - by) < 12) hu = 200; // contrast blob orbiting per slice
  }
  return hu + 1024; // stored value; RescaleIntercept is -1024
}

export function cineValue(frame, x, y) {
  const ang = (frame / CINE_FRAMES) * 2 * Math.PI;
  const cx = CINE_SIZE / 2 + Math.cos(ang) * CINE_SIZE * 0.25;
  const cy = CINE_SIZE / 2 + Math.sin(ang) * CINE_SIZE * 0.25;
  const d = Math.hypot(x - cx, y - cy);
  if (d < 14) return 230;
  if (d < 18) return 120;
  return Math.round(40 + (110 * x) / CINE_SIZE);
}

export function rgbValue(x, y) {
  if (Math.hypot(x - RGB_SIZE / 2, y - RGB_SIZE / 2) < 30) return [255, 255, 255];
  return [
    Math.round((255 * x) / RGB_SIZE),
    Math.round((255 * y) / RGB_SIZE),
    Math.round(255 * (1 - x / RGB_SIZE)),
  ];
}

// ---------- minimal DICOM writer (Explicit/Implicit VR Little Endian) ----------

const enc = new TextEncoder();
const LONG_VRS = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN']);

function concat(arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}
const u16le = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
const u32le = (v) => new Uint8Array([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]);
const S = (s) => enc.encode(s.length % 2 ? s + ' ' : s);
const UIv = (s) => enc.encode(s.length % 2 ? s + '\0' : s);
const US = (...vals) => concat(vals.map(u16le));

function element(g, e, vr, value, implicit) {
  const head = [u16le(g), u16le(e)];
  if (implicit) head.push(u32le(value.length));
  else if (LONG_VRS.has(vr)) head.push(enc.encode(vr), new Uint8Array(2), u32le(value.length));
  else head.push(enc.encode(vr), u16le(value.length));
  return concat([...head, value]);
}

function encapsulatedPixelData(fragments, implicit) {
  if (implicit) throw new Error('encapsulated pixel data requires explicit VR');
  const parts = [
    u16le(0x7fe0), u16le(0x0010), enc.encode('OB'), new Uint8Array(2), u32le(0xffffffff),
    u16le(0xfffe), u16le(0xe000), u32le(0), // empty basic offset table
  ];
  for (const frag of fragments) {
    parts.push(u16le(0xfffe), u16le(0xe000), u32le(frag.length), frag);
  }
  parts.push(u16le(0xfffe), u16le(0xe0dd), u32le(0));
  return concat(parts);
}

function buildFile({ transferSyntax, sopClassUID, sopInstanceUID, elements, pixelData }) {
  const implicit = transferSyntax === TS.implicit;
  const metaElements = concat([
    element(0x0002, 0x0001, 'OB', new Uint8Array([0, 1]), false),
    element(0x0002, 0x0002, 'UI', UIv(sopClassUID), false),
    element(0x0002, 0x0003, 'UI', UIv(sopInstanceUID), false),
    element(0x0002, 0x0010, 'UI', UIv(transferSyntax), false),
    element(0x0002, 0x0012, 'UI', UIv(`${ROOT}0.1`), false),
  ]);
  const meta = concat([
    element(0x0002, 0x0000, 'UL', u32le(metaElements.length), false),
    metaElements,
  ]);
  const sorted = [...elements].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const body = concat([
    ...sorted.map(([g, e, vr, value]) => element(g, e, vr, value, implicit)),
    pixelData,
  ]);
  return concat([new Uint8Array(128), enc.encode('DICM'), meta, body]);
}

// ---------- file builders ----------

function commonElements({ modality, seriesUID, seriesNumber, seriesDesc, sopInstanceUID, instanceNumber }) {
  return [
    [0x0008, 0x0016, 'UI', UIv(modality === 'CT' ? SOP_CT : SOP_SC)],
    [0x0008, 0x0018, 'UI', UIv(sopInstanceUID)],
    [0x0008, 0x0020, 'DA', S('20260821')],
    [0x0008, 0x0030, 'TM', S('120000')],
    [0x0008, 0x0060, 'CS', S(modality)],
    [0x0008, 0x1030, 'LO', S('DCM Viewer Demo Study')],
    [0x0008, 0x103e, 'LO', S(seriesDesc)],
    [0x0010, 0x0010, 'PN', S('DEMO^PATIENT')],
    [0x0010, 0x0020, 'LO', S('DEMO-001')],
    [0x0020, 0x000d, 'UI', UIv(UID.study)],
    [0x0020, 0x000e, 'UI', UIv(seriesUID)],
    [0x0020, 0x0011, 'IS', S(String(seriesNumber))],
    [0x0020, 0x0013, 'IS', S(String(instanceNumber))],
  ];
}

export function ctFrameBytes(slice) {
  const bytes = new Uint8Array(CT_SIZE * CT_SIZE * 2);
  const view = new DataView(bytes.buffer);
  for (let y = 0; y < CT_SIZE; y++) {
    for (let x = 0; x < CT_SIZE; x++) {
      view.setInt16((y * CT_SIZE + x) * 2, ctRawValue(slice, x, y), true);
    }
  }
  return bytes;
}

const CT_MODES = {
  explicit: { seriesUID: UID.ctSeries, seriesDesc: 'CT Axial Demo', seriesNumber: 1 },
  implicit: { seriesUID: UID.implicitSeries, seriesDesc: 'CT Slice (Implicit VR)', seriesNumber: 2 },
  rle: { seriesUID: UID.rleSeries, seriesDesc: 'CT Slice (RLE Lossless)', seriesNumber: 3 },
  jls: { seriesUID: UID.jlsSeries, seriesDesc: 'CT Slice (JPEG-LS)', seriesNumber: 6 },
  j2k: { seriesUID: UID.j2kSeries, seriesDesc: 'CT Slice (JPEG 2000)', seriesNumber: 7 },
};

function ctSliceElements(slice, mode) {
  const { seriesUID, seriesDesc, seriesNumber } = CT_MODES[mode];
  const sopInstanceUID = `${seriesUID}.${slice + 1}`;
  const elements = [
    ...commonElements({
      modality: 'CT', seriesUID, seriesNumber,
      seriesDesc, sopInstanceUID, instanceNumber: slice + 1,
    }),
    [0x0018, 0x0050, 'DS', S('2.5')],
    [0x0020, 0x0032, 'DS', S(`-160\\-160\\${(slice * 2.5).toFixed(1)}`)],
    [0x0020, 0x0037, 'DS', S('1\\0\\0\\0\\1\\0')],
    [0x0028, 0x0002, 'US', US(1)],
    [0x0028, 0x0004, 'CS', S('MONOCHROME2')],
    [0x0028, 0x0010, 'US', US(CT_SIZE)],
    [0x0028, 0x0011, 'US', US(CT_SIZE)],
    [0x0028, 0x0030, 'DS', S('1.25\\1.25')],
    [0x0028, 0x0100, 'US', US(16)],
    [0x0028, 0x0101, 'US', US(12)],
    [0x0028, 0x0102, 'US', US(11)],
    [0x0028, 0x0103, 'US', US(1)],
    [0x0028, 0x1050, 'DS', S('40')],
    [0x0028, 0x1051, 'DS', S('400')],
    [0x0028, 0x1052, 'DS', S('-1024')],
    [0x0028, 0x1053, 'DS', S('1')],
  ];
  return { elements, sopInstanceUID };
}

function padEvenBytes(bytes) {
  if (bytes.length % 2 === 0) return bytes;
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes);
  return out;
}

export function buildCTSlice(slice, mode = 'explicit') {
  const { elements, sopInstanceUID } = ctSliceElements(slice, mode);
  const frame = ctFrameBytes(slice);
  let pixelData;
  if (mode === 'rle') {
    const fragment = encodeRLEFrame(frame, {
      rows: CT_SIZE, columns: CT_SIZE, samplesPerPixel: 1, bitsAllocated: 16,
    });
    pixelData = encapsulatedPixelData([fragment], false);
  } else {
    pixelData = element(0x7fe0, 0x0010, 'OW', frame, mode === 'implicit');
  }
  return buildFile({ transferSyntax: TS[mode], sopClassUID: SOP_CT, sopInstanceUID, elements, pixelData });
}

// Encode one CT slice with a WASM codec: mode 'jls' (JPEG-LS) or 'j2k' (JPEG 2000).
// Uses the shared codec singletons from codecs.js — these emscripten modules
// can only be instantiated once per process (see the note there).
export async function buildCTSliceCodec(slice, mode) {
  const frame = ctFrameBytes(slice);
  const frameInfo = { width: CT_SIZE, height: CT_SIZE, bitsPerSample: 12, componentCount: 1 };
  let encoded;
  if (mode === 'jls') {
    const charls = await loadCodec('charls');
    const enc = new charls.JpegLSEncoder();
    enc.getDecodedBuffer(frameInfo).set(frame);
    enc.setNearLossless(0);
    enc.encode();
    encoded = new Uint8Array(enc.getEncodedBuffer());
    enc.delete?.();
  } else {
    const openjpeg = await loadCodec('openjpeg');
    const enc = new openjpeg.J2KEncoder();
    enc.getDecodedBuffer({ ...frameInfo, isSigned: true }).set(frame);
    enc.encode();
    encoded = new Uint8Array(enc.getEncodedBuffer());
    enc.delete?.();
  }
  const { elements, sopInstanceUID } = ctSliceElements(slice, mode);
  const pixelData = encapsulatedPixelData([padEvenBytes(encoded)], false);
  return buildFile({ transferSyntax: TS[mode], sopClassUID: SOP_CT, sopInstanceUID, elements, pixelData });
}

export function buildCineFile() {
  const sopInstanceUID = `${UID.cineSeries}.1`;
  const frames = new Uint8Array(CINE_SIZE * CINE_SIZE * CINE_FRAMES);
  for (let f = 0; f < CINE_FRAMES; f++) {
    for (let y = 0; y < CINE_SIZE; y++) {
      for (let x = 0; x < CINE_SIZE; x++) {
        frames[f * CINE_SIZE * CINE_SIZE + y * CINE_SIZE + x] = cineValue(f, x, y);
      }
    }
  }
  const elements = [
    ...commonElements({
      modality: 'OT', seriesUID: UID.cineSeries, seriesNumber: 4,
      seriesDesc: 'Cine Loop Demo', sopInstanceUID, instanceNumber: 1,
    }),
    [0x0008, 0x0064, 'CS', S('SYN')],
    [0x0018, 0x1063, 'DS', S('50')],
    [0x0028, 0x0002, 'US', US(1)],
    [0x0028, 0x0004, 'CS', S('MONOCHROME2')],
    [0x0028, 0x0008, 'IS', S(String(CINE_FRAMES))],
    [0x0028, 0x0010, 'US', US(CINE_SIZE)],
    [0x0028, 0x0011, 'US', US(CINE_SIZE)],
    [0x0028, 0x0100, 'US', US(8)],
    [0x0028, 0x0101, 'US', US(8)],
    [0x0028, 0x0102, 'US', US(7)],
    [0x0028, 0x0103, 'US', US(0)],
    [0x0028, 0x1050, 'DS', S('128')],
    [0x0028, 0x1051, 'DS', S('256')],
  ];
  const pixelData = element(0x7fe0, 0x0010, 'OW', frames, false);
  return buildFile({ transferSyntax: TS.explicit, sopClassUID: SOP_SC, sopInstanceUID, elements, pixelData });
}

export function buildRGBFile() {
  const sopInstanceUID = `${UID.rgbSeries}.1`;
  const rgb = new Uint8Array(RGB_SIZE * RGB_SIZE * 3);
  for (let y = 0; y < RGB_SIZE; y++) {
    for (let x = 0; x < RGB_SIZE; x++) {
      const [r, g, b] = rgbValue(x, y);
      const o = (y * RGB_SIZE + x) * 3;
      rgb[o] = r;
      rgb[o + 1] = g;
      rgb[o + 2] = b;
    }
  }
  const elements = [
    ...commonElements({
      modality: 'OT', seriesUID: UID.rgbSeries, seriesNumber: 5,
      seriesDesc: 'RGB Color Demo', sopInstanceUID, instanceNumber: 1,
    }),
    [0x0008, 0x0064, 'CS', S('SYN')],
    [0x0028, 0x0002, 'US', US(3)],
    [0x0028, 0x0004, 'CS', S('RGB')],
    [0x0028, 0x0006, 'US', US(0)],
    [0x0028, 0x0010, 'US', US(RGB_SIZE)],
    [0x0028, 0x0011, 'US', US(RGB_SIZE)],
    [0x0028, 0x0100, 'US', US(8)],
    [0x0028, 0x0101, 'US', US(8)],
    [0x0028, 0x0102, 'US', US(7)],
    [0x0028, 0x0103, 'US', US(0)],
  ];
  const pixelData = element(0x7fe0, 0x0010, 'OW', rgb, false);
  return buildFile({ transferSyntax: TS.explicit, sopClassUID: SOP_SC, sopInstanceUID, elements, pixelData });
}

// ---------- CLI ----------

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const ctDir = join(HERE, 'ct-demo');
  mkdirSync(ctDir, { recursive: true });
  for (let i = 0; i < CT_SLICES; i++) {
    writeFileSync(join(ctDir, `ct-${String(i + 1).padStart(3, '0')}.dcm`), buildCTSlice(i, 'explicit'));
  }
  writeFileSync(join(HERE, 'ct-implicit.dcm'), buildCTSlice(0, 'implicit'));
  writeFileSync(join(HERE, 'rle-ct.dcm'), buildCTSlice(0, 'rle'));
  writeFileSync(join(HERE, 'cine-demo.dcm'), buildCineFile());
  writeFileSync(join(HERE, 'rgb-demo.dcm'), buildRGBFile());
  writeFileSync(join(HERE, 'jls-ct.dcm'), await buildCTSliceCodec(0, 'jls'));
  writeFileSync(join(HERE, 'j2k-ct.dcm'), await buildCTSliceCodec(0, 'j2k'));
  console.log(`Wrote ${CT_SLICES} CT slices to samples/ct-demo/ plus ct-implicit.dcm, rle-ct.dcm, cine-demo.dcm, rgb-demo.dcm, jls-ct.dcm, j2k-ct.dcm`);
}
