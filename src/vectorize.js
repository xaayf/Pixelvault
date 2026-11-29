// Auto-Trace: raster datar (stiker / ilustrasi flat, latar polos atau bergradasi lembut) -> SVG warna solid.
// Alur: deteksi latar+bayangan dari warna tepi -> pisah objek -> palet warna (Lab) -> kuantisasi + haluskan
// -> trace per objek -> susun SVG per objek dan SVG gabungan dalam kanvas rasio tertentu.
// Murni JS tanpa DOM supaya bisa jalan di Web Worker dan diuji di Node.
import ImageTracer from 'imagetracerjs';
import { marchContours, fitLoop, curvesToPath, polyArea } from './curves.js';
import { ADOBE } from './adobe.js';

export const DETAIL_LEVELS = {
  rendah: { label: 'Rendah (paling ringan)', ltres: 2, qtres: 2, pathomit: 30 },
  sedang: { label: 'Sedang', ltres: 1, qtres: 1, pathomit: 14 },
  tinggi: { label: 'Tinggi (banyak titik)', ltres: 0.5, qtres: 0.5, pathomit: 6 }
};

export const RATIOS = {
  asli: { label: 'Asli (rapat ke objek)', value: 0 },
  '1:1': { label: '1:1', value: 1 },
  '3:2': { label: '3:2', value: 3 / 2 },
  '16:9': { label: '16:9', value: 16 / 9 }
};

// Batas peringatan. Adobe tidak mempublikasikan angka pasti; ini asumsi awal dan bisa diubah dari UI.
// Kehalusan kurva: toleransi pencocokan Bezier (px sumber) dan sigma blur kontur (px sumber).
export const SMOOTHNESS = {
  detail: { label: 'Detail (ikuti tepi asli)', tol: 0.8, blur: 0.5 },
  // Seimbang dulu tol 1.4 / blur 1.2: blur sebesar itu menutup mata/titik 3 px dan menyatukan garis 2 px pada ilustrasi
  // kecil (panel ~370 px). Batas warna sudah sub-piksel dari refineLabels, jadi blur kecil cukup untuk membuang tangga.
  seimbang: { label: 'Seimbang (disarankan)', tol: 1.1, blur: 0.75 },
  halus: { label: 'Sangat halus (node paling sedikit)', tol: 1.8, blur: 1.3 },
  tangga: { label: 'Mode lama (garis tangga piksel)', tol: 0, blur: 0 }
};

export const DEFAULT_LIMITS = { maxNodes: 20000, maxColors: 16 };
// Ambang gabung warna palet (deltaE Lab). 8 masih menyisakan 3 corak emas yang tepinya bergerigi pada gradasi; 10-12 bersih.
const MERGE_DE = 10;

// ---------- warna ----------
const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
function rgb2lab(r, g, b, out) {
  const R = LIN[r], G = LIN[g], B = LIN[b];
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
  const z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883;
  const fx = fLab(x), fy = fLab(y), fz = fLab(z);
  out[0] = 116 * fy - 16;
  out[1] = 500 * (fx - fy);
  out[2] = 200 * (fy - fz);
}
const toLab = (c) => { const o = [0, 0, 0]; rgb2lab(Math.round(c[0]), Math.round(c[1]), Math.round(c[2]), o); return o; };
function lab2rgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const x = inv(fx) * 0.95047, y = inv(fy), z = inv(fz) * 1.08883;
  const R = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const G = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const B = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  const gam = (c) => Math.max(0, Math.min(255, Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(0, c) ** (1 / 2.4) - 0.055))));
  return [gam(R), gam(G), gam(B)];
}

// ---------- latar + bayangan ----------
// Latar = piksel yang tersambung ke tepi gambar dan "mirip warna tepi": kroma rendah (tidak lebih berwarna dari tepi
// + toleransi) dan tidak lebih gelap dari tepi lebih dari toleransi bayangan. Dengan begitu latar krem/abu bergradasi
// (vignette) dan bayangan lembut ikut terbuang, sedangkan tepi stiker yang berwarna (krem kemerahan) dan garis tepi
// gelap tetap tinggal. Tidak mengasumsikan latar putih murni.
export function detectBackground(imgd, { tol = 8, shadow = true, holes = false } = {}) {
  const { width: w, height: h, data } = imgd;
  const chromaOf = (i) => Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
  const lumOf = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  const cs = [], ls = [], rs = [], gs = [], bs = [];
  const sample = (x, y) => { const i = (y * w + x) * 4; if (data[i + 3] > 0) { cs.push(chromaOf(i)); ls.push(lumOf(i)); rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]); } };
  for (let x = 0; x < w; x++) { sample(x, 0); sample(x, h - 1); }
  for (let y = 0; y < h; y++) { sample(0, y); sample(w - 1, y); }
  const mask = new Uint8Array(w * h);
  if (cs.length === 0) return { mask, ratio: 0, info: null };
  cs.sort((a, b) => a - b); ls.sort((a, b) => a - b);
  const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];
  const chromaThr = pct(cs, 0.95) + tol;
  // Lompatan langsung dari warna tepi hanya boleh sedikit lebih gelap. Bayangan yang lebih gelap tetap terbuang lewat
  // jalur gradasi lembut di bawah (perubahan kecil per piksel), sedangkan bidang abu terang bertepi tajam (trotoar di ujung
  // panel ilustrasi) tidak ikut terbuang. Dulu -30, yang memakan trotoar abu muda (lum ~222) pada panel tanpa garis tepi.
  const lumThr = pct(ls, 0.05) - (shadow ? 14 : 6);
  // Batas atas kecerahan: pada latar gelap (navy) teks/kartu putih juga berkroma rendah, dan tanpa batas ini ikut dianggap
  // latar lalu hilang. Pada latar putih p95 ~255 jadi batas ini tidak berpengaruh.
  const lumHi = pct(ls, 0.95) + tol + 6;
  const isBg = (p) => {
    const i = p * 4;
    if (data[i + 3] === 0) return true;
    const l = lumOf(i);
    return chromaOf(i) <= chromaThr && l >= lumThr && l <= lumHi;
  };
  // Bayangan lembut: boleh dilewati kalau perubahannya per piksel sangat kecil (gradasi mulus), selama tidak terlalu gelap
  // dan tidak terlalu berwarna. Tepi tajam (batas stiker) menghentikan aliran.
  const chromaFloor = Math.max(chromaThr, 60);
  const lumFloor = Math.max(60, lumThr - 110);
  // Bayangan = warna latar yang digelapkan (perkalian), jadi rasio piksel/latar per kanal hampir sama. Bidang abu/krem
  // milik ilustrasi (trotoar merah muda keabuan, ubin) rasionya tidak rata dan tidak boleh ikut terbuang walau datar.
  const mid = (a) => { const t = a.slice().sort((u, v) => u - v); return Math.max(1, t[t.length >> 1]); };
  const bgR = mid(rs), bgG = mid(gs), bgB = mid(bs);
  const tintOk = (i) => {
    const a = data[i] / bgR, b = data[i + 1] / bgG, c = data[i + 2] / bgB;
    return Math.max(a, b, c) - Math.min(a, b, c) <= 0.03;
  };
  const soft = (q, from) => {
    const i = q * 4, j = from * 4;
    const dd = Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
    return dd <= 36 && chromaOf(i) <= chromaFloor && lumOf(i) >= lumFloor && tintOk(i);
  };
  const stack = new Int32Array(w * h);
  let sp = 0;
  const push = (x, y, from) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const p = y * w + x;
    if (mask[p]) return;
    if (!(isBg(p) || (shadow && from >= 0 && soft(p, from)))) return;
    mask[p] = 1;
    stack[sp++] = p;
  };
  for (let x = 0; x < w; x++) { push(x, 0, -1); push(x, h - 1, -1); }
  for (let y = 0; y < h; y++) { push(0, y, -1); push(w - 1, y, -1); }
  let n = 0;
  while (sp > 0) {
    const p = stack[--sp];
    n++;
    const x = p % w, y = (p / w) | 0;
    push(x + 1, y, p); push(x - 1, y, p); push(x, y + 1, p); push(x, y - 1, p);
  }
  // Lubang sewarna latar yang tertutup objek (segitiga di dalam huruf A, kartu kosong di dalam bingkai) ikut dibuang bila
  // diminta. Hanya komponen yang cukup besar, supaya bintik kecil sewarna latar di dalam gambar tidak berlubang.
  // Tinta di atas kertas: bidang sewarna latar yang dikelilingi bidang terang netral (kartu/kertas) yang jauh lebih luas
  // (>= 20x) adalah tulisan atau gambar gelap di atas kartu, bukan lubang. Lubang huruf (counter) dikelilingi goresan
  // tipis yang luasnya hanya beberapa kali lubangnya, jadi tetap dibuang.
  const paper = (i) => chromaOf(i) < 40 && lumOf(i) > 170;
  const stamp = new Int32Array(w * h);
  const pstack = new Int32Array(w * h);
  let stampId = 0;
  const onPaper = (comp) => {
    stampId++;
    const inComp = stampId * 2, inPaper = stampId * 2 + 1;
    for (const p of comp) stamp[p] = inComp;
    let ring = 0, light = 0, top = 0;
    for (const p of comp) {
      const x = p % w, y = (p / w) | 0;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) {
        if (q < 0 || stamp[q] === inComp || stamp[q] === inPaper) continue;
        // lewati 2 px antialias ke arah luar
        const qx = q % w, qy = (q / w) | 0, dx = qx - x, dy = qy - y;
        let r = q;
        for (let k = 0; k < 2; k++) { const rx = (r % w) + dx, ry = ((r / w) | 0) + dy; if (rx < 0 || ry < 0 || rx >= w || ry >= h) break; r = ry * w + rx; }
        ring++;
        if (paper(r * 4) && stamp[r] !== inPaper) { light++; stamp[r] = inPaper; pstack[top++] = r; }
        else if (paper(r * 4)) light++;
      }
    }
    if (!ring || light < 0.6 * ring) return false;
    const need = comp.length * 20;
    let area = top;
    while (top > 0 && area < need) {
      const p = pstack[--top];
      const x = p % w, y = (p / w) | 0;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) if (q >= 0 && stamp[q] !== inPaper && stamp[q] !== inComp && paper(q * 4)) { stamp[q] = inPaper; pstack[top++] = q; area++; }
    }
    return area >= need;
  };
  if (holes) {
    const minHole = Math.max(30, w * h * 0.00002);
    const seen = new Uint8Array(w * h);
    const comp = [];
    for (let s0 = 0; s0 < w * h; s0++) {
      if (mask[s0] || seen[s0] || !isBg(s0)) continue;
      comp.length = 0;
      let top = 0;
      stack[top++] = s0; seen[s0] = 1;
      while (top > 0) {
        const p = stack[--top];
        comp.push(p);
        const x = p % w, y = (p / w) | 0;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (const q of nb) if (q >= 0 && !seen[q] && !mask[q] && isBg(q)) { seen[q] = 1; stack[top++] = q; }
      }
      if (comp.length < minHole) continue;
      if (onPaper(comp)) continue;
      for (const p of comp) mask[p] = 1;
      n += comp.length;
    }
  }
  const bgLum = ls[ls.length >> 1];
  return { mask, ratio: n / (w * h), info: { chromaThr: +chromaThr.toFixed(1), lumThr: +lumThr.toFixed(1), bgLum: +bgLum.toFixed(1) } };
}

// ---------- pisah objek ----------
// Komponen terhubung dari piksel non-latar (setelah dilasi kecil agar celah sempit tidak memecah satu objek).
// Ilustrasi putih tanpa garis tepi (badan laptop, kartu, cangkir) bersambung ke latar putih lewat celah sempit, jadi
// banjir latar menelannya. Mask objek ditutup (dilasi lalu erosi radius r) supaya celah <= 2r tersegel; bidang latar yang
// kemudian tidak terjangkau dari tepi gambar dikembalikan jadi isi objek. Pita segelnya sendiri tetap latar (tidak ada baji
// putih baru di lekukan luar objek). Mengubah bg.mask di tempat; mengembalikan jumlah piksel yang dikembalikan.
function dilateSq(src, w, h, r) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let last = -1e9;
    for (let x = 0; x < w; x++) { if (src[row + x]) last = x; if (x - last <= r) tmp[row + x] = 1; }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (src[row + x]) last = x; if (last - x <= r) tmp[row + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) last = y; if (y - last <= r) out[y * w + x] = 1; }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) last = y; if (last - y <= r) out[y * w + x] = 1; }
  }
  return out;
}
export function sealGaps(bgMask, w, h, r) {
  const n = w * h;
  const fg = new Uint8Array(n);
  for (let p = 0; p < n; p++) fg[p] = bgMask[p] ? 0 : 1;
  const dil = dilateSq(fg, w, h, r);
  const inv = new Uint8Array(n);
  for (let p = 0; p < n; p++) inv[p] = dil[p] ? 0 : 1;
  const ero = dilateSq(inv, w, h, r); // erosi dil = dilasi komplemennya
  // closed = dil & !ero. Banjir dari tepi gambar melalui piksel yang bukan closed.
  const out = new Uint8Array(n), stack = new Int32Array(n);
  let sp = 0;
  const push = (p) => { if (!out[p] && !(dil[p] && !ero[p])) { out[p] = 1; stack[sp++] = p; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp > 0) {
    const p = stack[--sp], x = p % w;
    if (x > 0) push(p - 1); if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w); if (p < n - w) push(p + w);
  }
  let added = 0;
  for (let p = 0; p < n; p++) if (bgMask[p] && !out[p] && !(dil[p] && !ero[p])) { bgMask[p] = 0; added++; }
  return added;
}

// Ketukan pengguna: tiap titik (pecahan lebar/tinggi) membalik status satu bidang (objek -> latar hanya untuk bidang
// sewarna latar). Bidang = piksel tersambung yang
// statusnya sama dengan titik itu (objek/latar) dan warnanya dekat dengan warna titik (jumlah selisih RGB <= 60), jadi
// banjir berhenti di garis tepi. Bidang yang menyentuh tepi gambar atau > 25% gambar dibatalkan (mis. ketukan di latar
// luar yang akan menjadikan seluruh latar objek). Mengembalikan jumlah bidang yang benar-benar dibalik.
export function applySeeds(imgd, mask, seeds) {
  const { width: w, height: h, data } = imgd;
  const n = w * h, stack = new Int32Array(n), mark = new Uint8Array(n);
  // warna latar rata-rata (sampel jarang): ketukan hanya boleh membuang bidang yang warnanya mirip latar. Ketukan meleset
  // ke garis tepi gelap tidak boleh menghapus seluruh garis yang tersambung.
  const bgc = [0, 0, 0];
  let bn = 0;
  for (let p = 0; p < n; p += 7) if (mask[p]) { bgc[0] += data[p * 4]; bgc[1] += data[p * 4 + 1]; bgc[2] += data[p * 4 + 2]; bn++; }
  if (bn) { bgc[0] /= bn; bgc[1] /= bn; bgc[2] /= bn; }
  let done = 0;
  const nearBg = (q) => bn && Math.abs(data[q * 4] - bgc[0]) + Math.abs(data[q * 4 + 1] - bgc[1]) + Math.abs(data[q * 4 + 2] - bgc[2]) <= 60;
  for (const [fx, fy, fr = 0] of seeds || []) {
    let sx = Math.max(0, Math.min(w - 1, Math.round(fx * w))), sy = Math.max(0, Math.min(h - 1, Math.round(fy * h)));
    // Ketukan jari meleset beberapa piksel: bila titiknya jatuh di objek yang tidak sewarna latar (garis/roda), cari piksel
    // objek sewarna latar terdekat dalam radius r (pecahan sisi panjang, dari ukuran ujung jari di layar). Sela kecil di
    // antara dua roda jadi bisa kena tanpa harus tepat.
    const R = Math.round(fr * Math.max(w, h));
    if (R > 0 && !mask[sy * w + sx] && !nearBg(sy * w + sx)) {
      let best = -1, bd = Infinity;
      for (let dy = -R; dy <= R; dy++) {
        const yy = sy + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -R; dx <= R; dx++) {
          const xx = sx + dx, d = dx * dx + dy * dy;
          if (xx < 0 || xx >= w || d > R * R || d >= bd) continue;
          const q = yy * w + xx;
          if (!mask[q] && nearBg(q)) { bd = d; best = q; }
        }
      }
      if (best >= 0) { sx = best % w; sy = (best / w) | 0; }
    }
    const s0 = sy * w + sx, st = mask[s0];
    const r0 = data[s0 * 4], g0 = data[s0 * 4 + 1], b0 = data[s0 * 4 + 2];
    if (!st && !nearBg(s0)) continue;
    const mem = [];
    let sp = 0, border = false;
    mark[s0] = 1; stack[sp++] = s0;
    while (sp > 0 && mem.length <= n * 0.25) {
      const p = stack[--sp];
      mem.push(p);
      const x = p % w, y = (p / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
        if (q < 0 || mark[q] || mask[q] !== st) continue;
        const i = q * 4;
        if (Math.abs(data[i] - r0) + Math.abs(data[i + 1] - g0) + Math.abs(data[i + 2] - b0) > 60) continue;
        mark[q] = 1; stack[sp++] = q;
      }
    }
    while (sp > 0) mark[stack[--sp]] = 0;
    for (const p of mem) mark[p] = 0;
    if (border || mem.length > n * 0.25) continue;
    for (const p of mem) mask[p] = st ? 0 : 1;
    done++;
  }
  return done;
}

