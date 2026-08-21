// Lazy-loaded WASM codecs: CharLS (JPEG-LS) and OpenJPEG (JPEG 2000).
// Modules are loaded on demand the first time a matching transfer syntax is
// decoded. Decoding itself is synchronous once a module is instantiated, so
// the rest of the pixel pipeline can stay synchronous; callers that hit a
// codec that is still loading get a CodecNotReadyError carrying the load
// promise so they can retry when it resolves.

export const CODEC_FOR_TS = {
  '1.2.840.10008.1.2.4.80': 'charls', // JPEG-LS Lossless
  '1.2.840.10008.1.2.4.81': 'charls', // JPEG-LS Near-Lossless
  '1.2.840.10008.1.2.4.90': 'openjpeg', // JPEG 2000 Lossless
  '1.2.840.10008.1.2.4.91': 'openjpeg', // JPEG 2000
};

const CODEC_NAMES = { charls: 'JPEG-LS', openjpeg: 'JPEG 2000' };

export class CodecNotReadyError extends Error {
  constructor(key, ready) {
    super(`Loading the ${CODEC_NAMES[key]} decoder…`);
    this.name = 'CodecNotReadyError';
    this.ready = ready;
  }
}

const IS_NODE = typeof window === 'undefined'
  && typeof process !== 'undefined' && !!process.versions?.node;

const registry = new Map(); // key -> { module, promise, error }

// IMPORTANT: these emscripten builds register into a process-global embind
// registry, so each codec may only be instantiated ONCE per process. In Node
// we load the full builds (with encoders, used by the sample generator/tests);
// the browser gets the smaller decode-only builds. Everything shares the
// singletons below via loadCodec().
async function instantiate(key) {
  const quiet = { print: () => {}, printErr: () => {} };
  if (IS_NODE) {
    const factory = key === 'charls'
      ? (await import(/* @vite-ignore */ '@cornerstonejs/codec-charls/wasmjs')).default
      : (await import(/* @vite-ignore */ '@cornerstonejs/codec-openjpeg/wasmjs')).default;
    return factory(quiet);
  }
  if (key === 'charls') {
    const factory = (await import('@cornerstonejs/codec-charls/decodewasmjs')).default;
    const wasmUrl = (await import('@cornerstonejs/codec-charls/decodewasm?url')).default;
    return factory({ ...quiet, locateFile: () => wasmUrl });
  }
  const factory = (await import('@cornerstonejs/codec-openjpeg/decodewasmjs')).default;
  const wasmUrl = (await import('@cornerstonejs/codec-openjpeg/decodewasm?url')).default;
  return factory({ ...quiet, locateFile: () => wasmUrl });
}

function entryFor(key) {
  let entry = registry.get(key);
  if (!entry) {
    entry = { module: null, promise: null, error: null };
    registry.set(key, entry);
  }
  return entry;
}

function startLoad(key) {
  const entry = entryFor(key);
  if (!entry.promise) {
    entry.promise = instantiate(key)
      .then((mod) => { entry.module = mod; return mod; })
      .catch((e) => {
        entry.error = e;
        entry.promise = null; // allow a retry on the next attempt
        throw e;
      });
  }
  return entry.promise;
}

// The per-process module singleton for a codec key ('charls' | 'openjpeg').
// In Node this is the full build, so encoder classes are available too.
export function loadCodec(key) {
  return startLoad(key);
}

// Preload the codecs needed for the given transfer syntaxes; resolves once all
// attempts settled (failures are reported at decode time, not here).
export function preloadCodecs(transferSyntaxes) {
  const keys = new Set();
  for (const ts of transferSyntaxes) {
    const key = CODEC_FOR_TS[ts];
    if (key) keys.add(key);
  }
  return Promise.allSettled([...keys].map((k) => startLoad(k)));
}

function getModuleSync(ts) {
  const key = CODEC_FOR_TS[ts];
  const entry = entryFor(key);
  if (entry.module) return entry.module;
  if (entry.error) {
    throw new Error(`The ${CODEC_NAMES[key]} decoder failed to load:\n${entry.error.message}`);
  }
  throw new CodecNotReadyError(key, startLoad(key));
}

// Decode one encapsulated frame. Returns { bytes, frameInfo } where bytes is a
// tight copy (little-endian samples, interleaved) safe to keep after the next
// decode reuses the WASM heap.
export function decodeCodecFrame(ts, encodedBytes) {
  const key = CODEC_FOR_TS[ts];
  const mod = getModuleSync(ts);
  const decoder = key === 'charls' ? new mod.JpegLSDecoder() : new mod.J2KDecoder();
  try {
    const encodedBuffer = decoder.getEncodedBuffer(encodedBytes.length);
    encodedBuffer.set(encodedBytes);
    decoder.decode();
    const frameInfo = decoder.getFrameInfo();
    const decodedBuffer = decoder.getDecodedBuffer();
    const bytes = new Uint8Array(decodedBuffer.length);
    bytes.set(decodedBuffer);
    return { bytes, frameInfo };
  } finally {
    decoder.delete?.();
  }
}
