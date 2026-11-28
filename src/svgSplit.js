// Pecah SVG: satu SVG berisi banyak objek -> satu SVG per objek, tanpa trace ulang (kurva asli utuh).
// Cara kerja: SVG dipasang di DOM tersembunyi berukuran sama dengan viewBox (1 unit = 1 px), tiap elemen gambar (dan tiap
// subpath dari path majemuk) diukur kotak pembatasnya di koordinat akar, lalu dikelompokkan: kotak yang bertumpang
// tindih atau berjarak <= celah digabung (union-find). Tiap kelompok = satu objek. Keluarannya klon SVG asli yang hanya
// menyisakan elemen kelompok itu (struktur grup, transform, style, defs tetap), dengan viewBox dirapatkan ke objek.
// Butuh DOM browser (getCTM, getComputedStyle, render ke canvas), jadi tidak jalan di Web Worker.

import { detectBackground, separateObjects } from './vectorize.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const GRAPHIC = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'image', 'use']);
const SKIP_ANCESTORS = new Set(['defs', 'clipPath', 'mask', 'pattern', 'symbol', 'marker', 'linearGradient', 'radialGradient', 'filter', 'metadata', 'title', 'desc', 'style']);

export const SPLIT_RATIOS = {
  asli: { label: 'Asli (rapat ke objek)', value: 0 },
  '1:1': { label: '1:1', value: 1 },
  '3:2': { label: '3:2', value: 3 / 2 },
  '16:9': { label: '16:9', value: 16 / 9 }
};

// ---------- path: ubah ke perintah absolut lalu pecah per subpath ----------
const NARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

function tokenize(d) {
  const out = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(d))) out.push(m[1] ? m[1] : parseFloat(m[2]));
  return out;
}

// Flag busur (A) boleh ditulis rapat "0 01" atau "011"; tokenizer angka biasa salah membacanya. Perbaiki sebelum dipakai.
function tokenizeArcSafe(d) {
  if (!/[Aa]/.test(d)) return tokenize(d);
  const out = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)/y;
  let i = 0, cmd = '', argi = 0;
  while (i < d.length) {
    const ch = d[i];
    if (/[\s,]/.test(ch)) { i++; continue; }
    if ((cmd === 'A' || cmd === 'a') && (argi % 7 === 3 || argi % 7 === 4) && (ch === '0' || ch === '1')) {
      out.push(+ch); i++; argi++; continue;
    }
    re.lastIndex = i;
    const m = re.exec(d);
    if (!m) { i++; continue; }
    if (m[1]) { cmd = m[1]; argi = 0; out.push(m[1]); } else { out.push(parseFloat(m[2])); argi++; }
    i = re.lastIndex;
  }
  return out;
}