export function separateObjects(bgMask, w, h, { minRel = 0.002, minAbs = 40, dilate = 0, group = true } = {}) {
  const r = dilate > 0 ? Math.round(dilate) : Math.max(1, Math.round(Math.max(w, h) / 350));
  const fg = new Uint8Array(w * h);
  for (let p = 0; p < fg.length; p++) fg[p] = bgMask[p] ? 0 : 1;
  // dilasi persegi radius r (dua lintasan terpisah)
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let last = -1e9;
    const row = y * w;
    for (let x = 0; x < w; x++) { if (fg[row + x]) last = x; if (x - last <= r) tmp[row + x] = 1; }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (fg[row + x]) last = x; if (last - x <= r) tmp[row + x] = 1; }
  }
  const dil = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) last = y; if (y - last <= r) dil[y * w + x] = 1; }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) last = y; if (last - y <= r) dil[y * w + x] = 1; }
  }
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const comps = [];
  for (let s = 0; s < dil.length; s++) {
    if (!dil[s] || labels[s]) continue;
    const id = comps.length + 1;
    let sp = 0;
    stack[sp++] = s; labels[s] = id;
    const c = { id, area: 0, x0: w, y0: h, x1: -1, y1: -1 };
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w, y = (p / w) | 0;
      if (fg[p]) {
        c.area++;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x;
        if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      }
      if (x > 0 && dil[p - 1] && !labels[p - 1]) { labels[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && dil[p + 1] && !labels[p + 1]) { labels[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && dil[p - w] && !labels[p - w]) { labels[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && dil[p + w] && !labels[p + w]) { labels[p + w] = id; stack[sp++] = p + w; }
    }
    comps.push(c);
  }
  if (group) groupFragments(comps);
  const maxArea = comps.reduce((m, c) => Math.max(m, c.area), 0);
  const keep = comps.filter((c) => c.area >= Math.max(minAbs, minRel * maxArea));
  // urut per baris (objek yang rentang vertikalnya bertumpang tindih = satu baris), lalu kiri->kanan dalam baris.
  // Dulu murni kiri->kanan, jadi grid 2x5 bernomor zig-zag (atas-kiri 1, bawah-kiri 2, ...).
  keep.sort((a, b) => a.y0 - b.y0);
  const rows = [];
  for (const c of keep) {
    const row = rows.find((r) => Math.min(r.y1, c.y1) - Math.max(r.y0, c.y0) > 0.5 * Math.min(r.y1 - r.y0, c.y1 - c.y0));
    if (row) { row.items.push(c); row.y0 = Math.min(row.y0, c.y0); row.y1 = Math.max(row.y1, c.y1); } else rows.push({ y0: c.y0, y1: c.y1, items: [c] });
  }
  keep.length = 0;
  rows.forEach((r) => { r.items.sort((a, b) => a.x0 + a.x1 - b.x0 - b.x1); keep.push(...r.items); });
  const remap = new Int32Array(comps.length + (comps.merged ? comps.merged.length : 0) + 1);
  keep.forEach((c, i) => { remap[c.id] = i + 1; });
  // potongan yang digabung ke induknya memakai nomor induk
  for (const c of comps.merged || []) remap[c.id] = remap[c.parent.id];
  const out = new Int32Array(w * h);
  for (let p = 0; p < out.length; p++) out[p] = fg[p] ? remap[labels[p]] : 0;
  return { labels: out, objects: keep.map((c, i) => ({ index: i + 1, area: c.area, x: c.x0, y: c.y0, w: c.x1 - c.x0 + 1, h: c.y1 - c.y0 + 1 })) };
}

// Ilustrasi tanpa garis tepi di latar putih (ikon gradien lembut) pecah jadi potongan karena bagian putihnya ikut terbuang
// sebagai latar: kartu dasbor terpisah dari laptop, batang grafik dari roket, matahari dari panel surya. Potongan yang
// kotaknya banyak menimpa kotak objek yang lebih besar (>= 25% kotaknya sendiri, induk lebih luas) digabung ke induk itu.
// Objek bersebelahan di grid (kotak tidak bertumpang tindih) tidak tersentuh.
function groupFragments(comps) {
  const root = (c) => { while (c.parent) c = c.parent; return c; };
  const ov = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  const bx = (c) => (c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1);
  for (let changed = true; changed;) {
    changed = false;
    const live = comps.filter((c) => !c.parent && c.area > 0).sort((a, b) => a.area - b.area);
    for (const sm of live) {
      if (sm.parent) continue;
      let best = null, bo = 0;
      for (const big of live) {
        if (big === sm || big.parent || big.area < sm.area) continue;
        const o = ov(sm, big);
        if (o >= 0.25 * bx(sm) && o > bo) { bo = o; best = big; }
      }
      if (!best) continue;
      sm.parent = best;
      best.area += sm.area;
      best.x0 = Math.min(best.x0, sm.x0); best.y0 = Math.min(best.y0, sm.y0);
      best.x1 = Math.max(best.x1, sm.x1); best.y1 = Math.max(best.y1, sm.y1);
      changed = true;
    }
  }
  for (let i = comps.length - 1; i >= 0; i--) if (comps[i].parent) { comps[i].parent = root(comps[i]); }
  const merged = comps.filter((c) => c.parent);
  for (const c of merged) comps.splice(comps.indexOf(c), 1);
  comps.merged = merged;
}

// ---------- palet (Lab, seimbang terhadap luas) ----------
// Histogram Lab berbin -> k-means berbobot sqrt(jumlah piksel). Bobot akar mencegah warna dominan (cokelat) menelan
// warna kecil (hijau daun) yang tetap penting secara visual, tetapi bin yang sangat langka (antialias) diabaikan.
export function buildPalette(data, labels, k, flat, mergeDE = MERGE_DE) {
  const total = labels.length;
  const stride = Math.max(1, Math.floor(total / 300000));
  const bins = new Map();
  const lab = [0, 0, 0];
  let cnt = 0;
  for (let p = 0; p < total; p += stride) {
    if (!labels[p] || (flat && !flat[p])) continue;
    const i = p * 4;
    rgb2lab(data[i], data[i + 1], data[i + 2], lab);
    const key = (((lab[0] / 3) | 0) << 16) | ((((lab[1] + 128) / 3) | 0) << 8) | (((lab[2] + 128) / 3) | 0);
    let e = bins.get(key);
    if (!e) { e = { L: 0, a: 0, b: 0, n: 0 }; bins.set(key, e); }
    e.L += lab[0]; e.a += lab[1]; e.b += lab[2]; e.n++;
    cnt++;
  }
  let ents = [...bins.values()].map((e) => ({ L: e.L / e.n, a: e.a / e.n, b: e.b / e.n, n: e.n }));
  if (ents.length === 0) return [];
  const minN = cnt * 0.0003;
  const filtered = ents.filter((e) => e.n >= minN);
  if (filtered.length >= Math.min(k, ents.length)) ents = filtered;
  ents.forEach((e) => { e.w = Math.sqrt(e.n); });
  const d2 = (e, c) => (e.L - c[0]) ** 2 + (e.a - c[1]) ** 2 + (e.b - c[2]) ** 2;
  const first = ents.reduce((m, e) => (e.n > m.n ? e : m), ents[0]);
  const cents = [[first.L, first.a, first.b]];
  const dist = new Float64Array(ents.length).fill(Infinity);
  while (cents.length < Math.min(k, ents.length)) {
    const last = cents[cents.length - 1];
    let best = -1, bi = -1;
    for (let i = 0; i < ents.length; i++) {
      dist[i] = Math.min(dist[i], d2(ents[i], last));
      const sc = dist[i] * ents[i].w;
      if (sc > best) { best = sc; bi = i; }
    }
    if (best <= 0) break;
    cents.push([ents[bi].L, ents[bi].a, ents[bi].b]);
  }
  for (let it = 0; it < 14; it++) {
    const acc = cents.map(() => [0, 0, 0, 0]);
    for (const e of ents) {
      let b = 0, bd = Infinity;
      for (let c = 0; c < cents.length; c++) { const dd = d2(e, cents[c]); if (dd < bd) { bd = dd; b = c; } }
      acc[b][0] += e.L * e.w; acc[b][1] += e.a * e.w; acc[b][2] += e.b * e.w; acc[b][3] += e.w;
    }
    acc.forEach((a, c) => { if (a[3] > 0) cents[c] = [a[0] / a[3], a[1] / a[3], a[2] / a[3]]; });
  }
  // Gabung warna yang selisih persepsinya kecil (deltaE Lab < mergeDE), berbobot jumlah piksel. Gradasi emas yang terbelah
  // k-means jadi 3-4 corak dilebur kembali sehingga tidak muncul bercak; warna berbeda sungguhan (hijau muda vs tua) tetap.
  const wts = cents.map(() => 0);
  for (const e of ents) {
    let b = 0, bd = Infinity;
    for (let c = 0; c < cents.length; c++) { const dd = d2(e, cents[c]); if (dd < bd) { bd = dd; b = c; } }
    wts[b] += e.n;
  }
  let merged = cents.map((c, i) => ({ c: c.slice(), n: wts[i] })).filter((m) => m.n > 0);
  for (;;) {
    let bi = -1, bj = -1, bd = mergeDE;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const dd = Math.hypot(merged[i].c[0] - merged[j].c[0], merged[i].c[1] - merged[j].c[1], merged[i].c[2] - merged[j].c[2]);
        if (dd < bd) { bd = dd; bi = i; bj = j; }
      }
    }
    if (bi < 0) break;
    const A = merged[bi], B = merged[bj], n = A.n + B.n;
    A.c = [0, 1, 2].map((q) => (A.c[q] * A.n + B.c[q] * B.n) / n);
    A.n = n;
    merged.splice(bj, 1);
  }
  merged = merged.sort((a, b) => b.n - a.n).map((m) => m.c);
  return merged.map((c) => {
    const [r, g, b] = lab2rgb(c[0], c[1], c[2]);
    return { r, g, b, a: 255, lab: c };
  });
}

// Piksel "datar": tidak ada tetangga fg yang berbeda jauh. Piksel transisi (antialias di antara dua warna) bukan datar.
export function flatMask(data, labels, w, h, thr = 6) {
  const flat = new Uint8Array(w * h);
  const L = new Float32Array(w * h * 3);
  const o = [0, 0, 0];
  for (let p = 0; p < labels.length; p++) {
    if (!labels[p]) continue;
    const i = p * 4;
    rgb2lab(data[i], data[i + 1], data[i + 2], o);
    L[p * 3] = o[0]; L[p * 3 + 1] = o[1]; L[p * 3 + 2] = o[2];
  }
  const de = (p, q) => Math.hypot(L[p * 3] - L[q * 3], L[p * 3 + 1] - L[q * 3 + 1], L[p * 3 + 2] - L[q * 3 + 2]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!labels[p]) continue;
      let m = 0;
      if (x > 0 && labels[p - 1]) m = Math.max(m, de(p, p - 1));
      if (x < w - 1 && labels[p + 1]) m = Math.max(m, de(p, p + 1));
      if (y > 0 && labels[p - w]) m = Math.max(m, de(p, p - w));
      if (y < h - 1 && labels[p + w]) m = Math.max(m, de(p, p + w));
      flat[p] = m <= thr ? 1 : 0;
    }
  }
  return flat;
}

// Kuantisasi ke palet. Piksel datar -> warna palet terdekat (Lab). Piksel transisi -> warna datar terbanyak di sekitarnya
// (jendela 5x5), supaya garis tepi tidak punya "pita" warna perantara. Lalu filter modus 3x3 membuang sliver 1px.
function quantize(data, labels, flat, w, h, pal, passes) {
  const K = pal.length;
  const idx = new Int16Array(w * h).fill(-1);
  const lab = [0, 0, 0];
  const nearest = (p) => {
    const i = p * 4;
    rgb2lab(data[i], data[i + 1], data[i + 2], lab);
    let best = 0, bd = Infinity;
    for (let c = 0; c < K; c++) {
      const q = pal[c].lab;
      const dd = (lab[0] - q[0]) ** 2 + (lab[1] - q[1]) ** 2 + (lab[2] - q[2]) ** 2;
      if (dd < bd) { bd = dd; best = c; }
    }
    return best;
  };
  for (let p = 0; p < idx.length; p++) if (labels[p] && flat[p]) idx[p] = nearest(p);
  const cnt = new Int16Array(K);
  const nxt0 = new Int16Array(idx);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!labels[p] || flat[p]) continue;
      cnt.fill(0);
      let any = false;
      for (let dy = -3; dy <= 3; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -3; dx <= 3; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = idx[yy * w + xx];
          if (v >= 0) { cnt[v]++; any = true; }
        }
      }
      if (!any) { nxt0[p] = nearest(p); continue; }
      // Piksel peralihan = campuran dua warna datar di sekitarnya. Proyeksikan ke ruas antar-pasangan warna: pasangan dengan
      // sisa jarak terkecil menang, lalu t<0.5 -> warna pertama. Memakai "warna terdekat" biasa membuat garis tipis
      // melebar (setiap piksel campuran jatuh ke warna garis), proyeksi menjaga lebar garis sama dengan aslinya.
      const i = p * 4;
      rgb2lab(data[i], data[i + 1], data[i + 2], lab);
      const cand = [];
      for (let c = 0; c < K; c++) if (cnt[c] >= 2) cand.push(c);
      // Garis tipis (<= 3 px) tidak punya inti piksel datar, jadi warnanya tidak muncul di jendela. Warna palet terdekat
      // dengan piksel ini selalu ikut jadi kandidat supaya garis hitam tipis tidak tertelan warna isian di sebelahnya.
      const own = nearest(p);
      if (!cand.includes(own)) cand.push(own);
      let best = -1, bd = Infinity;
      for (let u = 0; u < cand.length; u++) {
        const qa = pal[cand[u]].lab;
        const d0 = (lab[0] - qa[0]) ** 2 + (lab[1] - qa[1]) ** 2 + (lab[2] - qa[2]) ** 2;
        if (d0 < bd) { bd = d0; best = cand[u]; }
        for (let v = u + 1; v < cand.length; v++) {
          const qb = pal[cand[v]].lab;
          const ex = qb[0] - qa[0], ey = qb[1] - qa[1], ez = qb[2] - qa[2];
          const len2 = ex * ex + ey * ey + ez * ez;
          if (len2 < 1) continue;
          let t = ((lab[0] - qa[0]) * ex + (lab[1] - qa[1]) * ey + (lab[2] - qa[2]) * ez) / len2;
          if (t < 0 || t > 1) continue;
          const rx = lab[0] - qa[0] - t * ex, ry = lab[1] - qa[1] - t * ey, rz = lab[2] - qa[2] - t * ez;
          const res = rx * rx + ry * ry + rz * rz;
          if (res + 1e-6 < bd * 0.6) { bd = res / 0.6; best = t < 0.5 ? cand[u] : cand[v]; }
        }
      }
      nxt0[p] = best < 0 ? nearest(p) : best;
    }
  }
  let cur = nxt0;
  for (let it = 0; it < passes; it++) {
    const nxt = new Int16Array(cur);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        const c0 = cur[p];
        if (c0 < 0) continue;
        cnt.fill(0);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const v = cur[p + dy * w + dx];
            if (v >= 0) cnt[v]++;
          }
        }
        // Hanya piksel yang nyaris sendirian (<= 2 tetangga sewarna termasuk dirinya) yang diganti: membuang bintik dan
        // gerigi 1 px tanpa mengikis garis tipis selebar 1-2 px (filter modus biasa menghapus garis 1 px).
        if (cnt[c0] > 2) continue;
        let best = c0, bc = cnt[c0];
        for (let c = 0; c < K; c++) if (cnt[c] > bc) { bc = cnt[c]; best = c; }
        nxt[p] = best;
      }
    }
    cur = nxt;
  }
  return cur;
}

