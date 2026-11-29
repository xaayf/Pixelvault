// Aturan unggah vektor Adobe Stock: ukuran artboard, ukuran file, nama file + CSV metadata.
// Sumber: helpx.adobe.com (technical requirements for vector submissions): artboard 15-65 MP, file maks 45 MB, format AI/EPS/SVG.
// Artboard kecil dijual sebagai PNG/JPEG resolusi rendah, jadi keluaran dibuat ~16 MP (vektor diperbesar tanpa turun kualitas).

export const ADOBE = { minMP: 15, maxMP: 65, targetMP: 16, maxBytes: 45 * 1024 * 1024, category: 8 };

const ROOT_RE = /<svg\b[^>]*>/i;
const num = (v) => (v == null ? NaN : parseFloat(v));
const getAttr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? m[2] ?? m[3] : null;
};
const setAttr = (tag, name, value) => {
  const re = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*')`, 'i');
  return re.test(tag) ? tag.replace(re, ` ${name}="${value}"`) : tag.replace(/^<svg\b/i, `<svg ${name}="${value}"`);
};

// Ukuran artboard (px) dari atribut width/height; bila tidak ada, pakai viewBox. Satuan selain px dianggap px.
export function artboardOf(svg) {
  const root = (svg.match(ROOT_RE) || [''])[0];
  if (!root) return null;
  const vb = (getAttr(root, 'viewBox') || '').trim().split(/[\s,]+/).map(Number);
  let w = num(getAttr(root, 'width')), h = num(getAttr(root, 'height'));
  const hasVb = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
  if (!(w > 0 && h > 0) || /%/.test(getAttr(root, 'width') || '')) {
    if (!hasVb) return null;
    [w, h] = [vb[2], vb[3]];
  }
  return { w: Math.round(w), h: Math.round(h), mp: (w * h) / 1e6, vb: hasVb ? vb : null };
}

// Lebar/tinggi untuk luas targetMP dengan rasio W:H
export function sizeForMP(W, H, mp = ADOBE.targetMP) {
  const s = Math.sqrt((mp * 1e6) / (W * H));
  return { w: Math.round(W * s), h: Math.round(H * s) };
}

// Ubah width/height akar SVG ke ~targetMP. viewBox tetap (atau dibuat dari ukuran lama bila belum ada), isi tidak disentuh.
export function fitArtboard(svg, mp = ADOBE.targetMP) {
  const root = (svg.match(ROOT_RE) || [''])[0];
  const ab = artboardOf(svg);
  if (!root || !ab) return svg;
  let tag = root;
  let vw = ab.w, vh = ab.h;
  if (ab.vb) { vw = ab.vb[2]; vh = ab.vb[3]; } else tag = setAttr(tag, 'viewBox', `0 0 ${ab.w} ${ab.h}`);
  const { w, h } = sizeForMP(vw, vh, mp);
  tag = setAttr(setAttr(tag, 'width', w), 'height', h);
  return svg.replace(root, tag);
}

const byteLen = (s) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length);

// Butir daftar periksa: artboard MP + ukuran file
export function sizeChecks(svg) {
  const ab = artboardOf(svg);
  const bytes = byteLen(svg);
  const mpOk = !!ab && ab.mp >= ADOBE.minMP && ab.mp <= ADOBE.maxMP;
  const mb = bytes / (1024 * 1024);
  return [
    {
      id: 'mp', ok: mpOk,
      label: !ab ? 'Artboard tidak terbaca' : `Artboard ${ab.w}x${ab.h} (${ab.mp.toFixed(1)} MP${mpOk ? '' : `, harus ${ADOBE.minMP}-${ADOBE.maxMP} MP`})`
    },
    { id: 'size', ok: bytes <= ADOBE.maxBytes, label: `File ${mb < 0.1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${mb.toFixed(1)} MB`}${bytes <= ADOBE.maxBytes ? '' : ' (maks 45 MB)'}` }
  ];
}

// Nama file aman untuk Adobe/CSV: huruf kecil, ASCII, garis bawah
export function slug(name) {
  const s = String(name || '')
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'trace';
}
export const objName = (base, index) => `${slug(base)}_${String(index).padStart(2, '0')}.svg`;
export const setName = (base) => `${slug(base)}_set.svg`;

// CSV metadata format sampel Adobe Stock. Judul/keyword dikosongkan untuk diisi; kategori 8 = Graphic Resources.
const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
export function metadataCsv(filenames, category = ADOBE.category) {
  const rows = [['Filename', 'Title', 'Keywords', 'Category', 'Releases'], ...filenames.map((f) => [f, '', '', category, ''])];
  return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';
}
