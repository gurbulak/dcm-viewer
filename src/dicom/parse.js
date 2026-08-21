import dicomParser from 'dicom-parser';

let instanceCounter = 0;

function parseNumberList(str) {
  if (!str) return null;
  const parts = String(str).split('\\').map((s) => parseFloat(s));
  return parts.some((v) => Number.isNaN(v)) ? null : parts;
}

// Model wrapping one parsed DICOM instance (file). Pure data + tag access — no DOM.
export class DicomImage {
  constructor(byteArray, name) {
    this.name = name || 'unnamed';
    this.byteArray = byteArray;
    this.dataSet = dicomParser.parseDicom(byteArray);
    const ds = this.dataSet;

    this.transferSyntax = (ds.string('x00020010') || '1.2.840.10008.1.2').trim();
    this.sopInstanceUID = ds.string('x00080018') || null;
    this.uid = this.sopInstanceUID || `${this.name}#${instanceCounter++}`;

    this.rows = ds.uint16('x00280010') || 0;
    this.columns = ds.uint16('x00280011') || 0;
    this.samplesPerPixel = ds.uint16('x00280002') || 1;
    this.photometric = (ds.string('x00280004') || 'MONOCHROME2').trim().toUpperCase();
    this.planarConfiguration = ds.uint16('x00280006') || 0;
    this.bitsAllocated = ds.uint16('x00280100') || 8;
    this.bitsStored = ds.uint16('x00280101') || this.bitsAllocated;
    this.pixelRepresentation = ds.uint16('x00280103') || 0;
    this.numberOfFrames = parseInt(ds.intString('x00280008'), 10) || 1;

    const slope = ds.floatString('x00281053');
    const intercept = ds.floatString('x00281052');
    this.rescaleSlope = Number.isFinite(slope) ? slope : 1;
    this.rescaleIntercept = Number.isFinite(intercept) ? intercept : 0;

    const wc = ds.floatString('x00281050', 0);
    const ww = ds.floatString('x00281051', 0);
    this.windowCenter = Number.isFinite(wc) ? wc : null;
    this.windowWidth = Number.isFinite(ww) && ww > 0 ? ww : null;

    this.modality = (ds.string('x00080060') || '').trim();
    this.patientName = (ds.string('x00100010') || '').replace(/\^/g, ' ').trim();
    this.patientId = (ds.string('x00100020') || '').trim();
    this.studyDescription = (ds.string('x00081030') || '').trim();
    this.seriesDescription = (ds.string('x0008103e') || '').trim();
    this.studyInstanceUID = ds.string('x0020000d') || null;
    this.seriesInstanceUID = ds.string('x0020000e') || null;
    this.seriesNumber = parseInt(ds.intString('x00200011'), 10);
    this.instanceNumber = parseInt(ds.intString('x00200013'), 10);
    this.sliceLocation = ds.floatString('x00201041');
    this.sliceThickness = ds.floatString('x00180050');
    this.pixelSpacing = parseNumberList(ds.string('x00280030'));
    this.imagePosition = parseNumberList(ds.string('x00200032'));
    this.imageOrientation = parseNumberList(ds.string('x00200037'));

    const frameTime = ds.floatString('x00181063');
    this.frameTimeMs = Number.isFinite(frameTime) && frameTime > 0 ? frameTime : null;
    const fps = parseInt(ds.intString('x00082144'), 10);
    this.recommendedFps = Number.isFinite(fps) && fps > 0 ? fps : null;

    this.pixelDataElement = ds.elements.x7fe00010 || null;
    this.hasPixelData = !!(this.pixelDataElement && this.rows > 0 && this.columns > 0);
  }

  // Distance of this slice along the stack normal, for spatial sorting. Null when
  // the file has no usable position/orientation.
  get stackPosition() {
    const p = this.imagePosition;
    const o = this.imageOrientation;
    if (!p || p.length < 3 || !o || o.length < 6) return null;
    const nx = o[1] * o[5] - o[2] * o[4];
    const ny = o[2] * o[3] - o[0] * o[5];
    const nz = o[0] * o[4] - o[1] * o[3];
    return p[0] * nx + p[1] * ny + p[2] * nz;
  }
}

export function sortImagesForStack(images) {
  const positions = images.map((img) => img.stackPosition);
  const usePosition = images.length > 1 && positions.every((p) => p !== null);
  return [...images].sort((a, b) => {
    if (usePosition) return a.stackPosition - b.stackPosition;
    const ai = Number.isFinite(a.instanceNumber) ? a.instanceNumber : Infinity;
    const bi = Number.isFinite(b.instanceNumber) ? b.instanceNumber : Infinity;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
}