// ---------- satukan corak satu warna yang bergradasi ----------
// Garis emas metalik (gelap di satu sisi, terang di sisi lain) dipecah k-means jadi 2-3 corak emas dengan selisih > MERGE_DE.
// Batas antarcorak itu berjalan di dalam garis tipis dan berkelok mengikuti gradasi, sehingga hasil trace tampak bergerigi
// dan bercuil (uji garpu art-deco). Dua warna palet disatukan bila: warnanya sekeluarga (selisih a*b* kecil, beda terang
// saja), dan batas bersamanya di gambar asli sebagian besar lembut (piksel bertetangga nyaris sama = gradasi, bukan tepi).
// Bayangan kartun (cel shading) punya batas tajam sehingga tetap terpisah.
const SHADE_AB = 8, SHADE_L = 22, SHADE_SOFT = 0.1;
export function mergeShades(data, labels, idx, w, h, pal) {
  const K = pal.length;
  if (K < 2) return { pal, idx, merged: 0 };
  const cnt = new Float64Array(K * K), soft = new Float64Array(K * K);
  const la = [0, 0, 0], lb = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, a = idx[p];
      if (a < 0 || !labels[p]) continue;
      for (const q of [x < w - 1 ? p + 1 : -1, y < h - 1 ? p + w : -1]) {
        if (q < 0) continue;
        const b = idx[q];
        if (b < 0 || b === a || !labels[q]) continue;
        const k = a < b ? a * K + b : b * K + a;
        cnt[k]++;
        const i = p * 4, j = q * 4;
        rgb2lab(data[i], data[i + 1], data[i + 2], la); rgb2lab(data[j], data[j + 1], data[j + 2], lb);
        if (Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]) < BAND_DE) soft[k]++;
      }
    }
  }
  const area = new Float64Array(K);
  for (let p = 0; p < idx.length; p++) if (idx[p] >= 0 && labels[p]) area[idx[p]]++;
  const par = Array.from({ length: K }, (_, i) => i);
  const find = (i) => { while (par[i] !== i) i = par[i] = par[par[i]]; return i; };
  const close = (a, b) => {
    const A = pal[a].lab, B = pal[b].lab;
    return Math.abs(A[0] - B[0]) <= SHADE_L && Math.hypot(A[1] - B[1], A[2] - B[2]) <= SHADE_AB;
  };
  // Pasangan diurutkan dari batas paling lembut. Gabung kelompok hanya bila SEMUA anggotanya saling dekat (bukan
  // berantai): tanpa ini abu piring -> bayangan -> cokelat tua -> garis tepi tersambung jadi satu warna (uji kalkun).
  const pairs = [];
  for (let a = 0; a < K; a++) {
    for (let b = a + 1; b < K; b++) {
      const k = a * K + b;
      if (cnt[k] < 50 || soft[k] / cnt[k] < SHADE_SOFT || !close(a, b)) continue;
      // warna nyaris tak berwarna (abu/putih/hitam): beda terang di situ biasanya memang bidang berbeda
      const A = pal[a].lab, B = pal[b].lab;
      if (Math.hypot(A[1], A[2]) < 12 && Math.hypot(B[1], B[2]) < 12) continue;
      pairs.push([a, b, soft[k] / cnt[k]]);
    }
  }
  pairs.sort((u, v) => v[2] - u[2]);
  let merged = 0;
  for (const [a, b] of pairs) {
    const ra = find(a), rb = find(b);
    if (ra === rb) continue;
    let ok = true;
    for (let x = 0; x < K && ok; x++) {
      if (find(x) !== ra) continue;
      for (let y = 0; y < K; y++) if (find(y) === rb && !close(x, y)) { ok = false; break; }
    }
    if (ok) { par[rb] = ra; merged++; }
  }
  if (!merged) return { pal, idx, merged: 0 };
  // warna baru = rata-rata Lab berbobot luas tiap anggota kelompok
  const roots = [], map = new Int16Array(K);
  for (let c = 0; c < K; c++) { const r = find(c); if (!roots.includes(r)) roots.push(r); }
  const npal = roots.map((r) => {
    const acc = [0, 0, 0]; let n = 0;
    for (let c = 0; c < K; c++) if (find(c) === r) { const wt = area[c] || 1; acc[0] += pal[c].lab[0] * wt; acc[1] += pal[c].lab[1] * wt; acc[2] += pal[c].lab[2] * wt; n += wt; }
    const L = acc.map((v) => v / n);
    const [rr, gg, bb] = lab2rgb(L[0], L[1], L[2]);
    return { r: rr, g: gg, b: bb, a: 255, lab: L, n };
  });
  for (let c = 0; c < K; c++) map[c] = roots.indexOf(find(c));
  // urutan palet tetap: warna terluas dulu (warna pertama dipakai sebagai warna dasar tumpukan)
  const order = npal.map((_, i) => i).sort((x, y) => npal[y].n - npal[x].n);
  const inv = new Int16Array(order.length);
  order.forEach((o, i) => { inv[o] = i; });
  const out = new Int16Array(idx.length);
  for (let p = 0; p < idx.length; p++) out[p] = idx[p] < 0 ? idx[p] : inv[map[idx[p]]];
  return { pal: order.map((o) => { const { n, ...c } = npal[o]; return c; }), idx: out, merged };
}

// ---------- SVG ----------
const PATH_RE = /<path\b[^>]*\/>/g;

export function analyzeSvg(svg, limits = DEFAULT_LIMITS) {
  const paths = svg.match(PATH_RE) || [];
  const fills = new Set();
  let nodes = 0;
  paths.forEach((p) => {
    const f = p.match(/fill="([^"]*)"/);
    if (f) fills.add(f[1]);
    const d = (p.match(/\bd="([^"]*)"/) || [])[1] || '';
    nodes += (d.match(/[MLQCZ]/g) || []).length;
  });
  const bytes = svg.length;
  const hasRaster = /<image\b/i.test(svg);
  // gradien linear sengaja dipakai mode isi gradien; yang dihitung efek hanya filter/mask/clip/radial/transparansi
  const hasEffects = /<(?:filter|mask|clipPath|radialGradient)\b/i.test(svg) || /(?<![-\w])opacity="(?!1")/i.test(svg);
  const gradients = (svg.match(/<linearGradient\b/g) || []).length;
  const warnings = [];
  if (hasRaster) warnings.push('Ada raster tertanam (ditolak Adobe).');
  if (hasEffects) warnings.push('Ada efek (filter/mask/transparansi).');
  if (nodes > limits.maxNodes) warnings.push(`${nodes} titik, lewat batas ${limits.maxNodes}.`);
  if (fills.size > limits.maxColors) warnings.push(`${fills.size} warna, lewat batas ${limits.maxColors}.`);
  if (paths.length === 0) warnings.push('Tidak ada path. Naikkan toleransi latar.');
  return { paths: paths.length, nodes, colors: fills.size, gradients, bytes, hasRaster, hasEffects, warnings };
}

// Kanvas keluaran: isi (union kotak objek) + margin, diperbesar ke rasio yang diminta lalu dipusatkan.
function layoutCanvas(content, ratio, marginRel) {
  const m = Math.max(content.w, content.h) * marginRel;
  const needW = content.w + 2 * m, needH = content.h + 2 * m;
  let W = needW, H = needH;
  if (ratio > 0) {
    if (needW / needH > ratio) { W = needW; H = W / ratio; } else { H = needH; W = H * ratio; }
  }
  return { W, H, offX: (W - content.w) / 2 - content.x, offY: (H - content.h) / 2 - content.y };
}

const fmt = (n) => +n.toFixed(2);
// Artboard (width/height) dibuat ~artboardMP megapiksel supaya lolos syarat Adobe 15-65 MP; artboardLong (px sisi panjang) bila diisi.
function wrapSvg(inner, W, H, artboardMP, artboardLong) {
  const s = artboardLong ? artboardLong / Math.max(W, H) : Math.sqrt((artboardMP * 1e6) / (W * H));
  return `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${Math.round(W * s)}" height="${Math.round(H * s)}" viewBox="0 0 ${fmt(W)} ${fmt(H)}">\n${inner}\n</svg>\n`;
}


// ---------- penghalusan kontur ----------
// Penyebab tepi bergerigi: label warna per piksel membentuk "tangga" 1 px yang ikut dibaca pelacak jadi ratusan segmen
// pendek. Solusi: naikkan resolusi label (nearest), buramkan indikator tiap warna (box blur 3 lintasan ~ Gaussian), lalu
// ambil argmax. Batas antar-warna jadi kontur halus dengan posisi sub-piksel, dan bisa dipasang kurva yang bersih.
function boxBlur(src, dst, W, H, r) {
  const n = 2 * r + 1;
  // horizontal: src -> dst
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let acc = src[row] * (r + 1);
    for (let k = 1; k <= r; k++) acc += src[row + Math.min(W - 1, k)];
    for (let x = 0; x < W; x++) {
      dst[row + x] = acc / n;
      acc += src[row + Math.min(W - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  // vertikal: dst -> src
  for (let x = 0; x < W; x++) {
    let acc = dst[x] * (r + 1);
    for (let k = 1; k <= r; k++) acc += dst[Math.min(H - 1, k) * W + x];
    for (let y = 0; y < H; y++) {
      src[y * W + x] = acc / n;
      acc += dst[Math.min(H - 1, y + r + 1) * W + x] - dst[Math.max(0, y - r) * W + x];
    }
  }
}

// Cincin terluar objek (<= 3 px dari latar) sering berisi piksel campuran tepi yang jatuh ke warna lain (mis. hijau tua di
// luar rim emas), yang di tumpukan lapisan tampak sebagai garis tipis di luar rim. Tiap piksel cincin diganti dengan warna
// terbanyak di antara piksel cincin di sekitarnya (jendela 9x9), sehingga cincin selalu satu warna sepanjang tepi.
function smoothOuterRing(lab, cw, ch, K) {
  const ring = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      if (lab[y * cw + x] < 0) continue;
      let edge = false;
      for (let dy = -3; dy <= 3 && !edge; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy < 0 || yy >= ch || xx < 0 || xx >= cw || lab[yy * cw + xx] < 0) { edge = true; break; }
        }
      }
      if (edge) ring[y * cw + x] = 1;
    }
  }
  const out = new Int16Array(lab);
  const cnt = new Int32Array(K);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      if (!ring[y * cw + x]) continue;
      cnt.fill(0);
      for (let dy = -4; dy <= 4; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= ch) continue;
        for (let dx = -4; dx <= 4; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= cw || !ring[yy * cw + xx]) continue;
          cnt[lab[yy * cw + xx]]++;
        }
      }
      let best = lab[y * cw + x], bc = cnt[best];
      let tot = 0;
      for (let c = 0; c < K; c++) { tot += cnt[c]; if (cnt[c] > bc) { bc = cnt[c]; best = c; } }
      // Hanya warna minoritas (< 20% cincin di sekitarnya) yang diganti: sliver antialias hilang, tapi tepi tiang abu yang
      // memang berdampingan dengan garis hitam di cincin tidak ikut dihitamkan (dulu menebalkan garis tepi).
      if (cnt[lab[y * cw + x]] < 0.2 * tot) out[y * cw + x] = best;
    }
  }
  lab.set(out);
}

// Cincin antialias luar: piksel objek yang menempel ke latar dan warnanya campuran latar + warna di dalamnya (abu di antara
// garis navy dan latar abu muda) dikuantisasi ke warna terang terdekat lalu tampak sebagai putus-putus terang di tepi garis.
// Tiap piksel cincin (2 lintasan, ke dalam) diproyeksikan ke ruas latar -> warna label tetangga; bila cocok (sisa kecil)
// t < 0,5 -> latar, selain itu -> label tetangga itu. Tepi jatuh di titik tengah antialias, garis tidak menebal.
function unmixOuter(lab, cw, ch, pal, { data, w, x0, y0 }, bgc) {
  const src = (q) => { const i = (((q / cw) | 0) + y0) * w * 4 + ((q % cw) + x0) * 4; return [data[i], data[i + 1], data[i + 2]]; };
  for (let pass = 0; pass < 2; pass++) {
    const out = new Int16Array(lab);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const p = y * cw + x, c = lab[p];
        if (c < 0) continue;
        let touch = false;
        const cand = new Set();
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= ch) { touch = touch || Math.abs(dy) === 1; continue; }
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= cw) continue;
            const v = lab[yy * cw + xx];
            if (v < 0) { if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) touch = true; } else cand.add(v);
          }
        }
        if (!touch) continue;
        const s = src(p);
        let best = null, br = 1e9;
        for (const d of cand) {
          const P = pal[d];
          const vx = P.r - bgc[0], vy = P.g - bgc[1], vz = P.b - bgc[2];
          const L2 = vx * vx + vy * vy + vz * vz;
          if (L2 < 900) continue; // warna terlalu mirip latar: tidak bisa dibedakan
          let t = ((s[0] - bgc[0]) * vx + (s[1] - bgc[1]) * vy + (s[2] - bgc[2]) * vz) / L2;
          t = Math.max(0, Math.min(1, t));
          const r = Math.hypot(bgc[0] + t * vx - s[0], bgc[1] + t * vy - s[1], bgc[2] + t * vz - s[2]);
          if (r < br) { br = r; best = { d, t }; }
        }
        if (!best || br > 40) continue; // JPEG: derau kroma di tepi bisa ~30
        out[p] = best.t < 0.5 ? -1 : (best.d === c || best.t > 0.85 ? c : best.d);
      }
    }
    lab.set(out);
  }
}