// Uraikan d jadi subpath absolut yang berdiri sendiri, plus poligon kasar (kurva disampel) dan kotak pembatas dalam
// koordinat lokal elemen. Dihitung murni di JS: mengukur lewat DOM (sisip elemen sementara + getBoundingClientRect)
// memaksa tata letak ulang seluruh SVG per potongan, dan untuk SVG tracer berisi puluhan ribu path itu makan menit.
export function parsePath(d) {
  const t = tokenizeArcSafe(d || '');
  const subs = [];
  let cur = '', pts = [];
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '', i = 0;
  let lcx = 0, lcy = 0, lqx = 0, lqy = 0, prev = '';
  const f = (v) => +v.toFixed(3);
  const close = () => {
    if (!cur) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < pts.length; k += 2) { const px = pts[k], py = pts[k + 1]; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
    subs.push({ d: cur, pts: Float64Array.from(pts), box: { x0, y0, x1, y1 } });
  };
  const cubic = (x0, y0, a, b, c, e, x3, y3) => {
    for (let k = 1; k <= 4; k++) {
      const u = k / 4, m = 1 - u;
      pts.push(m * m * m * x0 + 3 * m * m * u * a + 3 * m * u * u * c + u * u * u * x3, m * m * m * y0 + 3 * m * m * u * b + 3 * m * u * u * e + u * u * u * y3);
    }
    // titik kontrol ikut kotak (konservatif, murah)
  };
  while (i < t.length) {
    if (typeof t[i] === 'string') { cmd = t[i++]; if (cmd === 'Z' || cmd === 'z') { cur += ' Z'; x = sx; y = sy; prev = 'Z'; continue; } }
    else if (!cmd) { i++; continue; }
    const C = cmd.toUpperCase(), rel = cmd !== C;
    const n = NARGS[C];
    if (n === undefined) { i++; continue; }
    if (n === 0) continue;
    if (i + n > t.length) break;
    const a = t.slice(i, i + n);
    i += n;
    if (a.some((v) => typeof v !== 'number')) break;
    switch (C) {
      case 'M': {
        const nx = rel ? x + a[0] : a[0], ny = rel ? y + a[1] : a[1];
        close();
        cur = `M ${f(nx)} ${f(ny)}`; pts = [nx, ny];
        x = sx = nx; y = sy = ny;
        cmd = rel ? 'l' : 'L'; // pasangan berikutnya setelah M adalah L
        break;
      }
      case 'L': { x = rel ? x + a[0] : a[0]; y = rel ? y + a[1] : a[1]; cur += ` L ${f(x)} ${f(y)}`; pts.push(x, y); break; }
      case 'H': { x = rel ? x + a[0] : a[0]; cur += ` L ${f(x)} ${f(y)}`; pts.push(x, y); break; }
      case 'V': { y = rel ? y + a[0] : a[0]; cur += ` L ${f(x)} ${f(y)}`; pts.push(x, y); break; }
      case 'C': case 'S': {
        let c1x, c1y, c2x, c2y, ex, ey;
        if (C === 'C') {
          const p = rel ? [x + a[0], y + a[1], x + a[2], y + a[3], x + a[4], y + a[5]] : a;
          [c1x, c1y, c2x, c2y, ex, ey] = p;
        } else {
          const p = rel ? [x + a[0], y + a[1], x + a[2], y + a[3]] : a;
          const refl = prev === 'C' || prev === 'S';
          c1x = refl ? 2 * x - lcx : x; c1y = refl ? 2 * y - lcy : y;
          [c2x, c2y, ex, ey] = p;
        }
        cur += ` C ${[c1x, c1y, c2x, c2y, ex, ey].map(f).join(' ')}`;
        cubic(x, y, c1x, c1y, c2x, c2y, ex, ey);
        lcx = c2x; lcy = c2y; x = ex; y = ey;
        break;
      }
      case 'Q': case 'T': {
        let qx, qy, ex, ey;
        if (C === 'Q') { const p = rel ? [x + a[0], y + a[1], x + a[2], y + a[3]] : a; [qx, qy, ex, ey] = p; }
        else { const refl = prev === 'Q' || prev === 'T'; qx = refl ? 2 * x - lqx : x; qy = refl ? 2 * y - lqy : y; ex = rel ? x + a[0] : a[0]; ey = rel ? y + a[1] : a[1]; }
        cur += ` Q ${[qx, qy, ex, ey].map(f).join(' ')}`;
        cubic(x, y, x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey), ex, ey);
        lqx = qx; lqy = qy; x = ex; y = ey;
        break;
      }
      case 'A': {
        const ex = rel ? x + a[5] : a[5], ey = rel ? y + a[6] : a[6];
        cur += ` A ${f(a[0])} ${f(a[1])} ${f(a[2])} ${a[3] ? 1 : 0} ${a[4] ? 1 : 0} ${f(ex)} ${f(ey)}`;
        // busur: titik tengah kasar ke arah sapuan + ujung (cukup untuk kotak dan uji isi)
        const mx = (x + ex) / 2, my = (y + ey) / 2, dx = ex - x, dy = ey - y, L = Math.hypot(dx, dy) || 1;
        const r = Math.min(Math.max(Math.abs(a[0]), Math.abs(a[1])), L / 2 + Math.max(Math.abs(a[0]), Math.abs(a[1])));
        const sg = (a[4] ? 1 : -1) * (a[3] ? 1 : 0.5);
        pts.push(mx - (dy / L) * r * sg, my + (dx / L) * r * sg, ex, ey);
        x = ex; y = ey;
        break;
      }
      default: break;
    }
    prev = C;
  }
  close();
  return subs;
}

