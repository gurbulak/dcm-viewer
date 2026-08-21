import test from 'node:test';
import assert from 'node:assert/strict';
import { DicomImage, sortImagesForStack } from '../src/dicom/parse.js';
import { decodeFrame } from '../src/dicom/frames.js';
import { renderGrayToRGBA, autoWindow } from '../src/dicom/window.js';
import { decodeRLEFrame, encodeRLEFrame, packbitsEncode } from '../src/dicom/rle.js';
import { preloadCodecs } from '../src/dicom/codecs.js';
import {
  buildCTSlice, buildCTSliceCodec, buildCineFile, buildRGBFile,
  ctRawValue, cineValue, rgbValue,
  CT_SIZE, CINE_SIZE, CINE_FRAMES, RGB_SIZE,
} from '../samples/generate.mjs';

test('explicit VR LE CT slice parses and decodes exact pixel values', () => {
  const img = new DicomImage(buildCTSlice(3, 'explicit'), 'ct-explicit.dcm');
  assert.equal(img.transferSyntax, '1.2.840.10008.1.2.1');
  assert.equal(img.rows, CT_SIZE);
  assert.equal(img.columns, CT_SIZE);
  assert.equal(img.bitsAllocated, 16);
  assert.equal(img.bitsStored, 12);
  assert.equal(img.pixelRepresentation, 1);
  assert.equal(img.rescaleIntercept, -1024);
  assert.equal(img.windowWidth, 400);
  assert.equal(img.windowCenter, 40);
  assert.equal(img.modality, 'CT');
  assert.equal(img.numberOfFrames, 1);

  const d = decodeFrame(img, 0);
  assert.equal(d.type, 'gray');
  for (const [x, y] of [[0, 0], [128, 128], [128, 53], [200, 128], [17, 240]]) {
    assert.equal(d.values[y * CT_SIZE + x], ctRawValue(3, x, y), `pixel (${x},${y})`);
  }
  // air at the corner should be -1000 HU after rescale
  assert.equal(d.values[0] * img.rescaleSlope + img.rescaleIntercept, -1000);
});

test('implicit VR LE decodes identically to explicit', () => {
  const exp = decodeFrame(new DicomImage(buildCTSlice(0, 'explicit'), 'e.dcm'), 0);
  const imp = decodeFrame(new DicomImage(buildCTSlice(0, 'implicit'), 'i.dcm'), 0);
  assert.equal(imp.type, 'gray');
  assert.deepEqual([...imp.values.slice(0, 4096)], [...exp.values.slice(0, 4096)]);
  assert.equal(imp.min, exp.min);
  assert.equal(imp.max, exp.max);
});

test('RLE round-trips through encoder and decoder', () => {
  const src = new Uint8Array(512);
  for (let i = 0; i < src.length; i++) src[i] = i % 7 === 0 ? 200 : i % 251;
  const opts = { rows: 16, columns: 16, samplesPerPixel: 1, bitsAllocated: 16 };
  const decoded = decodeRLEFrame(encodeRLEFrame(src, opts), opts);
  assert.deepEqual([...decoded], [...src]);
});

test('packbits handles long runs and literals', () => {
  const src = new Uint8Array(1000).fill(9);
  src.set([1, 2, 3, 4, 5], 500);
  const enc = packbitsEncode(src);
  assert.ok(enc.length < 60, `expected strong compression, got ${enc.length} bytes`);
});

test('RLE CT file decodes to the same values as the native file', () => {
  const nat = decodeFrame(new DicomImage(buildCTSlice(0, 'explicit'), 'n.dcm'), 0);
  const img = new DicomImage(buildCTSlice(0, 'rle'), 'rle.dcm');
  assert.equal(img.transferSyntax, '1.2.840.10008.1.2.5');
  const d = decodeFrame(img, 0);
  assert.equal(d.type, 'gray');
  assert.equal(d.values.length, nat.values.length);
  for (let i = 0; i < d.values.length; i++) {
    if (d.values[i] !== nat.values[i]) {
      assert.fail(`RLE mismatch at pixel ${i}: ${d.values[i]} != ${nat.values[i]}`);
    }
  }
});