// Komponen terhubung kecil (bintik) digabung ke label tetangga yang paling banyak menyentuhnya.
// keepPal: bila diberi, bintik gelap kecil (>= 3 px) yang jauh lebih gelap daripada sekelilingnya (L turun > 35) dibiarkan.
// Itu mata/titik/alis kartun 2-4 px, bukan derau antialias (derau antialias warnanya di antara warna tetangganya).
function despeckle(lab, cw, ch, K, minArea, accept = null, keepPal = null) {
  const seen = new Uint8Array(cw * ch);
  const stack = new Int32Array(cw * ch);
  const cnt = new Int32Array(K + 1);
  for (let s = 0; s < lab.length; s++) {
    if (seen[s]) continue;
    const L = lab[s];
    let sp = 0, n = 0;
    const members = [];
    stack[sp++] = s; seen[s] = 1;
    while (sp > 0) {
      const p = stack[--sp];
      n++;
      if (n <= minArea) members.push(p);
      const x = p % cw, y = (p / cw) | 0;
      if (x > 0 && !seen[p - 1] && lab[p - 1] === L) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < cw - 1 && !seen[p + 1] && lab[p + 1] === L) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && !seen[p - cw] && lab[p - cw] === L) { seen[p - cw] = 1; stack[sp++] = p - cw; }
      if (y < ch - 1 && !seen[p + cw] && lab[p + cw] === L) { seen[p + cw] = 1; stack[sp++] = p + cw; }
    }
    if (n >= minArea || L < 0) continue;
    cnt.fill(0);
    for (const p of members) {
      const x = p % cw, y = (p / cw) | 0;
      const nb = [x > 0 ? lab[p - 1] : -1, x < cw - 1 ? lab[p + 1] : -1, y > 0 ? lab[p - cw] : -1, y < ch - 1 ? lab[p + cw] : -1];
      for (const v of nb) if (v !== L) cnt[v < 0 ? K : v]++;
    }
    let best = -2, bc = 0;
    for (let c = 0; c <= K; c++) if (cnt[c] > bc) { bc = cnt[c]; best = c === K ? -1 : c; }
    if (keepPal && best >= 0 && n >= 3 && keepPal[L].lab[0] < keepPal[best].lab[0] - 35) continue;
    if (best !== -2 && (!accept || accept(best))) for (const p of members) lab[p] = best;
  }
}

// Mesin kurva: lapisan bertumpuk. Warna diurutkan dari luas terbesar; lapisan ke-r berisi semua piksel berperingkat >= r,
// jadi lapisan bawah selalu menjulur di bawah lapisan atas (tanpa celah/seam). Tiap mask diburamkan lalu dikonturkan
// pada level 0.5 (sub-piksel) dan dicocokkan ke Bezier kubik.
// Naikkan resolusi label dengan tetangga terdekat (tanpa informasi warna sumber).
function nearestUp(lab, cw, ch, f) {
  const W = cw * f, H = ch * f;
  const up = new Int16Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = ((y / f) | 0) * cw;
    for (let x = 0; x < W; x++) up[y * W + x] = lab[sy + ((x / f) | 0)];
  }
  return up;
}

// Naikkan resolusi label dengan menentukan warna ulang di resolusi tinggi: warna sumber diinterpolasi bilinear (Lab),
// kandidat label = label empat piksel penyangga interpolasi. Satu kandidat -> itu; beberapa -> proyeksikan ke ruas antar-
// pasangan kandidat dan ambil sisi t<0.5. Hasilnya batas antarwarna jatuh tepat di titik tengah antialias (akurasi sub-piksel),
// jadi garis tipis tidak melebar dan lingkaran tidak berlekuk oleh derau label 1 piksel.
function refineLabels(lab, cw, ch, f, pal, { data, w, x0, y0, bgLab = null, local = true }) {
  const useLocal = local;
  const W = cw * f, H = ch * f;
  const L3 = new Float32Array(cw * ch * 3);
  const tmp = [0, 0, 0];
  // Latar ikut jadi kandidat (label K) bila warnanya diketahui: siluet luar lalu jatuh di titik tengah antialias
  // (sub-piksel), bukan tangga piksel topeng latar. Tanpa ini garis emas terang di latar putih tampak bergelombang.
  const K = pal.length, BG = bgLab ? K : -1;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = y * cw + x;
      if (lab[p] < 0 && !bgLab) continue;
      const i = ((y + y0) * w + (x + x0)) * 4;
      rgb2lab(data[i], data[i + 1], data[i + 2], tmp);
      L3[p * 3] = tmp[0]; L3[p * 3 + 1] = tmp[1]; L3[p * 3 + 2] = tmp[2];
    }
  }
  const up = new Int16Array(W * H);
  // Warna pembanding lokal: rata-rata piksel inti (4 tetangga selabel) label itu di jendela 7x7 sekitar titik. Garis emas
  // metalik gelap di satu sisi dan terang di sisi lain; memakai rata-rata palet menggeser batas hijau-emas mengikuti
  // gradasi sehingga tepinya berkelok. Bila tidak ada piksel inti di dekatnya, pakai warna palet / gradien.
  const lab4 = (p) => (lab[p] < 0 ? BG : lab[p]);
  const core = new Uint8Array(cw * ch);
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const p = y * cw + x, v = lab4(p);
      if (v < 0) continue;
      if (lab4(p - 1) === v && lab4(p + 1) === v && lab4(p - cw) === v && lab4(p + cw) === v) core[p] = 1;
    }
  }
  const loc = [0, 0, 0];
  const localCol = (c, cx, cy) => {
    let n = 0; loc[0] = 0; loc[1] = 0; loc[2] = 0;
    for (let yy = Math.max(1, cy - 3); yy <= Math.min(ch - 2, cy + 3); yy++) {
      for (let xx = Math.max(1, cx - 3); xx <= Math.min(cw - 2, cx + 3); xx++) {
        const p = yy * cw + xx;
        if (!core[p] || lab4(p) !== c) continue;
        loc[0] += L3[p * 3]; loc[1] += L3[p * 3 + 1]; loc[2] += L3[p * 3 + 2]; n++;
      }
    }
    if (n < 2) return null;
    loc[0] /= n; loc[1] /= n; loc[2] /= n;
    return loc;
  };
  const lc = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const colAt0 = (c, fx, fy) => (c === BG ? bgLab : pal[c].grad ? pal[c].grad.labAt(fx, fy) : pal[c].lab);
  const cand = [0, 0, 0, 0];
  const wt = [0, 0, 0, 0];
  const pidx = [0, 0, 0, 0];
  for (let y = 0; y < H; y++) {
    const fy = (y + 0.5) / f - 0.5;
    const y0i = Math.floor(fy), ty = fy - y0i;
    const nearY = Math.min(ch - 1, Math.max(0, Math.round(fy)));
    for (let x = 0; x < W; x++) {
      const fx = (x + 0.5) / f - 0.5;
      const x0i = Math.floor(fx), tx = fx - x0i;
      const nx = Math.min(cw - 1, Math.max(0, Math.round(fx)));
      const b0 = lab[nearY * cw + nx];
      if (b0 < 0 && !bgLab) { up[y * W + x] = -1; continue; }
      const base = b0 < 0 ? BG : b0;
      let nc = 0, sw = 0, L = 0, A = 0, B = 0;
      for (let q = 0; q < 4; q++) {
        const xx = Math.min(cw - 1, Math.max(0, x0i + (q & 1)));
        const yy = Math.min(ch - 1, Math.max(0, y0i + (q >> 1)));
        const p = yy * cw + xx;
        const v = lab[p] < 0 ? BG : lab[p];
        if (v < 0) continue;
        const wgt = (q & 1 ? tx : 1 - tx) * (q >> 1 ? ty : 1 - ty);
        L += L3[p * 3] * wgt; A += L3[p * 3 + 1] * wgt; B += L3[p * 3 + 2] * wgt; sw += wgt;
        let seen = false;
        for (let u = 0; u < nc; u++) if (cand[u] === v) { seen = true; break; }
        if (!seen) cand[nc++] = v;
      }
      if (nc <= 1 || sw <= 0) { const v = nc === 1 ? cand[0] : base; up[y * W + x] = v === BG ? -1 : v; continue; }
      L /= sw; A /= sw; B /= sw;
      for (let u = 0; u < nc; u++) {
        const g = useLocal && !(cand[u] !== BG && pal[cand[u]].grad) ? localCol(cand[u], nx, nearY) : null;
        const src = g || colAt0(cand[u], fx, fy);
        lc[u][0] = src[0]; lc[u][1] = src[1]; lc[u][2] = src[2];
      }
      const colAt = (cu) => lc[cu];
      let best = base, bd = Infinity;
      for (let u = 0; u < nc; u++) {
        const qa = colAt(u);
        const d0 = (L - qa[0]) ** 2 + (A - qa[1]) ** 2 + (B - qa[2]) ** 2;
        if (d0 < bd) { bd = d0; best = cand[u]; }
      }
      for (let u = 0; u < nc; u++) {
        const qa = colAt(u);
        for (let v = u + 1; v < nc; v++) {
          const qb = colAt(v);
          const ex = qb[0] - qa[0], ey = qb[1] - qa[1], ez = qb[2] - qa[2];
          const len2 = ex * ex + ey * ey + ez * ez;
          if (len2 < 1) continue;
          const t = ((L - qa[0]) * ex + (A - qa[1]) * ey + (B - qa[2]) * ez) / len2;
          if (t < 0 || t > 1) continue;
          const rx = L - qa[0] - t * ex, ry = A - qa[1] - t * ey, rz = B - qa[2] - t * ez;
          const res = rx * rx + ry * ry + rz * rz;
          if (res + 1e-6 < bd * 0.6) { bd = res / 0.6; best = t < 0.5 ? cand[u] : cand[v]; }
        }
      }
      up[y * W + x] = best === BG ? -1 : best;
    }
  }
  return up;
}

// ---------- pembersihan artefak (setelah kuantisasi, sebelum kontur) ----------
// Komponen terhubung (4-arah) satu label. cb(members, label) untuk tiap komponen.
function eachComponent(lab, cw, ch, cb) {
  const seen = new Uint8Array(cw * ch);
  const stack = new Int32Array(cw * ch);
  for (let s = 0; s < lab.length; s++) {
    if (seen[s] || lab[s] < 0) continue;
    const L = lab[s];
    const members = [];
    let sp = 0;
    stack[sp++] = s; seen[s] = 1;
    while (sp > 0) {
      const p = stack[--sp];
      members.push(p);
      const x = p % cw, y = (p / cw) | 0;
      if (x > 0 && !seen[p - 1] && lab[p - 1] === L) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < cw - 1 && !seen[p + 1] && lab[p + 1] === L) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && !seen[p - cw] && lab[p - cw] === L) { seen[p - cw] = 1; stack[sp++] = p - cw; }
      if (y < ch - 1 && !seen[p + cw] && lab[p + cw] === L) { seen[p + cw] = 1; stack[sp++] = p + cw; }
    }
    cb(members, L);
  }
}

// (1) Bintik terang di tepi garis gelap: piksel antialias terang di antara garis hitam dan latar/isian yang jadi pulau warna
// sendiri (bintik putih di sekitar keran/tetesan). Pulau kecil berwarna terang yang sebagian besar tetangganya garis gelap
// dilebur ke garis; bila banyak menyentuh latar, dibuang jadi latar.
function cleanLightSpecks(lab, cw, ch, pal, maxArea) {
  const Lof = (c) => pal[c].lab[0];
  eachComponent(lab, cw, ch, (mem, c) => {
    if (mem.length > maxArea || Lof(c) < 70) return;
    const cnt = new Map();
    let tot = 0, bg = 0;
    for (const p of mem) {
      const x = p % cw, y = (p / cw) | 0;
      for (const q of [x > 0 ? p - 1 : -2, x < cw - 1 ? p + 1 : -2, y > 0 ? p - cw : -2, y < ch - 1 ? p + cw : -2]) {
        const v = q === -2 ? -1 : lab[q];
        if (v === c) continue;
        tot++;
        if (v < 0) bg++; else cnt.set(v, (cnt.get(v) || 0) + 1);
      }
    }
    if (!tot) return;
    let dark = -1, dn = 0;
    for (const [v, n] of cnt) if (Lof(v) < 35 && n > dn) { dn = n; dark = v; }
    if (bg >= 0.3 * tot) { for (const p of mem) lab[p] = -1; return; }
    if (dark >= 0 && dn >= 0.5 * tot) { for (const p of mem) lab[p] = dark; return; }
    // bintik terang di atas bidang terang lain (putih di dinding krem): lebur ke bidang itu bila hampir dikelilinginya
    let best = -1, bn = 0;
    for (const [v, n] of cnt) if (n > bn) { bn = n; best = v; }
    if (best >= 0 && bn >= 0.8 * tot && Lof(best) > 70 && mem.length <= maxArea / 2) for (const p of mem) lab[p] = best;
  });
}

// (3) Sliver antialias di sambungan dua warna: jalur selebar 1 px warna ketiga yang warnanya berada di antara dua warna di
// kiri-kanannya (atau atas-bawah), misalnya abu tipis di antara talang dan genteng. Piksel itu diberikan ke sisi terdekat.
// Garis sungguhan (hitam di antara merah dan abu) warnanya tidak berada di antara keduanya, jadi tetap.
// Kilap tipis: AI sering memberi garis sorot tipis (kuning muda di tepi muka kubus, sorot di strip kanopi). Setelah
// kuantisasi jadi pita sempit bertepi berkelok yang mencolok di zoom. Komponen yang setengah-lebar maksimalnya <= maxHalf
// dan warnanya sekeluarga dengan bidang yang paling banyak menempelinya (beda terang, kroma mirip) dilebur ke bidang itu.
// Garis tepi gelap dan latar tidak dihitung sebagai tetangga. Garis tipis berwarna lain (sinar emas di hijau) tidak kena.
function cleanHighlights(lab, cw, ch, pal, maxHalf, bgLab = null) {
  const N = cw * ch;
  // jarak chamfer ke piksel berlabel lain
  const D = new Float32Array(N).fill(1e9);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const p = y * cw + x, c = lab[p];
    if (c < 0) continue;
    if ((x > 0 && lab[p - 1] !== c) || (x < cw - 1 && lab[p + 1] !== c) || (y > 0 && lab[p - cw] !== c) || (y < ch - 1 && lab[p + cw] !== c)) D[p] = 1;
  }
  const s2 = Math.SQRT2;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const p = y * cw + x; let v = D[p];
    if (x > 0 && lab[p - 1] === lab[p]) v = Math.min(v, D[p - 1] + 1);
    if (y > 0 && lab[p - cw] === lab[p]) { v = Math.min(v, D[p - cw] + 1); if (x > 0 && lab[p - cw - 1] === lab[p]) v = Math.min(v, D[p - cw - 1] + s2); if (x < cw - 1 && lab[p - cw + 1] === lab[p]) v = Math.min(v, D[p - cw + 1] + s2); }
    D[p] = v;
  }
  for (let y = ch - 1; y >= 0; y--) for (let x = cw - 1; x >= 0; x--) {
    const p = y * cw + x; let v = D[p];
    if (x < cw - 1 && lab[p + 1] === lab[p]) v = Math.min(v, D[p + 1] + 1);
    if (y < ch - 1 && lab[p + cw] === lab[p]) { v = Math.min(v, D[p + cw] + 1); if (x < cw - 1 && lab[p + cw + 1] === lab[p]) v = Math.min(v, D[p + cw + 1] + s2); if (x > 0 && lab[p + cw - 1] === lab[p]) v = Math.min(v, D[p + cw - 1] + s2); }
    D[p] = v;
  }
  let changed = 0;
  eachComponent(lab, cw, ch, (mem, c) => {
    if (c < 0 || mem.length < 6) return;
    let mx = 0;
    for (const p of mem) if (D[p] > mx) mx = D[p];
    if (mx > maxHalf) return;
    const cnt = new Map();
    let nb = 0, nbg = 0;
    for (const p of mem) {
      const x = p % cw, y = (p / cw) | 0;
      for (const q of [x > 0 ? p - 1 : -1, x < cw - 1 ? p + 1 : -1, y > 0 ? p - cw : -1, y < ch - 1 ? p + cw : -1]) {
        if (q < 0) { nb++; nbg++; continue; }
        const v = lab[q];
        if (v === c) continue;
        nb++;
        if (v < 0) { nbg++; continue; }
        if (pal[v].lab[0] < 35) continue;
        cnt.set(v, (cnt.get(v) || 0) + 1);
      }
    }
    // pita tipis sewarna latar yang menempel di luar garis tepi (halo antialias, kubus di latar abu) -> latar
    if (bgLab && nbg >= 0.3 * nb) {
      const A = pal[c].lab;
      if (Math.hypot(A[0] - bgLab[0], A[1] - bgLab[1], A[2] - bgLab[2]) < 18) { for (const p of mem) lab[p] = -1; changed++; return; }
    }
    let best = -1, bn = 0, tot = 0;
    for (const [v, n] of cnt) { tot += n; if (n > bn) { bn = n; best = v; } }
    if (best < 0 || bn < 0.6 * tot) return;
    const A = pal[c].lab, B = pal[best].lab;
    const dab = Math.hypot(A[1] - B[1], A[2] - B[2]), dL = Math.abs(A[0] - B[0]);
    const chroma = Math.max(Math.hypot(A[1], A[2]), Math.hypot(B[1], B[2]));
    // sekeluarga: beda kroma kecil relatif terhadap kromanya (kuning muda vs kuning), beda terang sedang
    if (dL > 25 || dab > Math.max(10, 0.3 * chroma)) return;
    for (const p of mem) lab[p] = best;
    changed++;
  });
  return changed;
}