export const splitSubpaths = (d) => parsePath(d).map((sp) => sp.d);

// Path majemuk: subpath di dalam subpath lain pada kedalaman ganjil adalah lubang. Lubang selalu ikut nasib induknya
// (dibuang/masuk objek yang sama). Tanpa ini, membuang bagian luar latar putih hasil tracer meninggalkan lubangnya, dan
// lubang berbentuk siluet objek itu tergambar sebagai bidang putih penuh di belakang objek (pinggiran putih, panel jadi putih).
function linkHoles(ps) {
  const area = (b) => (b.x1 - b.x0) * (b.y1 - b.y0);
  const order = ps.map((_, i) => i).sort((i, j) => area(ps[j].lbox) - area(ps[i].lbox));
  const parent = new Int32Array(ps.length).fill(-1);
  for (let a = 0; a < order.length; a++) {
    const s = ps[order[a]], b = s.lbox;
    // induk = subpath terkecil yang memuatnya; kandidat urut dari terbesar, jadi yang terakhir cocok adalah terkecil
    for (let c = 0; c < a; c++) {
      const t = ps[order[c]], tb = t.lbox;
      if (b.x0 < tb.x0 || b.y0 < tb.y0 || b.x1 > tb.x1 || b.y1 > tb.y1) continue;
      if (inPoly(t.pts, s.pts[0], s.pts[1]) || (s.pts.length > 4 && inPoly(t.pts, s.pts[2], s.pts[3]))) parent[order[a]] = order[c];
    }
  }
  const depth = (i) => { let d = 0; for (let p = parent[i]; p >= 0; p = parent[p]) d++; return d; };
  ps.forEach((pc, i) => { if (depth(i) % 2 === 1) pc.hole = ps[parent[i]]; });
}

// titik dalam poligon (aturan genap-ganjil), pts datar [x0,y0,x1,y1,...]
function inPoly(pts, px, py) {
  let ins = false;
  const n = pts.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const yi = pts[i + 1], yj = pts[j + 1];
    if ((yi > py) !== (yj > py) && px < ((pts[j] - pts[i]) * (py - yi)) / (yj - yi) + pts[i]) ins = !ins;
  }
  return ins;
}

// ---------- ukur ----------
function parseViewBox(svg) {
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) return vb;
  const w = parseFloat(svg.getAttribute('width')) || 1000, h = parseFloat(svg.getAttribute('height')) || 1000;
  return [0, 0, w, h];
}

function isSkipped(el, root) {
  for (let p = el.parentNode; p && p !== root; p = p.parentNode) if (p.nodeType === 1 && SKIP_ANCESTORS.has(p.localName)) return true;
  return false;
}

