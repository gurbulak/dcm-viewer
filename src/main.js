import { DicomImage, sortImagesForStack } from './dicom/parse.js';
import { decodeFrame } from './dicom/frames.js';
import { preloadCodecs } from './dicom/codecs.js';
import { renderGrayToRGBA, renderRGBToRGBA, autoWindow } from './dicom/window.js';
import { renderMetadata } from './ui/metadata.js';
import { transferSyntaxName } from './dicom/dict.js';

const $ = (id) => document.getElementById(id);

function defaultView() {
  return {
    scale: 1, tx: 0, ty: 0,
    rotation: 0, flipH: false, flipV: false,
    invert: false,
    ww: 256, wc: 128,
  };
}

async function filesFromDataTransfer(dt) {
  const entries = [];
  if (dt.items) {
    for (const item of dt.items) {
      const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }
  if (!entries.length) return [...dt.files];
  const out = [];
  async function walk(entry) {
    if (entry.isFile) {
      out.push(await new Promise((res, rej) => entry.file(res, rej)));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e);
      } while (batch.length);
    }
  }
  for (const e of entries) await walk(e);
  return out;
}

class App {
  constructor() {
    this.canvas = $('viewport');
    this.ctx = this.canvas.getContext('2d');
    this.wrap = $('viewport-wrap');
    this.msgEl = $('viewport-msg');
    this.emptyEl = $('empty-state');

    this.series = new Map(); // key -> { key, images: DicomImage[] }
    this.instances = new Set();
    this.currentSeriesKey = null;
    this.stack = []; // [{ img, frame }]
    this.idx = 0;

    this.view = defaultView();
    this.defaultWindow = { ww: 256, wc: 128 };
    this.tool = 'wwwc';
    this.autoFit = true;

    this.decodedCache = new Map(); // uid#frame -> decoded descriptor
    this.bitmapCache = new Map(); // uid#frame -> ImageBitmap | Promise
    this.frameCanvas = document.createElement('canvas');
    this.frameKey = null;
    this.imageData = null;

    this.cine = { playing: false, timer: null };
    this.wheelAcc = 0;
    this.probeText = '';
    this.cssW = 0;
    this.cssH = 0;

    this.bindUI();
    this.bindViewport();
    this.resize();
  }

  // ---------- helpers ----------

  get entry() {
    return this.stack[this.idx] || null;
  }

  setStatus(text, isError = false) {
    const el = $('status-text');
    el.textContent = text;
    el.classList.toggle('error', isError);
  }

  // ---------- loading ----------