function cleanSlivers(lab, cw, ch, pal) {
  const out = new Int16Array(lab);
  const between = (c, a, b) => {
    const A = pal[a].lab, B = pal[b].lab, C = pal[c].lab;
    const ex = B[0] - A[0], ey = B[1] - A[1], ez = B[2] - A[2];
    const l2 = ex * ex + ey * ey + ez * ez;
    if (l2 < 25) return -1;
    const t = ((C[0] - A[0]) * ex + (C[1] - A[1]) * ey + (C[2] - A[2]) * ez) / l2;
    if (t <= 0.05 || t >= 0.95) return -1;
    const r = Math.hypot(C[0] - A[0] - t * ex, C[1] - A[1] - t * ey, C[2] - A[2] - t * ez);
    return r < 15 ? t : -1;
  };
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = y * cw + x, c = lab[p];
      if (c < 0) continue;
      for (const [sx, sy] of [[1, 0], [0, 1]]) {
        let a = -1, b = -1, da = 0, db = 0;
        for (let k = 1; k <= 2; k++) { const xx = x - sx * k, yy = y - sy * k; if (xx < 0 || yy < 0) break; const v = lab[yy * cw + xx]; if (v !== c) { a = v; da = k; break; } }
        for (let k = 1; k <= 2; k++) { const xx = x + sx * k, yy = y + sy * k; if (xx >= cw || yy >= ch) break; const v = lab[yy * cw + xx]; if (v !== c) { b = v; db = k; break; } }
        if (a < 0 || b < 0 || a === b || da + db - 1 > 1) continue;
        // kedua sisi harus bidang lebar (>= 3 px berturut-turut): sliver sungguhan terjepit di antara dua bidang. Tepi
        // goresan tipis (huruf I kecil, garis 1-2 px) diapit goresan tipis itu sendiri, jadi tidak disentuh.
        let wide = true;
        for (let k = 1; k <= 2 && wide; k++) {
          const xa = x - sx * (da + k), ya = y - sy * (da + k), xb = x + sx * (db + k), yb = y + sy * (db + k);
          if (xa < 0 || ya < 0 || lab[ya * cw + xa] !== a) wide = false;
          else if (xb >= cw || yb >= ch || lab[yb * cw + xb] !== b) wide = false;
        }
        if (!wide) continue;
        const t = between(c, a, b);
        if (t < 0) continue;
        out[p] = da < db ? a : db < da ? b : t < 0.5 ? a : b;
        break;
      }
    }
  }
  lab.set(out);
}

// (4) Garis tepi rata (opsional): ketebalan garis kontur gelap diseragamkan. Setengah lebar lokal diambil dari jarak chamfer
// di punggung garis (titik maksimum lokal), target = median. Garis dibangun ulang dari punggungnya dengan jari-jari
// dijepit ke 0,85-1,2x target; bidang gelap pejal (rambut, ban) yang jauh lebih tebal dari target tidak diubah. Piksel garis
// lama yang tidak tercakup lagi diberikan ke isian tetangganya.
function uniformLines(lab, cw, ch, pal) {
  const N = cw * ch;
  const area = new Map();
  let tot = 0;
  for (let p = 0; p < N; p++) if (lab[p] >= 0) { area.set(lab[p], (area.get(lab[p]) || 0) + 1); tot++; }
  let o = -1, ol = 1e9;
  for (const [c, n] of area) if (pal[c].lab[0] < 30 && n >= 0.02 * tot && pal[c].lab[0] < ol) { ol = pal[c].lab[0]; o = c; }
  if (o < 0) return false;
  const INF = 1 << 28;
  const D = new Int32Array(N);
  for (let p = 0; p < N; p++) D[p] = lab[p] === o ? INF : 0;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const p = y * cw + x; if (!D[p]) continue;
    let m = D[p];
    if (x > 0) m = Math.min(m, D[p - 1] + 3); else m = Math.min(m, 3);
    if (y > 0) m = Math.min(m, D[p - cw] + 3); else m = Math.min(m, 3);
    if (x > 0 && y > 0) m = Math.min(m, D[p - cw - 1] + 4);
    if (x < cw - 1 && y > 0) m = Math.min(m, D[p - cw + 1] + 4);
    D[p] = m;
  }
  for (let y = ch - 1; y >= 0; y--) for (let x = cw - 1; x >= 0; x--) {
    const p = y * cw + x; if (!D[p]) continue;
    let m = D[p];
    if (x < cw - 1) m = Math.min(m, D[p + 1] + 3); else m = Math.min(m, 3);
    if (y < ch - 1) m = Math.min(m, D[p + cw] + 3); else m = Math.min(m, 3);
    if (x < cw - 1 && y < ch - 1) m = Math.min(m, D[p + cw + 1] + 4);
    if (x > 0 && y < ch - 1) m = Math.min(m, D[p + cw - 1] + 4);
    D[p] = m;
  }
  const ridge = [];
  for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) {
    const p = y * cw + x, d = D[p];
    if (!d) continue;
    let mx = true;
    for (const q of [p - 1, p + 1, p - cw, p + cw, p - cw - 1, p - cw + 1, p + cw - 1, p + cw + 1]) if (D[q] > d) { mx = false; break; }
    if (mx) ridge.push(p);
  }
  if (ridge.length < 20) return false;
  const hs = ridge.map((p) => D[p] / 3).sort((a, b) => a - b);
  const t = hs[hs.length >> 1];
  if (t < 1) return false;
  const solid = 2.2 * t;
  const keep = new Uint8Array(N);
  // bidang pejal: piksel garis dalam jangkauan punggung tebal dipertahankan apa adanya
  const stamp = (cx, cy, r, val) => {
    const R = Math.ceil(r), r2 = r * r;
    for (let dy = -R; dy <= R; dy++) {
      const yy = cy + dy; if (yy < 0 || yy >= ch) continue;
      for (let dx = -R; dx <= R; dx++) {
        const xx = cx + dx; if (xx < 0 || xx >= cw || dx * dx + dy * dy > r2) continue;
        keep[yy * cw + xx] |= val;
      }
    }
  };
  for (const p of ridge) {
    const h = D[p] / 3, x = p % cw, y = (p / cw) | 0;
    // detail jauh lebih tipis dari garis tepi (garis mulut, alis, lipatan) dibiarkan apa adanya: menebalkannya membuat
    // gumpalan hitam di wajah kecil. Hanya garis tepi yang terlalu tebal dirampingkan dan yang agak tipis ditebalkan sedikit.
    if (h > solid || h <= 1.2 * t) stamp(x, y, h + 0.5, 2);
    else stamp(x, y, 1.2 * t + 0.5, 1);
  }
  // Bentuk gelap kecil yang berdiri sendiri (bintang, titik, ikon mini) bukan garis tepi: kalau ikut dirampingkan, ujung
  // bintang membulat jadi gumpalan. Komponen garis yang luasnya < 80 t^2 dibiarkan apa adanya.
  eachComponent(lab, cw, ch, (mem, c) => { if (c === o && mem.length < 80 * t * t) for (const q of mem) keep[q] |= 2; });
  const out = new Int16Array(lab);
  for (let p = 0; p < N; p++) {
    if (keep[p] & 2) continue; // area pejal: tidak diubah
    if (keep[p] & 1) { if (lab[p] >= 0) out[p] = o; }
    else if (lab[p] === o) out[p] = -2; // perlu diisi ulang dari tetangga
  }
  // isi ulang piksel garis yang dilepas dengan label tetangga bukan-garis (beberapa lintasan)
  for (let pass = 0; pass < 12; pass++) {
    let left = 0;
    const nxt = new Int16Array(out);
    for (let p = 0; p < N; p++) {
      if (out[p] !== -2) continue;
      const x = p % cw, y = (p / cw) | 0;
      // utamakan isian terang (kulit, baju), baru isian gelap (rambut), baru latar
      let v = -2, rank = 0;
      for (const q of [x > 0 ? p - 1 : -1, x < cw - 1 ? p + 1 : -1, y > 0 ? p - cw : -1, y < ch - 1 ? p + cw : -1]) {
        const u = q < 0 ? -1 : out[q];
        const r = u >= 0 && u !== o ? (pal[u].lab[0] >= 35 ? 3 : 2) : u === -1 ? 1 : 0;
        if (r > rank) { rank = r; v = u; }
      }
      if (v !== -2) nxt[p] = v; else left++;
    }
    out.set(nxt);
    if (!left) break;
  }
  for (let p = 0; p < N; p++) if (out[p] === -2) out[p] = o;
  lab.set(out);
  return true;
}

// ---------- isi gradien ----------
// Gradasi halus yang dikuantisasi jadi beberapa warna palet tampak sebagai pita bergaris. Di sini pita-pita itu disatukan
// lagi: dua piksel bertetangga dengan label berbeda digabung bila warna sumbernya nyaris sama (batas pita tidak terlihat
// di gambar asli, dE < BAND_DE) dan warna paletnya masih sekeluarga. Tepi sungguhan (garis hitam, batas antarwarna) punya
// lompatan warna besar per piksel, jadi tidak tergabung. Tiap gabungan yang melibatkan >= 2 label lalu diisi linearGradient:
// arah = arah perubahan warna terbesar (vektor eigen utama dari gradien per kanal), titik warna = rata-rata piksel per
// irisan sepanjang arah itu. Koordinat gradien = koordinat lokal objek (sama dengan path), gradientUnits userSpaceOnUse.
const BAND_DE = 3.2;
const hex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
function gradientLayers(lab, cw, ch, pal, { data, w, x0, y0 }, gid) {
  const N = cw * ch;
  const L3 = new Float32Array(N * 3);
  const t3 = [0, 0, 0];
  for (let p = 0; p < N; p++) {
    if (lab[p] < 0) continue;
    const i = (((p / cw) | 0) + y0) * w * 4 + ((p % cw) + x0) * 4;
    rgb2lab(data[i], data[i + 1], data[i + 2], t3);
    L3[p * 3] = t3[0]; L3[p * 3 + 1] = t3[1]; L3[p * 3 + 2] = t3[2];
  }
  const par = new Int32Array(N);
  for (let p = 0; p < N; p++) par[p] = p;
  const find = (i) => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
  const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) par[a] = b; };
  const de = (p, q) => Math.hypot(L3[p * 3] - L3[q * 3], L3[p * 3 + 1] - L3[q * 3 + 1], L3[p * 3 + 2] - L3[q * 3 + 2]);
  const palDe = (a, b) => Math.hypot(pal[a].lab[0] - pal[b].lab[0], pal[a].lab[1] - pal[b].lab[1], pal[a].lab[2] - pal[b].lab[2]);
  const link = (p, q) => {
    const a = lab[p], b = lab[q];
    if (a < 0 || b < 0) return;
    if (a === b) { uni(p, q); return; }
    if (palDe(a, b) < 40 && de(p, q) < BAND_DE) uni(p, q);
  };
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = y * cw + x;
      if (x < cw - 1) link(p, p + 1);
      if (y < ch - 1) link(p, p + cw);
    }
  }
  // kumpulkan region: label apa saja yang dikandungnya
  const info = new Map();
  for (let p = 0; p < N; p++) {
    if (lab[p] < 0) continue;
    const r = find(p);
    let e = info.get(r);
    if (!e) { e = { n: 0, labels: new Set(), pix: [] }; info.set(r, e); }
    e.n++; e.labels.add(lab[p]); e.pix.push(p);
  }
  const out = new Int16Array(lab);
  const pal2 = pal.slice();
  let made = 0;
  // Satu gradien linear per bagian. Cocok (selisih rata-rata <= FIT_OK) -> pakai. Tidak cocok -> belah label region jadi dua
  // menurut kecerahan palet (mis. kartu ivory vs huruf A cyan, sisi terang vs gelap pita berbayang) lalu coba lagi, maks 3
  // tingkat. Bagian yang tetap tidak cocok atau tinggal satu label kembali ke warna palet solid.
  const FIT_OK = 8.5;
  const fit = (pc) => {
    const n = pc.length;
    let mx = 0, my = 0;
    for (const p of pc) { mx += p % cw; my += (p / cw) | 0; }
    mx /= n; my /= n;
    let sxx = 0, sxy = 0, syy = 0;
    const sc = [[0, 0], [0, 0], [0, 0]], mc = [0, 0, 0];
    for (const p of pc) for (let c = 0; c < 3; c++) mc[c] += L3[p * 3 + c];
    for (let c = 0; c < 3; c++) mc[c] /= n;
    for (const p of pc) {
      const dx = (p % cw) - mx, dy = ((p / cw) | 0) - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
      for (let c = 0; c < 3; c++) { const v = L3[p * 3 + c] - mc[c]; sc[c][0] += v * dx; sc[c][1] += v * dy; }
    }
    const det = sxx * syy - sxy * sxy;
    if (Math.abs(det) < 1e-6) return null;
    // gradien per kanal g_c = Sigma_pos^-1 * cov(c, pos); arah = vektor eigen utama dari sum g_c g_c^T
    let a11 = 0, a12 = 0, a22 = 0;
    for (let c = 0; c < 3; c++) {
      const gx = (syy * sc[c][0] - sxy * sc[c][1]) / det, gy = (sxx * sc[c][1] - sxy * sc[c][0]) / det;
      a11 += gx * gx; a12 += gx * gy; a22 += gy * gy;
    }
    const th = 0.5 * Math.atan2(2 * a12, a11 - a22);
    const dx = Math.cos(th), dy = Math.sin(th);
    const ts = new Float32Array(n);
    pc.forEach((p, k) => { ts[k] = ((p % cw) - mx) * dx + (((p / cw) | 0) - my) * dy; });
    const sorted = Float32Array.from(ts).sort();
    const tmin = sorted[Math.floor(n * 0.02)], tmax = sorted[Math.floor(n * 0.98)];
    if (tmax - tmin < 3) return null;
    // titik warna: rata-rata per irisan, dalam sRGB (SVG menginterpolasi di sRGB)
    const S = Math.max(3, Math.min(7, Math.round((tmax - tmin) / 25) + 2));
    const acc = Array.from({ length: S }, () => [0, 0, 0, 0]);
    pc.forEach((p, k) => {
      const u = Math.max(0, Math.min(1, (ts[k] - tmin) / (tmax - tmin)));
      const bi = Math.min(S - 1, Math.round(u * (S - 1)));
      const wgt = 1 - Math.abs(u * (S - 1) - bi);
      const i = ((((p / cw) | 0) + y0) * w + ((p % cw) + x0)) * 4;
      acc[bi][0] += data[i] * wgt; acc[bi][1] += data[i + 1] * wgt; acc[bi][2] += data[i + 2] * wgt; acc[bi][3] += wgt;
    });
    const stops = [];
    acc.forEach((q, bi) => { if (q[3] > 0.5) stops.push({ o: bi / (S - 1), rgb: [q[0] / q[3], q[1] / q[3], q[2] / q[3]] }); });
    if (stops.length < 2) return null;
    const labs = stops.map((st) => { const o = [0, 0, 0]; rgb2lab(Math.round(st.rgb[0]), Math.round(st.rgb[1]), Math.round(st.rgb[2]), o); return o; });
    let span = 0;
    for (let i = 1; i < labs.length; i++) span = Math.max(span, Math.hypot(labs[i][0] - labs[0][0], labs[i][1] - labs[0][1], labs[i][2] - labs[0][2]));
    const labAt = (fx, fy) => {
      const u = Math.max(0, Math.min(1, ((fx - mx) * dx + (fy - my) * dy - tmin) / (tmax - tmin)));
      let i = 0;
      while (i < stops.length - 2 && stops[i + 1].o < u) i++;
      const sa = stops[i], sb = stops[i + 1];
      const k = sb.o > sa.o ? Math.max(0, Math.min(1, (u - sa.o) / (sb.o - sa.o))) : 0;
      const la = labs[i], lb = labs[i + 1];
      return [la[0] + (lb[0] - la[0]) * k, la[1] + (lb[1] - la[1]) * k, la[2] + (lb[2] - la[2]) * k];
    };
    const stepK = Math.max(1, Math.floor(n / 3000));
    let err = 0, cnt = 0;
    for (let k = 0; k < n; k += stepK) {
      const p = pc[k], m = labAt(p % cw, (p / cw) | 0), q = p * 3;
      err += Math.hypot(m[0] - L3[q], m[1] - L3[q + 1], m[2] - L3[q + 2]);
      cnt++;
    }
    return { mx, my, dx, dy, tmin, tmax, stops, span, labAt, err: err / cnt };
  };
  const emit = (pc, g) => {
    const id = `${gid}-${made}`;
    const X1 = g.mx + g.dx * g.tmin, Y1 = g.my + g.dy * g.tmin, X2 = g.mx + g.dx * g.tmax, Y2 = g.my + g.dy * g.tmax;
    const mean = g.stops[g.stops.length >> 1].rgb;
    // koordinat lokal objek: piksel (x,y) berpusat di x+0.5 dalam koordinat path
    const def = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${fmt(X1 + 0.5)}" y1="${fmt(Y1 + 0.5)}" x2="${fmt(X2 + 0.5)}" y2="${fmt(Y2 + 0.5)}">${g.stops.map((st) => `<stop offset="${+st.o.toFixed(3)}" stop-color="#${st.rgb.map(hex2).join('')}"/>`).join('')}</linearGradient>`;
    const ml = [0, 0, 0];
    rgb2lab(Math.round(mean[0]), Math.round(mean[1]), Math.round(mean[2]), ml);
    const idx = pal2.length;
    pal2.push({ r: Math.round(mean[0]), g: Math.round(mean[1]), b: Math.round(mean[2]), a: 255, lab: ml, grad: { id, def, labAt: g.labAt } });
    for (const p of pc) out[p] = idx;
    made++;
  };
  const queue = [];
  for (const e of info.values()) if (e.labels.size >= 2 && e.n >= 60) queue.push({ pc: e.pix, labels: [...e.labels], depth: 0 });
  while (queue.length && pal2.length < 32000) {
    const it = queue.pop();
    const g = it.pc.length >= 60 && it.labels.length >= 2 ? fit(it.pc) : null;
    if (g && g.span >= 6 && g.err <= FIT_OK) { emit(it.pc, g); continue; }
    if (it.depth >= 3 || it.labels.length < 3) {
      // dua label tersisa: masih boleh dipakai bila selisihnya wajar (pita dua warna)
      if (g && g.span >= 6 && g.err <= FIT_OK * 1.4 && it.labels.length === 2) emit(it.pc, g);
      continue;
    }
    // belah menurut kecerahan palet: ambang = median berbobot jumlah piksel
    const cntL = new Map();
    for (const p of it.pc) cntL.set(lab[p], (cntL.get(lab[p]) || 0) + 1);
    const ls = it.labels.slice().sort((u, v) => pal[u].lab[0] - pal[v].lab[0]);
    let half = 0, cut = 1;
    for (let i = 0; i < ls.length - 1; i++) { half += cntL.get(ls[i]) || 0; cut = i + 1; if (half >= it.pc.length / 2) break; }
    const lo = new Set(ls.slice(0, cut)), hi = new Set(ls.slice(cut));
    const pcLo = it.pc.filter((p) => lo.has(lab[p])), pcHi = it.pc.filter((p) => hi.has(lab[p]));
    if (lo.size >= 1) queue.push({ pc: pcLo, labels: [...lo], depth: it.depth + 1 });
    if (hi.size >= 1) queue.push({ pc: pcHi, labels: [...hi], depth: it.depth + 1 });
  }
  return { lab: out, pal: pal2, count: made };
}