// Muat SVG ke DOM (tersembunyi), kumpulkan potongan + kotak pembatas dalam koordinat viewBox.
function measure(svgText) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.querySelector('parsererror')) throw new Error('Berkas bukan SVG yang valid');
  const vb = parseViewBox(root);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
  const live = document.importNode(root, true);
  live.setAttribute('width', String(vb[2]));
  live.setAttribute('height', String(vb[3]));
  live.setAttribute('viewBox', vb.join(' '));
  live.setAttribute('preserveAspectRatio', 'none');
  live.style.cssText = 'position:absolute;left:0;top:0;overflow:visible';
  host.appendChild(live);
  document.body.appendChild(host);
  try {
    const fillOf = (el) => {
      const m = (getComputedStyle(el).fill || '').match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
      return m ? [+m[1], +m[2], +m[3]] : null;
    };
    const liveEls = [...live.querySelectorAll('*')];
    const docEls = [...root.querySelectorAll('*')];
    const pieces = [];
    const mapBox = (m, b) => {
      const xs = [], ys = [];
      for (const [px, py] of [[b.x0, b.y0], [b.x1, b.y0], [b.x0, b.y1], [b.x1, b.y1]]) { xs.push(m.a * px + m.c * py + m.e + vb[0]); ys.push(m.b * px + m.d * py + m.f + vb[1]); }
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    };
    liveEls.forEach((el, k) => {
      if (!GRAPHIC.has(el.localName) || isSkipped(el, live)) return;
      const docEl = docEls[k];
      const m = el.getCTM();
      if (!m) return;
      const ctm = { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
      const fill = fillOf(el);
      if (el.localName === 'path') {
        const subs = parsePath(el.getAttribute('d')).filter((sp) => sp.box.x1 >= sp.box.x0);
        const ps = subs.map((sp, si) => ({ el: docEl, k, sub: subs.length > 1 ? si : -1, d: sp.d, pts: sp.pts, lbox: sp.box, ctm, box: null, fill, hole: null }));
        if (subs.length > 1) linkHoles(ps);
        ps.forEach((pc) => { pc.box = mapBox(ctm, pc.lbox); pieces.push(pc); });
        return;
      }
      let bb;
      try { bb = el.getBBox(); } catch { return; }
      if (!(bb.width > 0 || bb.height > 0)) return;
      const lb = { x0: bb.x, y0: bb.y, x1: bb.x + bb.width, y1: bb.y + bb.height };
      pieces.push({ el: docEl, k, sub: -1, pts: Float64Array.of(lb.x0, lb.y0, lb.x1, lb.y0, lb.x1, lb.y1, lb.x0, lb.y1), ctm, box: mapBox(ctm, lb), fill });
    });
    // Unit = anak tingkat atas (setelah membuka grup pembungkus tunggal) bila semuanya grup <g>, misalnya objek-1..N
    // dari Auto-Trace. Potongan dalam satu unit selalu satu objek. Dipakai hanya kalau kotak unit hampir tidak saling
    // menimpa; lapisan desain (garis/isi terpisah per lapisan) justru saling menimpa dan diabaikan.
    const hasGraphic = (e) => GRAPHIC.has(e.localName) || [...e.querySelectorAll('*')].some((c) => GRAPHIC.has(c.localName) && !isSkipped(c, root));
    let eff = root;
    for (;;) {
      const kids = [...eff.children].filter((c) => !SKIP_ANCESTORS.has(c.localName) && hasGraphic(c));
      if (kids.length === 1 && kids[0].localName === 'g') { eff = kids[0]; continue; }
      const units = kids.length >= 2 && kids.every((c) => c.localName === 'g') ? kids : null;
      if (units) {
        const unitOf = (el) => { for (let p = el; p && p !== eff; p = p.parentNode) if (p.parentNode === eff) return units.indexOf(p); return -1; };
        pieces.forEach((pc) => { pc.unit = unitOf(pc.el); });
        const ub = units.map((_, ui) => unionBox(pieces.filter((pc) => pc.unit === ui).map((pc) => pc.box)));
        let overlapping = false;
        for (let i = 0; i < ub.length && !overlapping; i++) {
          for (let j = i + 1; j < ub.length; j++) {
            const ix = Math.max(0, Math.min(ub[i].x1, ub[j].x1) - Math.max(ub[i].x0, ub[j].x0));
            const iy = Math.max(0, Math.min(ub[i].y1, ub[j].y1) - Math.max(ub[i].y0, ub[j].y0));
            if (ix * iy > 0.2 * Math.min(area(ub[i]), area(ub[j]))) { overlapping = true; break; }
          }
        }
        if (overlapping) pieces.forEach((pc) => { pc.unit = -1; });
      }
      break;
    }
    return { doc, root, vb, pieces };
  } finally {
    host.remove();
  }
}

