// DICOM RLE Lossless decoder (PS3.5 Annex G).
// A frame is one fragment: a 64-byte header (16 × uint32 LE — segment count then
// up to 15 segment offsets) followed by PackBits-compressed byte segments.
// Segments are byte planes in composite-pixel-code order (MSB first per sample);
// output is rebuilt as interleaved little-endian samples, i.e. the same layout
// as a native (uncompressed, planar configuration 0) LE frame.

function packbitsDecode(src, start, end, out) {
  let i = start;
  let o = 0;
  const n = out.length;
  while (i < end && o < n) {
    const header = src[i++];
    if (header <= 127) {
      // literal run of header+1 bytes
      let count = header + 1;
      if (i + count > end) count = end - i;
      if (o + count > n) count = n - o;
      out.set(src.subarray(i, i + count), o);
      i += count;
      o += count;
    } else if (header >= 129) {
      // replicate next byte 257-header times
      const count = Math.min(257 - header, n - o);
      const value = src[i++];
      out.fill(value, o, o + count);
      o += count;
    }
    // header === 128 → no-op
  }
  return o;
}

export function decodeRLEFrame(fragment, { rows, columns, samplesPerPixel, bitsAllocated }) {
  if (bitsAllocated !== 8 && bitsAllocated !== 16) {
    throw new Error(`RLE: unsupported Bits Allocated ${bitsAllocated}`);
  }
  const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength);
  const numSegments = view.getUint32(0, true);
  const bytesPerSample = bitsAllocated / 8;
  const expected = samplesPerPixel * bytesPerSample;
  if (numSegments !== expected) {
    throw new Error(`RLE: expected ${expected} segments, found ${numSegments}`);
  }
  const planeSize = rows * columns;
  const offsets = [];
  for (let s = 0; s < numSegments; s++) offsets.push(view.getUint32(4 + s * 4, true));

  const out = new Uint8Array(planeSize * samplesPerPixel * bytesPerSample);
  const plane = new Uint8Array(planeSize);

  for (let s = 0; s < numSegments; s++) {
    const start = offsets[s];
    const end = s + 1 < numSegments ? offsets[s + 1] : fragment.length;
    packbitsDecode(fragment, start, end, plane);
    // Segment s covers sample index (s / bytesPerSample), byte index (s % bytesPerSample),
    // where byte index 0 is the MOST significant byte. Write little-endian interleaved.
    const sample = Math.floor(s / bytesPerSample);
    const msbFirst = s % bytesPerSample;
    const targetByte = bytesPerSample - 1 - msbFirst;
    for (let i = 0; i < planeSize; i++) {
      out[(i * samplesPerPixel + sample) * bytesPerSample + targetByte] = plane[i];
    }
  }
  return out;
}

// PackBits encoder — used by the sample generator and tests, not by the viewer itself.
export function packbitsEncode(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    // find run length at i
    let run = 1;
    while (i + run < n && run < 128 && src[i + run] === src[i]) run++;
    if (run >= 3) {
      out.push(257 - run, src[i]);
      i += run;
    } else {
      // literal: gather until a run of >=3 starts or 128 bytes collected
      let lit = i;
      let count = 0;
      while (lit < n && count < 128) {
        let r = 1;
        while (lit + r < n && r < 3 && src[lit + r] === src[lit]) r++;
        if (r >= 3 && src[lit + 1] === src[lit] && src[lit + 2] === src[lit]) break;
        lit++;
        count++;
      }
      out.push(count - 1);
      for (let k = i; k < i + count; k++) out.push(src[k]);
      i += count;
    }
  }
  return new Uint8Array(out);
}

export function encodeRLEFrame(frameBytes, { rows, columns, samplesPerPixel, bitsAllocated }) {
  const bytesPerSample = bitsAllocated / 8;
  const numSegments = samplesPerPixel * bytesPerSample;
  if (numSegments > 15) throw new Error('RLE: too many segments');
  const planeSize = rows * columns;
  const segments = [];
  for (let s = 0; s < numSegments; s++) {
    const sample = Math.floor(s / bytesPerSample);
    const msbFirst = s % bytesPerSample;
    const srcByte = bytesPerSample - 1 - msbFirst;
    const plane = new Uint8Array(planeSize);
    for (let i = 0; i < planeSize; i++) {
      plane[i] = frameBytes[(i * samplesPerPixel + sample) * bytesPerSample + srcByte];
    }
    let enc = packbitsEncode(plane);
    if (enc.length % 2 === 1) {
      const padded = new Uint8Array(enc.length + 1);
      padded.set(enc);
      padded[enc.length] = 0;
      enc = padded;
    }
    segments.push(enc);
  }
  const header = new Uint8Array(64);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, numSegments, true);
  let offset = 64;
  segments.forEach((seg, s) => {
    hv.setUint32(4 + s * 4, offset, true);
    offset += seg.length;
  });
  const out = new Uint8Array(offset);
  out.set(header);
  let o = 64;
  for (const seg of segments) {
    out.set(seg, o);
    o += seg.length;
  }
  return out;
}