function traceStacked(lab, cw, ch, pal, f, tol, blurPx, refine, minSpeck = 3) {
  const K = pal.length;
  const area = new Int32Array(K);
  for (let i = 0; i < lab.length; i++) if (lab[i] >= 0) area[lab[i]]++;
  const order = [...Array(K).keys()].filter((c) => area[c] > 0).sort((a, b) => area[b] - area[a]);
  const rank = new Int16Array(K).fill(-1);
  order.forEach((c, r) => { rank[c] = r; });
  const W = cw * f, H = ch * f;
  const up = refine ? refineLabels(lab, cw, ch, f, pal, refine) : nearestUp(lab, cw, ch, f);
  const sg = blurPx * f; // sigma dalam piksel beresolusi tinggi; 3 box blur radius r punya sigma^2 = r(r+1)
  const r = sg <= 0 ? 0 : Math.max(1, Math.round((-1 + Math.sqrt(1 + 4 * sg * sg)) / 2));
  const a = new Float32Array(W * H), b = new Float32Array(W * H);
  // kotak pembatas tiap peringkat (resolusi tinggi). Lapisan r = gabungan kotak peringkat >= r. Blur dan marching squares
  // hanya dikerjakan di kotak itu (+ bantalan), bukan seluruh objek: kebanyakan lapisan kecil, jadi jauh lebih cepat.
  const bx0 = new Int32Array(order.length).fill(W), by0 = new Int32Array(order.length).fill(H);
  const bx1 = new Int32Array(order.length).fill(-1), by1 = new Int32Array(order.length).fill(-1);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = up[y * W + x];
      if (v < 0) continue;
      const rr = rank[v];
      if (x < bx0[rr]) bx0[rr] = x; if (x > bx1[rr]) bx1[rr] = x;
      if (y < by0[rr]) by0[rr] = y; if (y > by1[rr]) by1[rr] = y;
    }
  }
  for (let rr = order.length - 2; rr >= 0; rr--) {
    bx0[rr] = Math.min(bx0[rr], bx0[rr + 1]); by0[rr] = Math.min(by0[rr], by0[rr + 1]);
    bx1[rr] = Math.max(bx1[rr], bx1[rr + 1]); by1[rr] = Math.max(by1[rr], by1[rr + 1]);
  }
  const pad = 3 * r + 3;
  const out = [];
  order.forEach((c, ri) => {
    if (bx1[ri] < 0) return;
    const X0 = Math.max(0, bx0[ri] - pad), Y0 = Math.max(0, by0[ri] - pad);
    const X1 = Math.min(W - 1, bx1[ri] + pad), Y1 = Math.min(H - 1, by1[ri] + pad);
    const SW = X1 - X0 + 1, SH = Y1 - Y0 + 1;
    const fa = a.subarray(0, SW * SH), fb = b.subarray(0, SW * SH);
    for (let y = 0; y < SH; y++) {
      const row = (y + Y0) * W + X0;
      for (let x = 0; x < SW; x++) { const v = up[row + x]; fa[y * SW + x] = v >= 0 && rank[v] >= ri ? 1 : 0; }
    }
    if (r > 0) { boxBlur(fa, fb, SW, SH, r); boxBlur(fa, fb, SW, SH, r); boxBlur(fa, fb, SW, SH, r); }
    const loops = marchContours(fa, SW, SH, 0.5);
    const map = (p) => [(p[0] + X0 + 0.5) / f, (p[1] + Y0 + 0.5) / f];
    let d = '';
    for (const lp of loops) {
      if (Math.abs(polyArea(lp)) / (f * f) < minSpeck) continue; // bintik kecil
      const curves = fitLoop(lp, tol * f, { k: 3 + f });
      const sd = curvesToPath(curves, map);
      if (sd) d += (d ? ' ' : '') + sd;
    }
    if (d) {
      const fill = pal[c].grad ? `url(#${pal[c].grad.id})` : `rgb(${pal[c].r},${pal[c].g},${pal[c].b})`;
      out.push(`<path fill="${fill}" fill-rule="evenodd" d="${d}" />`);
    }
  });
  return out;
}

// Tepi stiker: cincin terluar objek (selebar r piksel dari latar) yang terang. Warnanya = median cincin itu, diambil ke
// warna palet terdekat. Mengembalikan juga penanda piksel cincin terang supaya bisa dipaksa ke warna tepi (cincin tipis
// 2-4 px tidak punya piksel "datar", jadi kalau tidak dipaksa ia tertelan warna garis di sebelahnya).
function borderInfo(data, labels, w, h, o, x0, y0, cw, ch, pal) {
  const r = Math.max(2, Math.round(Math.max(w, h) / 350));
  const sm = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) sm[y * cw + x] = labels[(y + y0) * w + (x + x0)] === o.index ? 1 : 0;
  // jarak horizontal ke piksel bukan-objek terdekat
  const dH = new Int16Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    let last = -1e4;
    for (let x = 0; x < cw; x++) { if (!sm[y * cw + x]) last = x; dH[y * cw + x] = Math.min(x - last, 30000); }
    last = 1e4;
    for (let x = cw - 1; x >= 0; x--) { if (!sm[y * cw + x]) last = x; dH[y * cw + x] = Math.min(dH[y * cw + x], last - x); }
  }
  const ring = new Uint8Array(cw * ch);
  const rs = [], gs = [], bs = [];
  let ringN = 0;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      if (!sm[y * cw + x]) continue;
      let m = dH[y * cw + x];
      for (let k = 1; k <= r && m > r; k++) {
        m = y - k >= 0 ? Math.min(m, dH[(y - k) * cw + x]) : 0;
        m = y + k < ch ? Math.min(m, dH[(y + k) * cw + x]) : 0;
        if (m <= r) break;
      }
      if (m > r) continue;
      ringN++;
      const i = ((y + y0) * w + (x + x0)) * 4;
      if (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] >= 190) {
        ring[y * cw + x] = 1;
        rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
      }
    }
  }
  const med = (a) => { a.sort((u, v) => u - v); return a[a.length >> 1]; };
  let target;
  if (rs.length >= 30) target = [med(rs), med(gs), med(bs)];
  else { const lt = pal.reduce((m, c) => (c.lab[0] > m.lab[0] ? c : m), pal[0]); target = [lt.r, lt.g, lt.b]; }
  const lab = [0, 0, 0];
  rgb2lab(target[0], target[1], target[2], lab);
  let best = 0, bd = Infinity;
  pal.forEach((c, i) => { const dd = (lab[0] - c.lab[0]) ** 2 + (lab[1] - c.lab[1]) ** 2 + (lab[2] - c.lab[2]) ** 2; if (dd < bd) { bd = dd; best = i; } });
  // Hanya stiker sungguhan (cincin luar hampir seluruhnya terang) yang dipaksa. Ilustrasi bergaris tepi hitam langsung di
  // latar putih juga punya piksel terang di cincin (antialias), tapi sebagian besar cincinnya gelap; memaksanya membuat
  // lingkaran krem di luar garis hitam.
  const forced = rs.length >= 30 && rs.length >= 0.7 * ringN;
  return { color: pal[best], index: best, ring, forced };
}