// ---------- render ----------
// Render teks SVG ke ImageData (latar putih). hideK: indeks elemen (urutan querySelectorAll('*')) yang disembunyikan.
async function renderSvg(svgText, vb, RW, RH, hideK) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = doc.documentElement;
  root.setAttribute('width', String(RW));
  root.setAttribute('height', String(RH));
  root.setAttribute('viewBox', vb.join(' '));
  root.setAttribute('preserveAspectRatio', 'none');
  if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVGNS);
  if (hideK && hideK.size) { const els = root.querySelectorAll('*'); hideK.forEach((k) => els[k]?.setAttribute('display', 'none')); }
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }));
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('render gagal')); i.src = url; });
    const c = document.createElement('canvas');
    c.width = RW; c.height = RH;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, RW, RH);
    ctx.drawImage(img, 0, 0, RW, RH);
    return ctx.getImageData(0, 0, RW, RH);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Potongan sewarna latar yang terletak di luar garis objek (tepian antialias putih hasil tracer lain, langit putih yang
// tersambung ke latar). Diuji dengan titik sampel di dalam isian potongan (isPointInFill) terhadap mask latar dari render
// tanpa potongan sewarna latar: >= 50% titik jatuh di latar -> potongan latar. Isian putih yang tertutup garis (baju,
// badan tas) tidak terjangkau banjir latar, jadi tetap.
function fringePieces(vb, cand, mask, RW, RH) {
  const out = new Set();
  const kx = RW / vb[2], ky = RH / vb[3];
  cand.forEach((p) => {
    const P = p.pts;
    if (!P || P.length < 6) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < P.length; i += 2) { if (P[i] < x0) x0 = P[i]; if (P[i] > x1) x1 = P[i]; if (P[i + 1] < y0) y0 = P[i + 1]; if (P[i + 1] > y1) y1 = P[i + 1]; }
    if (!(x1 > x0 && y1 > y0)) return;
    const m = p.ctm;
    let hit = 0, inBg = 0;
    for (const n of [8, 20]) {
      hit = 0; inBg = 0;
      for (let j = 0; j < n; j++) {
        const py = y0 + ((j + 0.5) / n) * (y1 - y0);
        for (let i = 0; i < n; i++) {
          const px = x0 + ((i + 0.5) / n) * (x1 - x0);
          if (!inPoly(P, px, py)) continue;
          hit++;
          const X = Math.floor((m.a * px + m.c * py + m.e) * kx), Y = Math.floor((m.b * px + m.d * py + m.f) * ky);
          if (X < 0 || Y < 0 || X >= RW || Y >= RH || mask[Y * RW + X]) inBg++;
        }
      }
      if (hit >= 6) break;
    }
    if (hit > 0 && inBg >= 0.5 * hit) out.add(p);
  });
  return out;
}

// ---------- objek dari hasil render ----------
// SVG dirender jadi gambar (sisi panjang ~1600 px), lalu latar dan objek dicari dengan mesin yang sama seperti Auto-Trace.
// Render pertama hanya untuk warna latar. Render kedua menyembunyikan semua elemen sewarna latar, supaya tepian putih
// hasil tracer lain tidak menjembatani dua objek yang berdekatan.
async function rasterObjects(svgText, vb, gapRel, pieces, dropBackground) {
  const long = 1600;
  const k = long / Math.max(vb[2], vb[3]);
  const RW = Math.max(1, Math.round(vb[2] * k)), RH = Math.max(1, Math.round(vb[3] * k));
  const first = await renderSvg(svgText, vb, RW, RH, null);
  const rs = [], gs = [], bs = [];
  const d = first.data;
  const sample = (x, y) => { const i = (y * RW + x) * 4; rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]); };
  for (let x = 0; x < RW; x += 2) { sample(x, 0); sample(x, RH - 1); }
  for (let y = 0; y < RH; y += 2) { sample(0, y); sample(RW - 1, y); }
  const med = (a) => a.sort((u, v) => u - v)[a.length >> 1];
  const bc = [med(rs), med(gs), med(bs)];
  const nearBg = (f) => !!f && Math.abs(f[0] - bc[0]) + Math.abs(f[1] - bc[1]) + Math.abs(f[2] - bc[2]) <= 36;
  const hideK = new Set();
  if (dropBackground) pieces.forEach((p) => { if (nearBg(p.fill)) hideK.add(p.k); });
  const imgd = hideK.size ? await renderSvg(svgText, vb, RW, RH, hideK) : first;
  const bg = detectBackground(imgd, { tol: 10, shadow: false });
  // dilasi dari kedua sisi: celah g tertutup bila r >= g/2
  const sep = separateObjects(bg.mask, RW, RH, { dilate: Math.max(1, (gapRel * long) / 2) });
  const sx = vb[2] / RW, sy = vb[3] / RH;
  const objects = sep.objects.map((o) => ({
    box: { x0: vb[0] + (o.x - 1) * sx, y0: vb[1] + (o.y - 1) * sy, x1: vb[0] + (o.x + o.w + 1) * sx, y1: vb[1] + (o.y + o.h + 1) * sy }
  }));
  const fringe = dropBackground ? fringePieces(vb, pieces.filter((p) => nearBg(p.fill)), bg.mask, RW, RH) : new Set();
  return { objects, bgColor: bc, nearBg, fringe };
}

