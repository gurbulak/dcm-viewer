import { TAG_NAMES } from '../dicom/dict.js';

function formatTag(tag) {
  return `(${tag.slice(1, 5)},${tag.slice(5, 9)})`.toUpperCase();
}

function isMostlyPrintable(str) {
  if (!str) return true;
  let printable = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if ((c >= 32 && c < 127) || c === 9) printable++;
  }
  return printable / str.length > 0.9;
}

function numericValues(ds, tag, el, reader, size) {
  const count = Math.floor(el.length / size);
  const shown = Math.min(count, 12);
  const parts = [];
  for (let i = 0; i < shown; i++) parts.push(String(ds[reader](tag, i)));
  if (count > shown) parts.push(`… (${count} values)`);
  return parts.join('\\');
}

function elementValue(ds, tag, el) {
  if (el.length === 0) return '';
  const vr = el.vr;
  try {
    if (vr === 'US') return numericValues(ds, tag, el, 'uint16', 2);
    if (vr === 'SS') return numericValues(ds, tag, el, 'int16', 2);
    if (vr === 'UL') return numericValues(ds, tag, el, 'uint32', 4);
    if (vr === 'SL') return numericValues(ds, tag, el, 'int32', 4);
    if (vr === 'FL') return numericValues(ds, tag, el, 'float', 4);
    if (vr === 'FD') return numericValues(ds, tag, el, 'double', 8);
    if (vr === 'AT') {
      const g = ds.uint16(tag, 0).toString(16).padStart(4, '0');
      const e = ds.uint16(tag, 1).toString(16).padStart(4, '0');
      return `(${g},${e})`;
    }
    if (vr === 'OB' || vr === 'OW' || vr === 'OF' || vr === 'UN' || el.length > 256) {
      return `<binary · ${el.length.toLocaleString()} bytes>`;
    }
    const str = ds.string(tag);
    if (str !== undefined && isMostlyPrintable(str)) return str;
    return `<binary · ${el.length.toLocaleString()} bytes>`;
  } catch {
    return `<unreadable · ${el.length} bytes>`;
  }
}

function collectRows(ds, depth, rows) {
  const tags = Object.keys(ds.elements).sort();
  for (const tag of tags) {
    const el = ds.elements[tag];
    const group = tag.slice(1, 5);
    const isPrivate = parseInt(group, 16) % 2 === 1;
    const name = TAG_NAMES[tag] || (isPrivate ? 'Private' : 'Unknown');
    if (el.items) {
      rows.push({ depth, tag: formatTag(tag), name, value: `Sequence · ${el.items.length} item(s)`, sq: true });
      if (depth < 4) {
        el.items.forEach((item, i) => {
          rows.push({ depth: depth + 1, tag: '', name: `Item ${i + 1}`, value: '', sq: true });
          if (item.dataSet) collectRows(item.dataSet, depth + 2, rows);
        });
      }
    } else {
      const vr = el.vr ? ` ${el.vr}` : '';
      rows.push({ depth, tag: formatTag(tag) + vr, name, value: elementValue(ds, tag, el) });
    }
  }
}

export function renderMetadata(container, image, filterText) {
  container.textContent = '';
  if (!image) {
    container.innerHTML = '<div class="meta-row"><span class="meta-val">No image selected.</span></div>';
    return;
  }
  const rows = [];
  collectRows(image.dataSet, 0, rows);
  const filter = (filterText || '').trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let shown = 0;
  for (const row of rows) {
    if (filter) {
      const hay = `${row.tag} ${row.name} ${row.value}`.toLowerCase();
      if (!hay.includes(filter)) continue;
    }
    const div = document.createElement('div');
    div.className = 'meta-row' + (row.sq ? ' sq-item' : '');
    div.style.paddingLeft = `${10 + row.depth * 14}px`;

    const tagSpan = document.createElement('span');
    tagSpan.className = 'meta-tag';
    tagSpan.textContent = row.tag;
    const nameSpan = document.createElement('span');
    nameSpan.className = 'meta-name';
    nameSpan.textContent = row.name;
    nameSpan.title = row.name;
    const valSpan = document.createElement('span');
    valSpan.className = 'meta-val';
    valSpan.textContent = row.value;

    div.append(tagSpan, nameSpan, valSpan);
    frag.appendChild(div);
    shown++;
    if (shown > 3000) break;
  }
  if (shown === 0) {
    frag.appendChild(Object.assign(document.createElement('div'), {
      className: 'meta-row',
      textContent: 'No tags match the filter.',
    }));
  }
  container.appendChild(frag);
}