export function traceImageData(imgd, opts = {}) {
  const {
    colors = 14, detail = 'sedang', removeBg = true, bgTol = 8, shadow = true, ratio = 'asli', marginRel = 0.06,
    smooth = 2, rightAngle = false, smoothness = 'seimbang', artboardMP = ADOBE.targetMP, artboardLong = 0, limits = DEFAULT_LIMITS, mergeDE = MERGE_DE, refine = true, paletteScope = 'objek', holes = false, gradient = false, lineUniform = false
  } = opts;
  const { width: w, height: h, data } = imgd;
  const lvl = DETAIL_LEVELS[detail] || DETAIL_LEVELS.sedang;
  const sm = SMOOTHNESS[smoothness] || SMOOTHNESS.seimbang;
  const curveSmooth = sm.tol > 0, curveTol = opts.curveTol ?? sm.tol, curveBlur = opts.curveBlur ?? sm.blur;
  const ratioVal = (RATIOS[ratio] || RATIOS.asli).value;

  let bg = { mask: new Uint8Array(w * h), ratio: 0, info: null };
  if (removeBg) bg = detectBackground(imgd, { tol: bgTol, shadow, holes });
  // stiker berpinggiran tipis + bayangan jatuh: siluet = isi bergaris tepi dilebarkan selebar pinggiran (lihat stickerEdge)
  if (removeBg && shadow && opts.stickerEdge !== false) bg.sticker = stickerEdge(imgd, bg.mask);
  // Segel celah otomatis untuk gaya lembut tanpa garis tepi (mode gradien) di latar terang. r ~ sisi/380 (4 px di 1536):
  // r 8 sudah mulai mengisi sela jalur sirkuit dengan putih.
  const seal = opts.sealGaps ?? (gradient && !holes);
  if (removeBg && seal && !(bg.info && bg.info.bgLum < 128)) bg.sealed = sealGaps(bg.mask, w, h, seal === true ? Math.max(2, Math.round(Math.max(w, h) / 380)) : seal);
  // ketukan pengguna terakhir, supaya segel celah tidak mengisi lagi lubang yang sengaja dibuang
  if (removeBg && opts.bgSeeds && opts.bgSeeds.length) bg.seeded = applySeeds(imgd, bg.mask, opts.bgSeeds);
  const sep = separateObjects(bg.mask, w, h);
  let objects = sep.objects;
  let labels = sep.labels;
  if (objects.length === 0) {
    // tidak ada latar terdeteksi (atau semuanya latar): perlakukan seluruh gambar sebagai satu objek
    labels = new Int32Array(w * h).fill(1);
    objects = [{ index: 1, area: w * h, x: 0, y: 0, w, h }];
  }
  let removed = 0;
  for (let p = 0; p < labels.length; p++) if (!labels[p]) removed++;

  const flat = flatMask(data, labels, w, h);
  const K0 = Math.max(2, Math.min(24, colors | 0));
  // Palet bersama (semua objek satu palet) atau per objek. Per objek = tiap objek dapat warnanya sendiri (kulit, tomat,
  // genteng merah tidak hilang karena palet dipakai bersama 10 ilustrasi); SVG gabungan lalu memuat gabungan semua palet.
  const perObject = paletteScope === 'objek' && objects.length > 1;
  let gPal = perObject ? null : buildPalette(data, labels, K0, flat, mergeDE);
  if (gPal && !gPal.length) gPal = buildPalette(data, labels, K0, null, mergeDE);
  let gIdx = perObject ? null : quantize(data, labels, flat, w, h, gPal, smooth);
  // corak bergradasi disatukan, kecuali mode gradien (pita justru dibutuhkan untuk membangun linearGradient)
  const shades = opts.mergeShades ?? !gradient;
  if (gIdx && shades) ({ pal: gPal, idx: gIdx } = mergeShades(data, labels, gIdx, w, h, gPal));

  const margin = 2;
  const traced = objects.map((o) => {
    const x0 = Math.max(0, o.x - margin), y0 = Math.max(0, o.y - margin);
    const x1 = Math.min(w, o.x + o.w + margin), y1 = Math.min(h, o.y + o.h + margin);
    const cw = x1 - x0, ch = y1 - y0;
    let pal = gPal, oidx = null;
    if (perObject) {
      const cd = new Uint8ClampedArray(cw * ch * 4), cl = new Int32Array(cw * ch), cf = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          const p = (y + y0) * w + (x + x0), q = y * cw + x;
          cd[q * 4] = data[p * 4]; cd[q * 4 + 1] = data[p * 4 + 1]; cd[q * 4 + 2] = data[p * 4 + 2]; cd[q * 4 + 3] = 255;
          if (labels[p] === o.index) { cl[q] = 1; cf[q] = flat[p]; }
        }
      }
      pal = buildPalette(cd, cl, K0, cf, mergeDE);
      // objek tipis (teks kecil, garis) bisa tanpa piksel datar sama sekali: ambil palet dari semua pikselnya
      if (!pal.length) pal = buildPalette(cd, cl, K0, null, mergeDE);
      oidx = quantize(cd, cl, cf, cw, ch, pal, smooth);
      if (shades) ({ pal, idx: oidx } = mergeShades(cd, cl, oidx, cw, ch, pal));
    }
    const tracerPal = pal.map((c) => ({ r: c.r, g: c.g, b: c.b, a: 255 }));
    tracerPal.push({ r: 0, g: 0, b: 0, a: 0 });
    const bi = borderInfo(data, labels, w, h, o, x0, y0, cw, ch, pal);
    // label per piksel pada resolusi kerja (-1 = latar / bukan objek ini)
    const lab = new Int16Array(cw * ch).fill(-1);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const p = (y + y0) * w + (x + x0);
        const v = oidx ? oidx[y * cw + x] : gIdx[p];
        if (labels[p] === o.index && v >= 0) lab[y * cw + x] = bi.forced && bi.ring[y * cw + x] ? bi.index : v;
      }
    }
    // Stiker: pita pinggiran (di luar inti, dalam lebar d) = satu warna krem (median sumbernya), bukan krem/abu belang
    const stk = bg.sticker && bg.sticker.applied ? bg.sticker.rim : null;
    if (stk) {
      const rs = [], gs = [], bs2 = [];
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const p = (y + y0) * w + (x + x0);
        if (labels[p] === o.index && stk[p]) { rs.push(data[p * 4]); gs.push(data[p * 4 + 1]); bs2.push(data[p * 4 + 2]); }
      }
      if (rs.length > 20) {
        const med = (a) => { a.sort((u, v) => u - v); return a[a.length >> 1]; };
        const t = toLab([med(rs), med(gs), med(bs2)]);
        let ri = 0, bd = Infinity;
        pal.forEach((c, i) => { const dd = (t[0] - c.lab[0]) ** 2 + (t[1] - c.lab[1]) ** 2 + (t[2] - c.lab[2]) ** 2; if (dd < bd) { bd = dd; ri = i; } });
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          const p = (y + y0) * w + (x + x0);
          if (labels[p] === o.index && stk[p]) lab[y * cw + x] = ri;
        }
      }
    }
    let paths;
    if (curveSmooth) {
      // naik resolusi: target sisi panjang ~1800 px, 2-3x, total <= 4 juta piksel
      let f = opts.upscale || Math.max(2, Math.min(3, Math.round(900 / Math.max(cw, ch))));
      while (f > 2 && cw * f * ch * f > 4e6) f--;
      const CLX = opts._clean ?? 7;
      smoothOuterRing(lab, cw, ch, pal.length);
      // warna latar = rata-rata piksel latar di bantalan kotak objek
      let bgAvg = null;
      if (removeBg) {
        let n = 0; const bgc = [0, 0, 0];
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          const p = (y + y0) * w + (x + x0);
          if (!labels[p] && bg.mask[p]) { bgc[0] += data[p * 4]; bgc[1] += data[p * 4 + 1]; bgc[2] += data[p * 4 + 2]; n++; }
        }
        if (n > 20) bgAvg = bgc.map((v) => v / n);
      }
      // stiker: pinggiran krem nyaris sewarna latar, unmixOuter akan menghapusnya; siluetnya sudah mulus dari stickerEdge
      if (bgAvg && !(CLX & 16) && !stk) unmixOuter(lab, cw, ch, pal, { data, w, x0, y0 }, bgAvg);
      // bintik dibuang dengan ambang yang ikut ukuran objek (objek besar punya bintik antialias lebih besar)
      let objPx = 0;
      for (let p = 0; p < lab.length; p++) if (lab[p] >= 0) objPx++;
      const CL = opts._clean ?? 7; // bit uji: 1 sliver, 2 bintik terang, 4 ambang bintik berskala, 8 matikan lindungi titik gelap, 16 matikan unmixOuter
      despeckle(lab, cw, ch, pal.length, CL & 4 ? Math.max(8, Math.min(60, Math.round(objPx * 0.00012))) : 8, null, CL & 8 ? null : pal);
      // mode gradien: batas pita sengaja dipertahankan untuk digabung; menggeser batasnya bisa menyambung bidang berbeda
      if (CL & 1 && !gradient) cleanSlivers(lab, cw, ch, pal);
      // kilap tipis sekeluarga warna dilebur, halo tipis sewarna latar dibuang (setengah lebar <= ~sisi/300 px, min 2; sorot kanopi toko butuh 5 px di 1400)
      if (!gradient && opts.cleanHighlights !== false) cleanHighlights(lab, cw, ch, pal, Math.max(2, Math.round(Math.max(w, h) / 300)), bgAvg && !stk ? toLab(bgAvg) : null);
      // bintik terang = sisa antialias di latar terang. Di latar gelap, potongan terang kecil adalah isi (huruf putih kecil).
      if (CL & 2 && !(bg.info && bg.info.bgLum < 128)) cleanLightSpecks(lab, cw, ch, pal, Math.max(30, Math.round(objPx * 0.0004)));
      const lined = lineUniform ? uniformLines(lab, cw, ch, pal) : false;
      let tl = lab, tp = pal;
      if (gradient) {
        const g = gradientLayers(lab, cw, ch, pal, { data, w, x0, y0 }, `gr${o.index}`);
        if (g.count) {
          tl = g.lab; tp = g.pal;
          // bintik sisa pita (sorotan tepi yang tidak ikut tergabung) dilebur ke tetangganya
          // hanya bintik yang menempel ke bidang gradien; huruf/garis kecil berwarna solid tidak disentuh
          despeckle(tl, cw, ch, tp.length, 25, (b) => b >= 0 && !!tp[b].grad);
        }
      }
      // garis rata mengubah batas garis dengan sengaja; refineLabels (warna sumber) akan mengembalikannya, jadi dimatikan
      paths = traceStacked(tl, cw, ch, tp, f, curveTol, curveBlur, refine && !lined ? { data, w, x0, y0, bgLab: bgAvg && opts.edgeSubpx !== false && !stk ? toLab(bgAvg) : null } : null);
      const defs = tp.filter((c) => c.grad).map((c) => c.grad.def);
      if (defs.length) paths = [`<defs>${defs.join('')}</defs>`, ...paths];
    } else {
      const cd = new Uint8ClampedArray(cw * ch * 4);
      const sd = new Uint8ClampedArray(cw * ch * 4);
      const bc = bi.color;
      for (let p = 0; p < lab.length; p++) {
        if (lab[p] < 0) continue;
        const c = pal[lab[p]];
        const q = p * 4;
        cd[q] = c.r; cd[q + 1] = c.g; cd[q + 2] = c.b; cd[q + 3] = 255;
        sd[q] = bc.r; sd[q + 1] = bc.g; sd[q + 2] = bc.b; sd[q + 3] = 255;
      }
      const topts = {
        ltres: lvl.ltres, qtres: lvl.qtres, pathomit: lvl.pathomit, rightangleenhance: rightAngle,
        colorsampling: 0, numberofcolors: 2, mincolorratio: 0, colorquantcycles: 1,
        layering: 0, strokewidth: 0, linefilter: false, scale: 1, roundcoords: 2, viewbox: true, desc: false, lcpr: 0, qcpr: 0,
        blurradius: 0, blurdelta: 20
      };
      const clean = (raw) => (raw.match(PATH_RE) || [])
        .filter((p) => !/\bopacity="0"/.test(p) && !/fill-opacity="0"/.test(p))
        .map((p) => p.replace(/\s(?:stroke="[^"]*"|stroke-width="[^"]*"|opacity="1")/g, ''));
      const base = clean(ImageTracer.imagedataToSVG({ width: cw, height: ch, data: sd }, { ...topts, pal: [{ r: bc.r, g: bc.g, b: bc.b, a: 255 }, { r: 0, g: 0, b: 0, a: 0 }], pathomit: Math.max(lvl.pathomit, 30) }));
      const art = clean(ImageTracer.imagedataToSVG({ width: cw, height: ch, data: cd }, { ...topts, pal: tracerPal, numberofcolors: tracerPal.length }));
      paths = [...base, ...art];
    }
    return { o, x0, y0, cw, ch, pal, paths: paths.join('\n') };
  });
  const allPal = [];
  const seenHex = new Set();
  traced.forEach((t) => t.pal.forEach((c) => { const k = `${c.r},${c.g},${c.b}`; if (!seenHex.has(k)) { seenHex.add(k); allPal.push(c); } }));

  // SVG per objek: objek dipusatkan di kanvas berrasio
  const objSvgs = traced.map((t, i) => {
    const content = { x: 0, y: 0, w: t.cw, h: t.ch };
    const L = layoutCanvas(content, ratioVal, marginRel);
    const svg = wrapSvg(`<g id="objek-${i + 1}" transform="translate(${fmt(L.offX)} ${fmt(L.offY)})">\n${t.paths}\n</g>`, L.W, L.H, artboardMP, artboardLong);
    return { index: i + 1, bbox: t.o, svg, stats: analyzeSvg(svg, limits) };
  });

  // SVG gabungan: tata letak asli dipertahankan, dibungkus kanvas berrasio
  const ux0 = Math.min(...traced.map((t) => t.x0)), uy0 = Math.min(...traced.map((t) => t.y0));
  const ux1 = Math.max(...traced.map((t) => t.x0 + t.cw)), uy1 = Math.max(...traced.map((t) => t.y0 + t.ch));
  const content = { x: ux0, y: uy0, w: ux1 - ux0, h: uy1 - uy0 };
  const L = layoutCanvas(content, ratioVal, marginRel);
  const groups = traced.map((t, i) => `<g id="objek-${i + 1}" transform="translate(${t.x0} ${t.y0})">\n${t.paths}\n</g>`).join('\n');
  const svg = wrapSvg(`<g id="susunan" transform="translate(${fmt(L.offX)} ${fmt(L.offY)})">\n${groups}\n</g>`, L.W, L.H, artboardMP, artboardLong);
  const stats = analyzeSvg(svg, limits);
  if (perObject) {
    // Batas warna berlaku per file yang diunggah; tiap objek sudah dicek sendiri. Gabungan memang memuat semua palet.
    stats.warnings = stats.warnings.filter((x) => !/ warna, lewat batas /.test(x));
    if (objSvgs.some((ob) => ob.stats.colors > limits.maxColors)) stats.warnings.push(`Ada objek lewat ${limits.maxColors} warna.`);
  }
  if (objects.length > 1 && removeBg && bg.ratio < 0.2) stats.warnings.push('Latar terbuang hanya ' + (bg.ratio * 100).toFixed(0) + '%.');

  return {
    svg, stats, objects: objSvgs,
    bgRemovedRatio: removed / (w * h), bgInfo: bg.info,
    palette: allPal.map((c) => `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`),
    layout: { W: L.W, H: L.H, originX: L.offX, originY: L.offY },
    width: w, height: h
  };
}


// ---------- deteksi otomatis ----------
// Mengukur karakter gambar (lebar goresan, kerataan warna, jumlah warna sungguhan, derau latar, jumlah objek) pada versi
// kecil (sisi panjang <= 800 px) lalu memetakannya ke pengaturan trace. Murni heuristik; ambang dikalibrasi pada garpu
// art-deco (line-art tipis), stiker tebal, dan gambar sintetis, jadi sengaja konservatif dan semuanya bisa ditimpa manual.
export const EDGE_CHOICES = [1000, 1400, 2000];