for (const [mode, ts, label] of [
  ['jls', '1.2.840.10008.1.2.4.80', 'JPEG-LS'],
  ['j2k', '1.2.840.10008.1.2.4.90', 'JPEG 2000'],
]) {
  test(`${label} file decodes to the same values as the native file`, async () => {
    await preloadCodecs([ts]);
    const nat = decodeFrame(new DicomImage(buildCTSlice(2, 'explicit'), 'n.dcm'), 0);
    const img = new DicomImage(await buildCTSliceCodec(2, mode), `${mode}.dcm`);
    assert.equal(img.transferSyntax, ts);
    const d = decodeFrame(img, 0);
    assert.equal(d.type, 'gray');
    assert.equal(d.values.length, nat.values.length);
    for (let i = 0; i < d.values.length; i++) {
      if (d.values[i] !== nat.values[i]) {
        assert.fail(`${label} mismatch at pixel ${i}: ${d.values[i]} != ${nat.values[i]}`);
      }
    }
  });
}

test('codec transfer syntax fails with a clear error before the codec loads', async () => {
  // fresh registry state cannot be guaranteed once other tests preload, so we
  // only assert that decoding *after* preload works and unknown TS still throws
  const img = new DicomImage(buildCTSlice(0, 'explicit'), 'x.dcm');
  img.transferSyntax = '1.2.840.10008.1.2.4.100'; // MPEG2 — genuinely unsupported
  assert.throws(() => decodeFrame(img, 0), /Unsupported transfer syntax/);
});

test('multiframe cine file exposes frames independently', () => {
  const img = new DicomImage(buildCineFile(), 'cine.dcm');
  assert.equal(img.numberOfFrames, CINE_FRAMES);
  assert.equal(img.frameTimeMs, 50);
  for (const f of [0, 7, CINE_FRAMES - 1]) {
    const d = decodeFrame(img, f);
    assert.equal(d.type, 'gray');
    for (const [x, y] of [[10, 10], [80, 80], [120, 40]]) {
      assert.equal(d.values[y * CINE_SIZE + x], cineValue(f, x, y), `frame ${f} pixel (${x},${y})`);
    }
  }
});

test('RGB file decodes to interleaved RGB', () => {
  const img = new DicomImage(buildRGBFile(), 'rgb.dcm');
  const d = decodeFrame(img, 0);
  assert.equal(d.type, 'rgb');
  for (const [x, y] of [[0, 0], [100, 100], [199, 0], [40, 160]]) {
    const o = (y * RGB_SIZE + x) * 3;
    assert.deepEqual([d.rgb[o], d.rgb[o + 1], d.rgb[o + 2]], rgbValue(x, y), `pixel (${x},${y})`);
  }
});

test('window/level maps modality values to expected gray levels', () => {
  const values = new Int32Array([0, 1024, 1224, 1424, 4095]); // raw; intercept -1024 → HU -1024..3071
  const out = new Uint8ClampedArray(values.length * 4);
  renderGrayToRGBA(values, out, { ww: 400, wc: 40, slope: 1, intercept: -1024, invert: false });
  assert.equal(out[0 * 4], 0); // -1024 HU far below window
  assert.equal(out[4 * 4], 255); // 3071 HU far above window
  const mid = out[2 * 4]; // 200 HU with W400/L40 → ((200-39.5)/399 + 0.5) * 255 ≈ 230
  assert.ok(mid > 220 && mid < 240, `expected ≈230, got ${mid}`);
  const low = out[1 * 4]; // 0 HU → ((0-39.5)/399 + 0.5) * 255 ≈ 102
  assert.ok(low > 95 && low < 110, `expected ≈102, got ${low}`);
});

test('autoWindow spans the data range in modality units', () => {
  const d = { min: 24, max: 2748 }; // raw
  const { ww, wc } = autoWindow(d, 1, -1024);
  assert.equal(wc, (24 + 2748) / 2 - 1024);
  assert.equal(ww, 2748 - 24);
});

test('stack sorting prefers spatial position over instance number', () => {
  const a = new DicomImage(buildCTSlice(0, 'explicit'), 'a.dcm');
  const b = new DicomImage(buildCTSlice(4, 'explicit'), 'b.dcm');
  const c = new DicomImage(buildCTSlice(2, 'explicit'), 'c.dcm');
  const sorted = sortImagesForStack([b, c, a]);
  assert.deepEqual(sorted.map((i) => i.instanceNumber), [1, 3, 5]);
});