const interArea = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

// ---------- kelompokkan ----------
function cluster(boxes, gap, units = []) {
  const n = boxes.length;
  const par = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i) => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
  const firstOfUnit = new Map();
  units.forEach((u, i) => { if (u == null || u < 0) return; if (firstOfUnit.has(u)) par[find(i)] = find(firstOfUnit.get(u)); else firstOfUnit.set(u, i); });
  const near = (a, b) => a.x0 - gap <= b.x1 && b.x0 - gap <= a.x1 && a.y0 - gap <= b.y1 && b.y0 - gap <= a.y1;
  // sapu sepanjang x supaya tidak O(n^2) penuh
  const ord = [...Array(n).keys()].sort((i, j) => boxes[i].x0 - boxes[j].x0);
  for (let a = 0; a < n; a++) {
    const A = boxes[ord[a]];
    for (let b = a + 1; b < n; b++) {
      const B = boxes[ord[b]];
      if (B.x0 - gap > A.x1) break;
      if (near(A, B)) par[find(ord[a])] = find(ord[b]);
    }
  }
  // Ulangi pada kotak gabungan: dua kelompok yang kotaknya kini bersentuhan ikut disatukan.
  for (let changed = true; changed;) {
    changed = false;
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i), b = boxes[i];
      const g = groups.get(r);
      if (!g) groups.set(r, { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
      else { g.x0 = Math.min(g.x0, b.x0); g.y0 = Math.min(g.y0, b.y0); g.x1 = Math.max(g.x1, b.x1); g.y1 = Math.max(g.y1, b.y1); }
    }
    const keys = [...groups.keys()];
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (find(keys[i]) === find(keys[j])) continue;
        if (near(groups.get(keys[i]), groups.get(keys[j]))) { par[find(keys[i])] = find(keys[j]); changed = true; }
      }
    }
  }
  return Array.from({ length: n }, (_, i) => find(i));
}

