// Pecah SVG: satu SVG berisi banyak objek -> satu SVG per objek, tanpa trace ulang (kurva asli utuh).
// Cara kerja: SVG dipasang di DOM tersembunyi berukuran sama dengan viewBox (1 unit = 1 px), tiap elemen gambar (dan tiap
// subpath dari path majemuk) diukur kotak pembatasnya di koordinat akar, lalu dikelompokkan: kotak yang bertumpang
// tindih atau berjarak <= celah digabung (union-find). Tiap kelompok = satu objek. Keluarannya klon SVG asli yang hanya
// menyisakan elemen kelompok itu (struktur grup, transform, style, defs tetap), dengan viewBox dirapatkan ke objek.
// Butuh DOM browser (getBoundingClientRect), jadi tidak jalan di Web Worker.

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

// Kembalikan daftar subpath, masing-masing string d absolut yang berdiri sendiri.
export function splitSubpaths(d) {
  const t = tokenizeArcSafe(d || '');
  const subs = [];
  let cur = '';
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '', i = 0;
  const f = (v) => +v.toFixed(3);
  while (i < t.length) {
    if (typeof t[i] === 'string') { cmd = t[i++]; if (cmd === 'Z' || cmd === 'z') { cur += ' Z'; x = sx; y = sy; continue; } }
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
        if (cur) subs.push(cur);
        cur = `M ${f(nx)} ${f(ny)}`;
        x = sx = nx; y = sy = ny;
        cmd = rel ? 'l' : 'L'; // pasangan berikutnya setelah M adalah L
        break;
      }
      case 'L': { x = rel ? x + a[0] : a[0]; y = rel ? y + a[1] : a[1]; cur += ` L ${f(x)} ${f(y)}`; break; }
      case 'H': { x = rel ? x + a[0] : a[0]; cur += ` L ${f(x)} ${f(y)}`; break; }
      case 'V': { y = rel ? y + a[0] : a[0]; cur += ` L ${f(x)} ${f(y)}`; break; }
      case 'C': {
        const p = rel ? [x + a[0], y + a[1], x + a[2], y + a[3], x + a[4], y + a[5]] : a;
        cur += ` C ${p.map(f).join(' ')}`; x = p[4]; y = p[5]; break;
      }
      case 'S': case 'Q': {
        const p = rel ? [x + a[0], y + a[1], x + a[2], y + a[3]] : a;
        cur += ` ${C} ${p.map(f).join(' ')}`; x = p[2]; y = p[3]; break;
      }
      case 'T': { x = rel ? x + a[0] : a[0]; y = rel ? y + a[1] : a[1]; cur += ` T ${f(x)} ${f(y)}`; break; }
      case 'A': {
        const ex = rel ? x + a[5] : a[5], ey = rel ? y + a[6] : a[6];
        cur += ` A ${f(a[0])} ${f(a[1])} ${f(a[2])} ${a[3] ? 1 : 0} ${a[4] ? 1 : 0} ${f(ex)} ${f(ey)}`; x = ex; y = ey; break;
      }
      default: break;
    }
  }
  if (cur) subs.push(cur);
  // S/T setelah pemecahan masih merujuk titik kontrol sebelumnya di subpath yang sama, jadi aman (subpath tidak dipotong di tengah).
  return subs;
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
    const base = live.getBoundingClientRect();
    const sx = vb[2] / (base.width || vb[2]), sy = vb[3] / (base.height || vb[3]);
    const toBox = (r) => ({ x0: vb[0] + (r.left - base.left) * sx, y0: vb[1] + (r.top - base.top) * sy, x1: vb[0] + (r.right - base.left) * sx, y1: vb[1] + (r.bottom - base.top) * sy });
    const fillOf = (el) => {
      const m = (getComputedStyle(el).fill || '').match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
      return m ? [+m[1], +m[2], +m[3]] : null;
    };
    const liveEls = [...live.querySelectorAll('*')];
    const docEls = [...root.querySelectorAll('*')];
    const pieces = [];
    liveEls.forEach((el, k) => {
      if (!GRAPHIC.has(el.localName) || isSkipped(el, live)) return;
      const docEl = docEls[k];
      if (el.localName === 'path') {
        const subs = splitSubpaths(el.getAttribute('d'));
        if (subs.length > 1) {
          const tmp = el.cloneNode(false);
          el.parentNode.insertBefore(tmp, el);
          subs.forEach((d, si) => {
            tmp.setAttribute('d', d);
            const r = tmp.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) pieces.push({ el: docEl, sub: si, d, box: toBox(r), fill: fillOf(el) });
          });
          tmp.remove();
          return;
        }
      }
      const r = el.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) pieces.push({ el: docEl, sub: -1, box: toBox(r), fill: fillOf(el) });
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