function downscaleBox(imgd, maxLong) {
  const { width: w, height: h, data } = imgd;
  const k = Math.min(1, maxLong / Math.max(w, h));
  if (k >= 1) return { width: w, height: h, data };
  const nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const ya = Math.floor((y * h) / nh), yb = Math.max(ya + 1, Math.floor(((y + 1) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const xa = Math.floor((x * w) / nw), xb = Math.max(xa + 1, Math.floor(((x + 1) * w) / nw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = ya; yy < yb; yy++) for (let xx = xa; xx < xb; xx++) { const i = (yy * w + xx) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; n++; }
      const o = (y * nw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { width: nw, height: nh, data: out };
}

// Setengah lebar lokal (px) tiap piksel objek: jarak ke batas warna/latar terdekat, lalu maksimum lokal radius 3 sehingga
// piksel di tepi goresan ikut membawa nilai punggung goresannya.
function halfWidths(idx, w, h) {
  const INF = 1e4;
  const d = new Int16Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, v = idx[p];
      if (v < 0) { d[p] = 0; continue; }
      const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 || idx[p - 1] !== v || idx[p + 1] !== v || idx[p - w] !== v || idx[p + w] !== v;
      d[p] = edge ? 1 : INF;
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = y * w + x; if (d[p] > 1) d[p] = Math.min(d[p], (x > 0 ? d[p - 1] : INF) + 1, (y > 0 ? d[p - w] : INF) + 1); }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const p = y * w + x; if (d[p] > 1) d[p] = Math.min(d[p], (x < w - 1 ? d[p + 1] : INF) + 1, (y < h - 1 ? d[p + w] : INF) + 1); }
  const R = 3, t = new Int16Array(w * h), m = new Int16Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let mx = 0; for (let k = -R; k <= R; k++) { const xx = x + k; if (xx >= 0 && xx < w) mx = Math.max(mx, d[y * w + xx]); } t[y * w + x] = mx; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let mx = 0; for (let k = -R; k <= R; k++) { const yy = y + k; if (yy >= 0 && yy < h) mx = Math.max(mx, t[yy * w + x]); } m[y * w + x] = mx; }
  for (let p = 0; p < m.length; p++) if (idx[p] < 0) m[p] = 0;
  return m;
}

export function analyzeImage(imgd, { limits = DEFAULT_LIMITS, naturalLong = null } = {}) {
  const sm = downscaleBox(imgd, 800);
  const { width: w, height: h, data } = sm;
  const long = Math.max(w, h);
  const natLong = naturalLong || Math.max(imgd.width, imgd.height);
  const reasons = [];
  const warnings = [];

  // latar: derau tepi -> toleransi
  const cs = [];
  const chromaAt = (x, y) => { const i = (y * w + x) * 4; return Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]); };
  for (let x = 0; x < w; x++) { cs.push(chromaAt(x, 0), chromaAt(x, h - 1)); }
  for (let y = 0; y < h; y++) { cs.push(chromaAt(0, y), chromaAt(w - 1, y)); }
  cs.sort((a, b) => a - b);
  const noise = cs[Math.floor(cs.length * 0.95)] - cs[Math.floor(cs.length * 0.5)];
  const bgTol = Math.max(8, Math.min(20, Math.round(8 + noise * 0.6)));
  const bg0 = detectBackground(sm, { tol: bgTol, shadow: true });
  // Latar gelap = lembar logo/presentasi: lubang sewarna latar (dalam huruf, kartu kosong) hampir selalu memang lubang.
  // Latar terang = stiker/clipart: isian putih di dalam gambar (baju, badan tas) biasanya memang putih, jadi tetap.
  // Latar abu sedang (#D0-#D9, sengaja diminta di prompt supaya isian putih bisa dibedakan dari latar): kantong sewarna
  // latar di antara garis (sela kubus-piramida, lubang roda gigi) juga lubang. Latar putih/krem tetap tidak.
  const holes = !!bg0.info && bg0.info.bgLum < 230;
  const bg = holes ? detectBackground(sm, { tol: bgTol, shadow: true, holes: true }) : bg0;
  const sep = separateObjects(bg.mask, w, h);
  let labels = sep.labels, objs = sep.objects;
  if (objs.length === 0) { labels = new Int32Array(w * h).fill(1); objs = [{ index: 1, area: w * h, x: 0, y: 0, w, h }]; }
  let fg = 0;
  for (let p = 0; p < labels.length; p++) if (labels[p]) fg++;
  if (fg === 0) return { profile: 'kosong', settings: null, metrics: {}, reasons, warnings: ['Tidak ada objek terdeteksi.'] };

  const flat = flatMask(data, labels, w, h);
  let flatN = 0;
  for (let p = 0; p < flat.length; p++) if (flat[p]) flatN++;
  const flatFrac = flatN / fg;

  // Palet diukur per objek (sama seperti saat trace): lembar berisi banyak ilustrasi berbeda tidak boleh dinilai
  // "gradasi" hanya karena satu palet bersama tidak cukup untuk semuanya.
  const maxC = limits.maxColors || 16;
  const idx = new Int16Array(w * h).fill(-1);
  const pals = new Array(objs.length + 1);
  let natural = 0;
  for (const o of objs) {
    const om = new Int32Array(w * h);
    for (let p = 0; p < om.length; p++) if (labels[p] === o.index) om[p] = 1;
    const base = buildPalette(data, om, 24, flat, MERGE_DE);
    natural = Math.max(natural, base.length);
    const pl = base.length > maxC ? buildPalette(data, om, maxC, flat, MERGE_DE) : base;
    pals[o.index] = pl;
    const qi = quantize(data, om, flat, w, h, pl, 1);
    for (let p = 0; p < om.length; p++) if (om[p] && qi[p] >= 0) idx[p] = o.index * 32 + qi[p];
  }
  const colors = Math.max(4, Math.min(maxC, natural + 1));
  // Gradasi terkuantisasi: batas antarlabel yang di gambar asli nyaris tak terlihat (dE sumber < BAND_DE) = pita.
  // Banyak batas seperti itu -> gambar bergradasi halus -> isi gradien.
  let soft = 0, edges = 0;
  {
    const la = [0, 0, 0], lb = [0, 0, 0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x, a = idx[p];
        if (a < 0) continue;
        for (const q of [x < w - 1 ? p + 1 : -1, y < h - 1 ? p + w : -1]) {
          if (q < 0) continue;
          const b = idx[q];
          if (b < 0 || b === a || (a >> 5) !== (b >> 5)) continue;
          edges++;
          const i = p * 4, j = q * 4;
          rgb2lab(data[i], data[i + 1], data[i + 2], la); rgb2lab(data[j], data[j + 1], data[j + 2], lb);
          if (Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]) < BAND_DE) soft++;
        }
      }
    }
  }
  const bandFrac = edges ? soft / edges : 0;
  // kalibrasi: lembar logo pita gradasi 0,22; lembar kartun bergaris datar 0,03
  const gradient = bandFrac > 0.12;
  const hw = halfWidths(idx, w, h);
  const vals = [];
  for (let p = 0; p < hw.length; p++) if (idx[p] >= 0) vals.push(hw[p]);
  vals.sort((a, b) => a - b);
  const q = (f) => vals[Math.min(vals.length - 1, Math.floor(vals.length * f))] || 1;
  let thin = 0;
  const thinVals = [];
  for (let i = 0; i < vals.length; i++) if (vals[i] <= 3) { thin++; thinVals.push(vals[i]); }
  const thinFrac = thin / vals.length;
  // setengah lebar tipikal goresan tipis (median di antara piksel goresan sempit), relatif terhadap sisi panjang gambar
  const hwThin = thinVals.length ? thinVals[Math.floor(thinVals.length * 0.1)] : 4; // goresan paling tipis (persentil 10)
  const hwRel = hwThin / long;
  // kecocokan palet kecil: gambar flat memiliki sisa selisih warna rendah, gambar painterly/gradasi tinggi
  let errSum = 0, errN = 0, bad = 0;
  const lb = [0, 0, 0];
  const stepP = Math.max(1, Math.floor(fg / 40000));
  for (let p = 0; p < labels.length; p += stepP) {
    if (!labels[p] || !flat[p]) continue;
    const i = p * 4;
    rgb2lab(data[i], data[i + 1], data[i + 2], lb);
    let bd = Infinity;
    for (const c of pals[labels[p]] || []) { const dd = (lb[0] - c.lab[0]) ** 2 + (lb[1] - c.lab[1]) ** 2 + (lb[2] - c.lab[2]) ** 2; if (dd < bd) bd = dd; }
    const de = Math.sqrt(bd);
    errSum += de; errN++;
    if (de > 12) bad++;
  }
  const fitErr = errN ? errSum / errN : 0;
  const badFrac = errN ? bad / errN : 0;

  // sisi kerja: setengah lebar goresan tipis pada resolusi kerja sebaiknya >= ~5 px (uji garpu: 1000 px menyatukan sinar tipis, 1400 masih bergelombang, 2000 tajam)
  const need = thinFrac < 0.08 ? 0 : 5 / Math.max(hwRel, 1e-4);
  // Tidak diturunkan ke pilihan di bawah ukuran asli: trace memakai min(1, sisi/asli), jadi 2000 pada gambar 1983 px berarti
  // ukuran asli. Dulu dibulatkan ke 1400, padahal lembar berisi banyak ilustrasi kecil butuh setiap pikselnya.
  const edge = EDGE_CHOICES.find((e) => e >= Math.min(need, natLong)) || EDGE_CHOICES[EDGE_CHOICES.length - 1];
  const workLong = Math.min(edge, natLong);
  const fine = thinFrac >= 0.08 && hwRel * workLong < 3.5;
  // garis tepi gelap: piksel objek yang sangat gelap (garis kontur kartun)
  let dark = 0;
  for (let p = 0; p < labels.length; p++) if (labels[p]) { const i = p * 4; if (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] < 60) dark++; }
  const darkFrac = dark / fg;

  let profile = 'stiker';
  if (badFrac > 0.12 || fitErr > 6) profile = 'gradasi';
  else if (darkFrac > 0.06 && thinFrac > 0.12) profile = 'ilustrasi-garis';
  else if (thinFrac > 0.18) profile = 'garis-tipis';
  const smoothness = fine ? 'detail' : 'seimbang';

  reasons.push(profile === 'ilustrasi-garis' ? `Ilustrasi bergaris tepi gelap (${(darkFrac * 100).toFixed(0)}% piksel garis kontur)` : profile === 'garis-tipis' ? `Goresan tipis dominan (${(thinFrac * 100).toFixed(0)}% piksel berada di goresan sempit)` : profile === 'gradasi' ? `Banyak gradasi (rata-rata selisih ke palet ${fitErr.toFixed(1)} dE, ${(badFrac * 100).toFixed(0)}% piksel menyimpang jauh)` : `Bentuk tebal dan warna datar (selisih ke palet ${fitErr.toFixed(1)} dE)`);
  reasons.push(`${natural} warna sungguhan setelah warna mirip digabung`);
  if (objs.length > 1) reasons.push(`${objs.length} objek terpisah`);
  if (holes) reasons.push('latar gelap/abu: lubang sewarna latar ikut dibuang');
  if (gradient) reasons.push(`gradasi halus terdeteksi (${(bandFrac * 100).toFixed(0)}% batas warna berupa pita): isi gradien`);
  if (profile === 'gradasi') warnings.push('Banyak gradasi: hasil trace akan beda dari aslinya.');
  if (natural > (limits.maxColors || 16)) warnings.push(`${natural} warna, sebagian digabung ke ${limits.maxColors}.`);
  if (bg.ratio < 0.02) warnings.push('Latar polos tidak terdeteksi.');

  return {
    profile,
    settings: { colors, edge, smoothness, bgTol, removeBg: bg.ratio >= 0.02, shadow: true, holes, gradient },
    metrics: { flatFrac: +flatFrac.toFixed(3), thinFrac: +thinFrac.toFixed(3), hwThin, fitErr: +fitErr.toFixed(2), badFrac: +badFrac.toFixed(3), bandFrac: +bandFrac.toFixed(3), darkFrac: +darkFrac.toFixed(3), naturalColors: natural, objects: objs.length, bgNoise: noise, bgRatio: +bg.ratio.toFixed(3) },
    reasons, warnings
  };
}

// Selisih rata-rata (0..1) antara dua gambar RGBA seukuran; latar transparan dilebur ke putih.
export function meanAbsDiff(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i + 3 < n; i += 4) {
    const aa = a[i + 3] / 255;
    const ba = b[i + 3] / 255;
    for (let c = 0; c < 3; c++) {
      const av = a[i + c] * aa + 255 * (1 - aa);
      const bv = b[i + c] * ba + 255 * (1 - ba);
      sum += Math.abs(av - bv);
      cnt++;
    }
  }
  return cnt ? sum / cnt / 255 : 0;
}

// ---------- tepi stiker ----------
// Stiker = gambar bergaris tepi gelap + pinggiran krem tipis + bayangan jatuh, di latar krem. Pinggirannya nyaris sewarna
// latar, jadi banjir latar memakan pinggiran di sisi terang dan berhenti di bayangan pada sisi gelap: siluet compang-camping
// + bercak abu (uji Thanksgiving: kalkun, pai, cornucopia). Perbaikan: inti = semua yang tertutup garis tepi gelap (lubang
// diisi), lebar pinggiran d = jarak dari inti sampai profil terang mulai turun ke bayangan, lalu siluet = inti dilebarkan d
// (jarak Euclid, jadi mulus). Bayangan di luar d (abu rendah kroma, lebih gelap dari latar) dibuang; bidang berwarna di
// luar d tidak disentuh. Hanya dipakai bila pola pinggiran terang -> bayangan memang ada.
function edt2(f, w, h) {
  // jarak Euclid kuadrat ke piksel f = 1 terdekat (Felzenszwalb-Huttenlocher)
  const INF = 1e20;
  const out = new Float32Array(w * h);
  const n = Math.max(w, h);
  const g = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const pass = (len, get, set) => {
    for (let q = 0; q < len; q++) g[q] = get(q);
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s;
      for (;;) {
        s = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break;
      }
      if (k === 0 && s <= z[0]) { v[0] = q; z[0] = -INF; z[1] = INF; continue; }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + g[v[k]]; }
    for (let q = 0; q < len; q++) set(q, d[q]);
  };
  const tmp = new Float32Array(w * h);
  for (let x = 0; x < w; x++) pass(h, (y) => (f[y * w + x] ? 0 : INF), (y, val) => { tmp[y * w + x] = val; });
  for (let y = 0; y < h; y++) pass(w, (x) => tmp[y * w + x], (x, val) => { out[y * w + x] = val; });
  return out;
}

export function stickerEdge(imgd, mask) {
  const { width: w, height: h, data } = imgd;
  const N = w * h;
  const lum = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  const chroma = (i) => Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
  const ls = [], cs = [];
  for (let p = 0; p < N; p += 7) if (mask[p]) { ls.push(lum(p * 4)); cs.push(chroma(p * 4)); }
  if (ls.length < 100) return null;
  ls.sort((a, b) => a - b); cs.sort((a, b) => a - b);
  const bgL = ls[ls.length >> 1], bgC = cs[cs.length >> 1];
  if (bgL < 150) return null; // hanya latar terang
  // inti: garis tepi gelap / warna kuat, lalu lubangnya diisi (bidang krem di dalam garis: tulang, krim, piring)
  const core = new Uint8Array(N);
  for (let p = 0; p < N; p++) {
    if (mask[p]) continue;
    const i = p * 4;
    // garis tepi gelap / warna kuat. Garis cokelat-abu di sisi terang kalkun (120,95,80) harus masuk; bagian bayangan
    // jatuh yang sama gelapnya (pai, lum ~130) terpisah dari garis oleh pinggiran krem dan dibuang lewat ukuran komponen.
    if (lum(i) < bgL - 100 || chroma(i) > bgC + 28) core[p] = 1;
  }
  {
    // komponen inti kecil yang terpisah (potongan bayangan gelap di luar pinggiran) dibuang
    const seen = new Uint8Array(N), stk = new Int32Array(N), comps = [];
    let big = 0;
    for (let s0 = 0; s0 < N; s0++) {
      if (!core[s0] || seen[s0]) continue;
      const mem = [];
      let t = 0; stk[t++] = s0; seen[s0] = 1;
      while (t) {
        const p = stk[--t]; mem.push(p);
        const x = p % w, y = (p / w) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (core[q] && !seen[q]) { seen[q] = 1; stk[t++] = q; }
        }
      }
      comps.push(mem); big = Math.max(big, mem.length);
    }
    const minKeep = Math.min(400, big * 0.002);
    for (const m of comps) if (m.length < minKeep) for (const p of m) core[p] = 0;
  }
  const out = new Uint8Array(N);
  const st = new Int32Array(N);
  let sp = 0;
  const seed = (p) => { if (!core[p] && !out[p]) { out[p] = 1; st[sp++] = p; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (sp) {
    const p = st[--sp], x = p % w;
    if (x > 0) seed(p - 1); if (x < w - 1) seed(p + 1); if (p >= w) seed(p - w); if (p < N - w) seed(p + w);
  }
  for (let p = 0; p < N; p++) if (!out[p]) core[p] = 1;
  const D2 = edt2(core, w, h);
  // profil per jarak dari inti: bagian terang (lum >= latar - 12) per pita 1 px
  const long = Math.max(w, h);
  const K = Math.max(8, Math.round(long / 50));
  const tot = new Float64Array(K + 1), bright = new Float64Array(K + 1);
  for (let p = 0; p < N; p++) {
    if (core[p]) continue;
    const dd = Math.sqrt(D2[p]);
    if (dd > K + 0.5) continue;
    const k = Math.min(K, Math.max(1, Math.round(dd)));
    tot[k]++;
    if (lum(p * 4) >= bgL - 30) bright[k]++;
  }
  const frac = (k) => (tot[k] ? bright[k] / tot[k] : 1);
  // Profil "tidak gelap" (lum >= latar - 30): pita 1 = antialias garis tepi, lalu naik di pinggiran krem, turun lagi di
  // bayangan, lalu naik ke 1 di latar. d = puncak awal (lebar pinggiran). Stiker garpu/kalkun: 0,32 / 0,46 / 0,42 / 0,37 ...
  const prof = Array.from({ length: K }, (_, k) => +frac(k + 1).toFixed(2));
  const early = Math.max(3, Math.round(K / 4));
  // puncak lokal pertama (bukan maksimum jendela: setelah bayangan profil naik lagi perlahan ke latar)
  let d = 1;
  while (d < early && frac(d + 1) > frac(d) + 0.005) d++;
  let dip = 1, after = 0;
  for (let k = d + 1; k <= K; k++) { dip = Math.min(dip, frac(k)); after = Math.max(after, frac(k)); }
  // perlu: ada bayangan (turun setelah puncak), bayangan berakhir (kembali ke latar), puncak bukan di ujung jendela awal
  if (d >= early || frac(d) - dip < 0.04 || after < 0.93) return { applied: false, prof };
  const d2 = (d + 0.5) * (d + 0.5), reach2 = (K + 0.5) * (K + 0.5);
  let added = 0, removed = 0;
  const rim = new Uint8Array(N);
  for (let p = 0; p < N; p++) {
    if (core[p]) { if (mask[p]) { mask[p] = 0; added++; } continue; }
    const v = D2[p];
    if (v <= d2) { rim[p] = 1; if (mask[p]) { mask[p] = 0; added++; } continue; }
    if (v > reach2 || mask[p]) continue;
    // di luar pinggiran: hanya bayangan (abu/krem rendah kroma, tidak lebih terang dari latar) yang dibuang
    const i = p * 4;
    if (chroma(i) <= bgC + 18 && lum(i) <= bgL + 4 && lum(i) >= bgL - 120) { mask[p] = 1; removed++; }
  }
  return { applied: true, width: d, added, removed, prof, rim };
}