const unionBox = (bs) => bs.reduce((u, b) => ({ x0: Math.min(u.x0, b.x0), y0: Math.min(u.y0, b.y0), x1: Math.max(u.x1, b.x1), y1: Math.max(u.y1, b.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const area = (b) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);

// ---------- utama ----------
// opts: gapRel (celah gabung relatif sisi terpanjang kanvas), dropBackground (buang bidang yang menutup hampir seluruh
// kanvas), ratio (kunci SPLIT_RATIOS), marginRel, minRel (kelompok yang lebih kecil dari ini relatif kelompok terbesar
// ditempel ke kelompok terdekat, misalnya bintik/sisa).
export async function splitSvg(svgText, { gapRel = 0.005, dropBackground = true, ratio = 'asli', marginRel = 0.04, minRel = 0.003 } = {}) {
  const { doc, root, vb, pieces: all } = measure(svgText);
  const canvasArea = vb[2] * vb[3];
  const bgPieces = dropBackground ? all.filter((p) => !p.hole && area(p.box) >= 0.85 * canvasArea) : [];
  const holes = all.filter((p) => p.hole);
  let pieces = all.filter((p) => !p.hole && !bgPieces.includes(p));
  if (pieces.length === 0) throw new Error('Tidak ada objek yang bisa dipisah');
  let list = null;
  let ras = null;
  try { ras = await rasterObjects(svgText, vb, gapRel, pieces, dropBackground); } catch { ras = null; }
  if (ras && ras.objects.length >= 2) {
    // Tiap potongan masuk ke objek render yang kotaknya paling banyak ia timpa. Potongan sewarna latar yang menimpa >= 2
    // objek (latar putih di sela-sela objek) atau tidak menimpa objek mana pun dianggap latar.
    const { nearBg, fringe } = ras;
    const groupsR = ras.objects.map((o) => ({ pieces: [], box: o.box }));
    const keep = [];
    pieces.forEach((p) => {
      const pa = Math.max(1e-9, area(p.box));
      let best = -1, bi = 0, hits = 0;
      ras.objects.forEach((o, i) => {
        const ia = interArea(p.box, o.box);
        if (ia > 0.1 * pa) hits++;
        if (ia > bi) { bi = ia; best = i; }
      });
      if (dropBackground && (fringe.has(p) || (nearBg(p.fill) && (hits >= 2 || best < 0)))) { bgPieces.push(p); return; }
      if (best < 0) {
        const cx = (p.box.x0 + p.box.x1) / 2, cy = (p.box.y0 + p.box.y1) / 2;
        let bd = Infinity;
        ras.objects.forEach((o, i) => {
          const dx = Math.max(o.box.x0 - cx, 0, cx - o.box.x1), dy = Math.max(o.box.y0 - cy, 0, cy - o.box.y1);
          if (dx * dx + dy * dy < bd) { bd = dx * dx + dy * dy; best = i; }
        });
      }
      groupsR[best].pieces.push(p);
      keep.push(p);
    });
    pieces = keep;
    list = groupsR.filter((g) => g.pieces.length);
  }
  if (!list) list = clusterByBoxes(pieces, vb, gapRel, minRel);
  // lubang ikut induknya (induk lubang selalu bentuk luar karena kedalamannya genap)
  const groupOf = new Map();
  list.forEach((g) => g.pieces.forEach((p) => groupOf.set(p, g)));
  holes.forEach((h) => { const g = groupOf.get(h.hole); if (g) g.pieces.push(h); else bgPieces.push(h); });
  return finish(list, { doc, root, vb, all, bgPieces, ratio, marginRel });
}

function clusterByBoxes(pieces, vb, gapRel, minRel) {
  const gap = Math.max(vb[2], vb[3]) * gapRel;
  const lab = cluster(pieces.map((p) => p.box), gap, pieces.map((p) => p.unit));
  let groups = new Map();
  pieces.forEach((p, i) => { const g = groups.get(lab[i]); if (g) g.push(p); else groups.set(lab[i], [p]); });
  let list = [...groups.values()].map((ps) => ({ pieces: ps, box: unionBox(ps.map((p) => p.box)) }));
  // kelompok mungil (bintik lepas) -> tempel ke kelompok terdekat
  const big = Math.max(...list.map((g) => area(g.box)));
  const tiny = list.filter((g) => area(g.box) < minRel * big);
  list = list.filter((g) => !tiny.includes(g));
  tiny.forEach((t) => {
    const cx = (t.box.x0 + t.box.x1) / 2, cy = (t.box.y0 + t.box.y1) / 2;
    let best = null, bd = Infinity;
    list.forEach((g) => {
      const dx = Math.max(g.box.x0 - cx, 0, cx - g.box.x1), dy = Math.max(g.box.y0 - cy, 0, cy - g.box.y1);
      const dd = dx * dx + dy * dy;
      if (dd < bd) { bd = dd; best = g; }
    });
    if (best) { best.pieces.push(...t.pieces); best.box = unionBox([best.box, t.box]); }
  });
  return list;
}

function finish(list, { doc, root, vb, all, bgPieces, ratio, marginRel }) {
  // urut per baris lalu kiri->kanan
  list.sort((a, b) => a.box.y0 - b.box.y0);
  const rows = [];
  list.forEach((g) => {
    const h = g.box.y1 - g.box.y0;
    const row = rows.find((r) => Math.min(r.y1, g.box.y1) - Math.max(r.y0, g.box.y0) > 0.5 * Math.min(r.y1 - r.y0, h));
    if (row) { row.items.push(g); row.y0 = Math.min(row.y0, g.box.y0); row.y1 = Math.max(row.y1, g.box.y1); } else rows.push({ y0: g.box.y0, y1: g.box.y1, items: [g] });
  });
  list = rows.flatMap((r) => r.items.sort((a, b) => a.box.x0 - b.box.x0));

  // skala keluaran: pertahankan ukuran fisik (px per unit) SVG asli
  const wAttr = parseFloat(root.getAttribute('width'));
  const unit = Number.isFinite(wAttr) && wAttr > 0 && !/%/.test(root.getAttribute('width')) ? wAttr / vb[2] : 1;
  const ratioVal = (SPLIT_RATIOS[ratio] || SPLIT_RATIOS.asli).value;
  const allEls = [...root.querySelectorAll('*')];
  const ser = new XMLSerializer();

  const objects = list.map((g, gi) => {
    const keepWhole = new Set();
    const keepSubs = new Map(); // el -> [d...] (urutan asli)
    g.pieces.forEach((p) => {
      if (p.sub < 0) keepWhole.add(p.el);
      else { const arr = keepSubs.get(p.el) || []; arr.push(p); keepSubs.set(p.el, arr); }
    });
    const clone = root.cloneNode(true);
    const cEls = [...clone.querySelectorAll('*')];
    allEls.forEach((el, k) => {
      if (!GRAPHIC.has(el.localName) || isSkipped(el, root)) return;
      const ce = cEls[k];
      if (keepWhole.has(el)) return;
      const subs = keepSubs.get(el);
      if (subs) { ce.setAttribute('d', subs.sort((a, b) => a.sub - b.sub).map((p) => p.d).join(' ')); return; }
      ce.setAttribute('data-split-remove', '1');
    });
    clone.querySelectorAll('[data-split-remove]').forEach((e) => e.remove());
    // grup yang jadi kosong ikut dibuang
    for (let again = true; again;) {
      again = false;
      clone.querySelectorAll('g, a, switch').forEach((e) => { if (!e.querySelector('*') && !isSkipped(e, clone)) { e.remove(); again = true; } });
    }
    const b = g.box;
    const cw = b.x1 - b.x0, ch = b.y1 - b.y0;
    const m = Math.max(cw, ch) * marginRel;
    let W = cw + 2 * m, H = ch + 2 * m;
    if (ratioVal > 0) { if (W / H > ratioVal) H = W / ratioVal; else W = H * ratioVal; }
    const x = b.x0 - (W - cw) / 2, y = b.y0 - (H - ch) / 2;
    const r3 = (v) => +v.toFixed(3);
    clone.setAttribute('viewBox', `${r3(x)} ${r3(y)} ${r3(W)} ${r3(H)}`);
    clone.setAttribute('width', String(Math.round(W * unit)));
    clone.setAttribute('height', String(Math.round(H * unit)));
    clone.removeAttribute('preserveAspectRatio');
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', SVGNS);
    const svg = `<?xml version="1.0" encoding="UTF-8"?>\n${ser.serializeToString(clone).replace(/>\s*\n(\s*\n)+/g, '>\n')}\n`;
    const elCount = keepWhole.size + keepSubs.size;
    return { index: gi + 1, box: b, svg, parts: g.pieces.length, elements: elCount };
  });
  void doc;
  return { objects, viewBox: vb, background: bgPieces.length, pieces: all.length };
}