// ---------- objek dari hasil render ----------
// SVG dirender jadi gambar (sisi panjang ~1600 px), lalu latar dan objek dicari dengan mesin yang sama seperti Auto-Trace.
// Ini tahan terhadap SVG hasil tracer lain yang ikut men-trace latar putih menjadi potongan besar yang menyambung ke semua
// objek (dengan metode kotak saja semuanya jadi satu objek).
async function rasterObjects(svgText, vb, gapRel) {
  const long = 1600;
  const k = long / Math.max(vb[2], vb[3]);
  const RW = Math.max(1, Math.round(vb[2] * k)), RH = Math.max(1, Math.round(vb[3] * k));
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = doc.documentElement;
  root.setAttribute('width', String(RW));
  root.setAttribute('height', String(RH));
  root.setAttribute('viewBox', vb.join(' '));
  root.setAttribute('preserveAspectRatio', 'none');
  if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVGNS);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }));
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('render gagal')); i.src = url; });
    const c = document.createElement('canvas');
    c.width = RW; c.height = RH;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, RW, RH);
    ctx.drawImage(img, 0, 0, RW, RH);
    const imgd = ctx.getImageData(0, 0, RW, RH);
    const bg = detectBackground(imgd, { tol: 10, shadow: false });
    // dilasi dari kedua sisi: celah g tertutup bila r >= g/2
    const sep = separateObjects(bg.mask, RW, RH, { dilate: Math.max(1, (gapRel * long) / 2) });
    // warna latar = median piksel tepi
    const rs = [], gs = [], bs = [];
    const d = imgd.data;
    const sample = (x, y) => { const i = (y * RW + x) * 4; rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]); };
    for (let x = 0; x < RW; x += 2) { sample(x, 0); sample(x, RH - 1); }
    for (let y = 0; y < RH; y += 2) { sample(0, y); sample(RW - 1, y); }
    const med = (a) => a.sort((u, v) => u - v)[a.length >> 1];
    const sx = vb[2] / RW, sy = vb[3] / RH;
    const objects = sep.objects.map((o) => ({
      box: { x0: vb[0] + (o.x - 1) * sx, y0: vb[1] + (o.y - 1) * sy, x1: vb[0] + (o.x + o.w + 1) * sx, y1: vb[1] + (o.y + o.h + 1) * sy }
    }));
    return { objects, bgColor: [med(rs), med(gs), med(bs)] };
  } finally {
    URL.revokeObjectURL(url);
  }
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
  const bgPieces = dropBackground ? all.filter((p) => area(p.box) >= 0.85 * canvasArea) : [];
  let pieces = all.filter((p) => !bgPieces.includes(p));
  if (pieces.length === 0) throw new Error('Tidak ada objek yang bisa dipisah');
  let list = null;
  let ras = null;
  try { ras = await rasterObjects(svgText, vb, gapRel); } catch { ras = null; }
  if (ras && ras.objects.length >= 2) {
    // Tiap potongan masuk ke objek render yang kotaknya paling banyak ia timpa. Potongan sewarna latar yang menimpa >= 2
    // objek (latar putih di sela-sela objek) atau tidak menimpa objek mana pun dianggap latar.
    const bc = ras.bgColor;
    const nearBg = (f) => f && Math.abs(f[0] - bc[0]) + Math.abs(f[1] - bc[1]) + Math.abs(f[2] - bc[2]) <= 36;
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
      if (dropBackground && nearBg(p.fill) && (hits >= 2 || best < 0)) { bgPieces.push(p); return; }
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