  async addFiles(fileList) {
    const files = [...fileList].filter((f) => f.name !== 'DICOMDIR' && !f.name.startsWith('.'));
    if (!files.length) return;
    let ok = 0;
    let failed = 0;
    const newKeys = new Set();
    const syntaxes = new Set();
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      try {
        const buf = new Uint8Array(await f.arrayBuffer());
        const img = new DicomImage(buf, f.name);
        if (!this.instances.has(img.uid)) {
          this.instances.add(img.uid);
          const key = img.seriesInstanceUID || `file:${f.name}`;
          if (!this.series.has(key)) this.series.set(key, { key, images: [] });
          this.series.get(key).images.push(img);
          newKeys.add(key);
          syntaxes.add(img.transferSyntax);
        }
        ok++;
      } catch {
        failed++;
      }
      if (i % 20 === 19) {
        this.setStatus(`Loading… ${i + 1}/${files.length}`);
        await new Promise((r) => setTimeout(r));
      }
    }
    await preloadCodecs(syntaxes); // fetch WASM decoders these files need, if any
    this.rebuildSidebar();
    if (newKeys.size && (!this.currentSeriesKey || !this.series.has(this.currentSeriesKey))) {
      this.selectSeries(newKeys.values().next().value);
    } else if (this.currentSeriesKey && newKeys.has(this.currentSeriesKey)) {
      this.selectSeries(this.currentSeriesKey); // re-sort with the new instances
    }
    const failNote = failed ? ` — ${failed} file(s) were not readable DICOM` : '';
    this.setStatus(`Loaded ${ok} DICOM file(s) in ${this.series.size} series${failNote}`, failed > 0 && ok === 0);
  }

  // ---------- series / stack ----------

  selectSeries(key) {
    const s = this.series.get(key);
    if (!s) return;
    this.currentSeriesKey = key;
    const sorted = sortImagesForStack(s.images);
    this.stack = [];
    for (const img of sorted) {
      for (let f = 0; f < img.numberOfFrames; f++) this.stack.push({ img, frame: f });
    }
    this.idx = 0;
    this.stopCine();

    const first = sorted[0];
    let { windowWidth: ww, windowCenter: wc } = first;
    if (ww === null || wc === null) {
      try {
        const d = decodeFrame(first, 0);
        if (d.type === 'gray') ({ ww, wc } = autoWindow(d, first.rescaleSlope, first.rescaleIntercept));
      } catch { /* shown at render time */ }
    }
    this.view = defaultView();
    if (Number.isFinite(ww) && Number.isFinite(wc)) {
      this.view.ww = ww;
      this.view.wc = wc;
    }
    this.defaultWindow = { ww: this.view.ww, wc: this.view.wc };
    this.frameKey = null;
    this.autoFit = true;

    const fps = first.recommendedFps
      || (first.frameTimeMs ? Math.round(1000 / first.frameTimeMs) : 10);
    $('cine-fps').value = Math.min(60, Math.max(1, fps));
    $('cine-group').hidden = this.stack.length < 2;

    this.emptyEl.hidden = true;
    this.fit();
    this.render();
    this.updateSidebarActive();
    this.refreshMetadata();
  }

  setFrame(idx) {
    if (!this.stack.length) return;
    const clamped = Math.min(this.stack.length - 1, Math.max(0, idx));
    if (clamped === this.idx) return;
    const prevImg = this.entry?.img;
    this.idx = clamped;
    this.render();
    if (this.entry?.img !== prevImg) this.refreshMetadata();
  }

  // ---------- decoding / frame preparation ----------

  getDecoded(entry) {
    const key = `${entry.img.uid}#${entry.frame}`;
    let d = this.decodedCache.get(key);
    if (!d) {
      d = decodeFrame(entry.img, entry.frame);
      this.decodedCache.set(key, d);
      if (this.decodedCache.size > 80) {
        this.decodedCache.delete(this.decodedCache.keys().next().value);
      }
    }
    return d;
  }

  getBitmap(entry, decoded) {
    const key = `${entry.img.uid}#${entry.frame}`;
    const cached = this.bitmapCache.get(key);
    if (cached instanceof ImageBitmap) return cached;
    if (!cached) {
      const p = createImageBitmap(new Blob([decoded.bytes], { type: 'image/jpeg' }))
        .then((bmp) => {
          this.bitmapCache.set(key, bmp);
          this.frameKey = null;
          this.render();
        })
        .catch(() => {
          this.bitmapCache.delete(key);
          this.showMessage('The browser could not decode this JPEG frame.');
        });
      this.bitmapCache.set(key, p);
    }
    return null;
  }

  grayInvert(img) {
    return (img.photometric === 'MONOCHROME1') !== this.view.invert;
  }

  // Returns an offscreen canvas holding the current frame at native resolution,
  // or null while an async (JPEG) decode is still pending.
  getFrameCanvas(entry, decoded) {
    const { img } = entry;
    const inv = decoded.type === 'gray' ? this.grayInvert(img) : this.view.invert;
    const base = `${img.uid}#${entry.frame}|${inv ? 1 : 0}`;
    const key = decoded.type === 'gray'
      ? `${base}|${this.view.ww}|${this.view.wc}`
      : base;
    if (key === this.frameKey) return this.frameCanvas;

    const { rows, columns } = img;
    if (this.frameCanvas.width !== columns || this.frameCanvas.height !== rows) {
      this.frameCanvas.width = columns;
      this.frameCanvas.height = rows;
      this.imageData = null;
    }
    const fctx = this.frameCanvas.getContext('2d');

    if (decoded.type === 'jpeg') {
      const bmp = this.getBitmap(entry, decoded);
      if (!bmp) return null;
      fctx.save();
      fctx.filter = inv ? 'invert(1)' : 'none';
      fctx.drawImage(bmp, 0, 0, columns, rows);
      fctx.restore();
    } else {
      if (!this.imageData) this.imageData = fctx.createImageData(columns, rows);
      if (decoded.type === 'gray') {
        renderGrayToRGBA(decoded.values, this.imageData.data, {
          ww: this.view.ww,
          wc: this.view.wc,
          slope: img.rescaleSlope,
          intercept: img.rescaleIntercept,
          invert: inv,
        });
      } else {
        renderRGBToRGBA(decoded.rgb, this.imageData.data, { invert: inv });
      }
      fctx.putImageData(this.imageData, 0, 0);
    }
    this.frameKey = key;
    return this.frameCanvas;
  }

  // ---------- rendering ----------

  showMessage(text) {
    this.msgEl.textContent = text;
    this.msgEl.hidden = false;
  }

  viewMatrix() {
    const v = this.view;
    return new DOMMatrix()
      .translateSelf(this.cssW / 2 + v.tx, this.cssH / 2 + v.ty)
      .rotateSelf(v.rotation)
      .scaleSelf(v.scale * (v.flipH ? -1 : 1), v.scale * (v.flipV ? -1 : 1));
  }

  render() {
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    this.msgEl.hidden = true;

    const entry = this.entry;
    if (!entry) {
      this.updateOverlays(null, null);
      return;
    }
    let decoded = null;
    try {
      decoded = this.getDecoded(entry);
      const frame = this.getFrameCanvas(entry, decoded);
      if (frame) {
        const v = this.view;
        ctx.imageSmoothingEnabled = v.scale < 2;
        ctx.translate(this.cssW / 2 + v.tx, this.cssH / 2 + v.ty);
        ctx.rotate((v.rotation * Math.PI) / 180);
        ctx.scale(v.scale * (v.flipH ? -1 : 1), v.scale * (v.flipV ? -1 : 1));
        ctx.drawImage(frame, -entry.img.columns / 2, -entry.img.rows / 2);
      }
    } catch (e) {
      this.showMessage(e.message);
      if (e.ready) {
        // codec still loading — repaint once it lands
        e.ready.then(() => { this.frameKey = null; this.render(); }).catch(() => this.render());
      }
    }
    this.updateOverlays(entry, decoded);
  }

  updateOverlays(entry, decoded) {
    if (!entry) {
      for (const id of ['ov-tl', 'ov-tr', 'ov-bl', 'ov-br']) $(id).textContent = '';
      $('status-right').textContent = '';
      return;
    }
    const img = entry.img;
    const v = this.view;

    const tl = [];
    if (img.patientName || img.patientId) tl.push([img.patientName, img.patientId].filter(Boolean).join('  ·  '));
    tl.push([img.modality, img.studyDescription].filter(Boolean).join('  '));
    if (img.seriesDescription) tl.push(img.seriesDescription);
    $('ov-tl').textContent = tl.filter(Boolean).join('\n');

    const tr = [
      `${img.columns} × ${img.rows}`,
      `Frame ${this.idx + 1} / ${this.stack.length}`,
      `Zoom ${(v.scale * 100).toFixed(0)}%`,
    ];
    $('ov-tr').textContent = tr.join('\n');

    const bl = [];
    if (decoded && decoded.type === 'gray') {
      bl.push(`WW ${Math.round(v.ww)}  WL ${Math.round(v.wc)}`);
    }
    if (this.probeText) bl.push(this.probeText);
    $('ov-bl').textContent = bl.join('\n');

    const br = [];
    if (Number.isFinite(img.sliceLocation)) br.push(`Loc ${img.sliceLocation.toFixed(1)} mm`);
    if (Number.isFinite(img.instanceNumber)) br.push(`Instance #${img.instanceNumber}`);
    br.push(transferSyntaxName(img.transferSyntax));
    $('ov-br').textContent = br.join('\n');

    $('status-right').textContent = img.name;
  }

  refreshMetadata() {
    if (!$('meta-panel').hidden) {
      renderMetadata($('meta-table'), this.entry?.img || null, $('meta-filter').value);
    }
  }

  // ---------- view manipulation ----------

  fit() {
    const entry = this.entry;
    if (!entry) return;
    const rotated = this.view.rotation % 180 !== 0;
    const iw = rotated ? entry.img.rows : entry.img.columns;
    const ih = rotated ? entry.img.columns : entry.img.rows;
    if (iw && ih && this.cssW && this.cssH) {
      this.view.scale = Math.min(this.cssW / iw, this.cssH / ih);
    }
    this.view.tx = 0;
    this.view.ty = 0;
    this.autoFit = true;
  }

  resetAll() {
    const { rotation, flipH, flipV, invert, ...rest } = defaultView();
    Object.assign(this.view, { rotation, flipH, flipV, invert });
    this.view.ww = this.defaultWindow.ww;
    this.view.wc = this.defaultWindow.wc;
    $('btn-invert').classList.remove('active');
    this.frameKey = null;
    this.fit();
    this.render();
  }

  zoomAround(cx, cy, factor) {
    const v = this.view;
    const newScale = Math.min(64, Math.max(0.02, v.scale * factor));
    const k = newScale / v.scale;
    v.tx = (1 - k) * (cx - this.cssW / 2) + k * v.tx;
    v.ty = (1 - k) * (cy - this.cssH / 2) + k * v.ty;
    v.scale = newScale;
    this.autoFit = false;
  }

  applyPreset(value) {
    if (!value) return;
    if (value === 'auto') {
      const entry = this.entry;
      if (!entry) return;
      try {
        const d = this.getDecoded(entry);
        if (d.type === 'gray') {
          const { ww, wc } = autoWindow(d, entry.img.rescaleSlope, entry.img.rescaleIntercept);
          this.view.ww = ww;
          this.view.wc = wc;
        }
      } catch { /* render already shows the error */ }
    } else {
      const [wc, ww] = value.split(',').map(Number);
      this.view.wc = wc;
      this.view.ww = ww;
    }
    this.render();
  }

  // ---------- cine ----------

  toggleCine() {
    if (this.cine.playing) this.stopCine();
    else this.startCine();
  }

  startCine() {
    if (this.stack.length < 2) return;
    this.stopCine();
    const fps = Math.min(60, Math.max(1, Number($('cine-fps').value) || 10));
    this.cine.playing = true;
    $('btn-play').textContent = '⏸';
    this.cine.timer = setInterval(() => {
      this.idx = (this.idx + 1) % this.stack.length;
      this.render();
    }, 1000 / fps);
  }

  stopCine() {
    if (this.cine.timer) clearInterval(this.cine.timer);
    this.cine.timer = null;
    this.cine.playing = false;
    $('btn-play').textContent = '▶';
  }

  // ---------- sidebar ----------

  rebuildSidebar() {
    const list = $('series-list');
    list.textContent = '';
    const thumbJobs = [];
    for (const s of this.series.values()) {
      const first = s.images[0];
      const item = document.createElement('div');
      item.className = 'series-item';
      item.dataset.key = s.key;

      const thumb = document.createElement('div');
      thumb.className = 'series-thumb';
      thumb.innerHTML = '<span class="noimg">…</span>';

      const info = document.createElement('div');
      info.className = 'series-info';
      const frames = s.images.reduce((sum, i) => sum + i.numberOfFrames, 0);
      const desc = document.createElement('div');
      desc.className = 'series-desc';
      desc.textContent = first.seriesDescription || first.studyDescription || first.name;
      const sub = document.createElement('div');
      sub.className = 'series-sub';
      const badge = document.createElement('span');
      badge.className = 'series-badge';
      badge.textContent = first.modality || '?';
      sub.appendChild(badge);
      sub.append(`${frames} image${frames === 1 ? '' : 's'}`);
      const sub2 = document.createElement('div');
      sub2.className = 'series-sub';
      sub2.textContent = [first.patientName, first.patientId].filter(Boolean).join(' · ');
      info.append(desc, sub, sub2);

      item.append(thumb, info);
      item.addEventListener('click', () => this.selectSeries(s.key));
      list.appendChild(item);
      thumbJobs.push({ series: s, thumb });
    }
    this.updateSidebarActive();

    const runJob = (i) => {
      if (i >= thumbJobs.length) return;
      this.renderThumbnail(thumbJobs[i].series, thumbJobs[i].thumb);
      const next = () => runJob(i + 1);
      if ('requestIdleCallback' in window) requestIdleCallback(next);
      else setTimeout(next, 16);
    };
    runJob(0);
  }

  renderThumbnail(series, container) {
    const SIZE = 56;
    try {
      const sorted = sortImagesForStack(series.images);
      const img = sorted[Math.floor(sorted.length / 2)];
      if (!img.hasPixelData) throw new Error('no image');
      const decoded = decodeFrame(img, Math.floor(img.numberOfFrames / 2));
      const canvas = document.createElement('canvas');
      const scale = Math.min(SIZE / img.columns, SIZE / img.rows, 1);
      canvas.width = Math.max(1, Math.round(img.columns * scale));
      canvas.height = Math.max(1, Math.round(img.rows * scale));
      const ctx = canvas.getContext('2d');

      const draw = (source) => {
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        container.textContent = '';
        container.appendChild(canvas);
      };
      if (decoded.type === 'jpeg') {
        createImageBitmap(new Blob([decoded.bytes], { type: 'image/jpeg' }))
          .then(draw)
          .catch(() => { container.innerHTML = '<span class="noimg">n/a</span>'; });
        return;
      }
      const full = document.createElement('canvas');
      full.width = img.columns;
      full.height = img.rows;
      const fctx = full.getContext('2d');
      const imageData = fctx.createImageData(img.columns, img.rows);
      if (decoded.type === 'gray') {
        let ww = img.windowWidth;
        let wc = img.windowCenter;
        if (ww === null || wc === null) ({ ww, wc } = autoWindow(decoded, img.rescaleSlope, img.rescaleIntercept));
        renderGrayToRGBA(decoded.values, imageData.data, {
          ww, wc,
          slope: img.rescaleSlope,
          intercept: img.rescaleIntercept,
          invert: img.photometric === 'MONOCHROME1',
        });
      } else {
        renderRGBToRGBA(decoded.rgb, imageData.data, { invert: false });
      }
      fctx.putImageData(imageData, 0, 0);
      draw(full);
    } catch {
      container.innerHTML = '<span class="noimg">n/a</span>';
    }
  }

  updateSidebarActive() {
    for (const el of document.querySelectorAll('.series-item')) {
      el.classList.toggle('active', el.dataset.key === this.currentSeriesKey);
    }
  }

  // ---------- input bindings ----------

  bindUI() {
    const openFiles = () => $('file-input').click();
    const openFolder = () => $('folder-input').click();
    $('btn-open-files').addEventListener('click', openFiles);
    $('btn-open-folder').addEventListener('click', openFolder);
    $('btn-empty-open').addEventListener('click', openFiles);
    $('btn-empty-folder').addEventListener('click', openFolder);
    $('file-input').addEventListener('change', (e) => { this.addFiles(e.target.files); e.target.value = ''; });
    $('folder-input').addEventListener('change', (e) => { this.addFiles(e.target.files); e.target.value = ''; });

    for (const btn of document.querySelectorAll('#tool-group .tool')) {
      btn.addEventListener('click', () => this.setTool(btn.dataset.tool));
    }

    $('preset-select').addEventListener('change', (e) => {
      this.applyPreset(e.target.value);
      e.target.value = '';
    });
    $('btn-invert').addEventListener('click', () => {
      this.view.invert = !this.view.invert;
      $('btn-invert').classList.toggle('active', this.view.invert);
      this.render();
    });
    $('btn-rotate').addEventListener('click', () => {
      this.view.rotation = (this.view.rotation + 90) % 360;
      if (this.autoFit) this.fit();
      this.render();
    });
    $('btn-flip-h').addEventListener('click', () => { this.view.flipH = !this.view.flipH; this.render(); });
    $('btn-flip-v').addEventListener('click', () => { this.view.flipV = !this.view.flipV; this.render(); });
    $('btn-fit').addEventListener('click', () => { this.fit(); this.render(); });
    $('btn-reset').addEventListener('click', () => this.resetAll());
    $('btn-play').addEventListener('click', () => this.toggleCine());
    $('cine-fps').addEventListener('change', () => { if (this.cine.playing) this.startCine(); });
    $('btn-snapshot').addEventListener('click', () => this.snapshot());

    const metaPanel = $('meta-panel');
    $('btn-meta').addEventListener('click', () => {
      metaPanel.hidden = !metaPanel.hidden;
      $('btn-meta').classList.toggle('active', !metaPanel.hidden);
      this.refreshMetadata();
      this.resize();
    });
    $('btn-meta-close').addEventListener('click', () => {
      metaPanel.hidden = true;
      $('btn-meta').classList.remove('active');
      this.resize();
    });
    $('meta-filter').addEventListener('input', () => this.refreshMetadata());

    // drag & drop
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      $('drop-hint').hidden = false;
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      if (--dragDepth <= 0) {
        dragDepth = 0;
        $('drop-hint').hidden = true;
      }
    });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      $('drop-hint').hidden = true;
      const files = await filesFromDataTransfer(e.dataTransfer);
      this.addFiles(files);
    });

    window.addEventListener('keydown', (e) => this.onKey(e));

    new ResizeObserver(() => this.resize()).observe(this.wrap);
  }

  setTool(tool) {
    this.tool = tool;
    for (const btn of document.querySelectorAll('#tool-group .tool')) {
      btn.classList.toggle('active', btn.dataset.tool === tool);
    }
  }

  bindViewport() {
    const canvas = this.canvas;
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    let drag = null;
    canvas.addEventListener('pointerdown', (e) => {
      if (!this.entry) return;
      canvas.setPointerCapture(e.pointerId);
      const tool = e.button === 2 ? 'zoom' : e.button === 1 ? 'pan' : this.tool;
      drag = { x: e.clientX, y: e.clientY, tool };
      e.preventDefault();
    });
    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      if (!drag) {
        this.updateProbe(e.clientX - rect.left, e.clientY - rect.top);
        return;
      }
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (drag.tool === 'wwwc') {
        this.view.ww = Math.max(1, this.view.ww + dx * Math.max(1, this.view.ww / 250));
        this.view.wc += dy * Math.max(1, this.view.ww / 250);
      } else if (drag.tool === 'pan') {
        this.view.tx += dx;
        this.view.ty += dy;
        this.autoFit = false;
      } else if (drag.tool === 'zoom') {
        this.zoomAround(this.cssW / 2, this.cssH / 2, Math.exp(-dy * 0.005));
      }
      this.render();
    });
    const endDrag = (e) => {
      if (drag && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      drag = null;
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => {
      this.probeText = '';
      if (this.entry) this.updateOverlays(this.entry, this.safeDecoded());
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!this.entry) return;
      const rect = canvas.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey || this.stack.length < 2) {
        this.zoomAround(e.clientX - rect.left, e.clientY - rect.top, Math.exp(-e.deltaY * 0.004));
        this.render();
        return;
      }
      this.wheelAcc += e.deltaY;
      const STEP = 35;
      while (this.wheelAcc >= STEP) { this.wheelAcc -= STEP; this.setFrame(this.idx + 1); }
      while (this.wheelAcc <= -STEP) { this.wheelAcc += STEP; this.setFrame(this.idx - 1); }
    }, { passive: false });

    canvas.addEventListener('dblclick', () => { this.fit(); this.render(); });
  }

  safeDecoded() {
    try {
      return this.entry ? this.getDecoded(this.entry) : null;
    } catch {
      return null;
    }
  }

  updateProbe(x, y) {
    const entry = this.entry;
    if (!entry) return;
    const decoded = this.safeDecoded();
    let text = '';
    if (decoded && decoded.type === 'gray') {
      const p = this.viewMatrix().inverse().transformPoint(new DOMPoint(x, y));
      const px = Math.floor(p.x + entry.img.columns / 2);
      const py = Math.floor(p.y + entry.img.rows / 2);
      if (px >= 0 && py >= 0 && px < entry.img.columns && py < entry.img.rows) {
        const raw = decoded.values[py * entry.img.columns + px];
        const value = raw * entry.img.rescaleSlope + entry.img.rescaleIntercept;
        const unit = entry.img.modality === 'CT' ? ' HU' : '';
        text = `(${px}, ${py})  ${Math.round(value)}${unit}`;
      }
    }
    if (text !== this.probeText) {
      this.probeText = text;
      this.updateOverlays(entry, decoded);
    }
  }

  onKey(e) {
    const target = e.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) return;
    const k = e.key.toLowerCase();
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    switch (k) {
      case 'arrowright': case 'arrowdown': case 'pagedown': this.setFrame(this.idx + 1); break;
      case 'arrowleft': case 'arrowup': case 'pageup': this.setFrame(this.idx - 1); break;
      case 'home': this.setFrame(0); break;
      case 'end': this.setFrame(this.stack.length - 1); break;
      case ' ': e.preventDefault(); this.toggleCine(); break;
      case 'w': this.setTool('wwwc'); break;
      case 'p': this.setTool('pan'); break;
      case 'z': this.setTool('zoom'); break;
      case 'i': $('btn-invert').click(); break;
      case 'r': $('btn-rotate').click(); break;
      case 'h': $('btn-flip-h').click(); break;
      case 'v': $('btn-flip-v').click(); break;
      case 'f': this.fit(); this.render(); break;
      case 'a': this.applyPreset('auto'); break;
      case 't': $('btn-meta').click(); break;
      case 'o': $('file-input').click(); break;
      case '0': this.resetAll(); break;
      default: return;
    }
    e.preventDefault();
  }

  resize() {
    const rect = this.wrap.getBoundingClientRect();
    this.cssW = Math.max(1, Math.round(rect.width));
    this.cssH = Math.max(1, Math.round(rect.height));
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.cssW * dpr);
    this.canvas.height = Math.round(this.cssH * dpr);
    if (this.autoFit) this.fit();
    this.render();
  }

  snapshot() {
    if (!this.entry) return;
    this.canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      const desc = (this.entry.img.seriesDescription || 'image').replace(/[^\w-]+/g, '_');
      a.download = `${desc}_frame${this.idx + 1}.png`;
      a.href = URL.createObjectURL(blob);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
  }
}

new App();
