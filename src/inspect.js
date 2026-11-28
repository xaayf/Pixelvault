// Alat inspeksi hasil Auto-Trace (murni JS, bisa diuji di Node):
// - outlineSvg: tampilan Outline seperti Ctrl+Y Illustrator (garis path tanpa isi + titik jangkar).
// - findHotspots: bagian hasil trace yang menyimpang jelas dari sumber (benjol, cuil, gerigi) untuk dicek dari dekat.
// - adobeChecklist: daftar periksa sebelum unggah ke Adobe Stock.

// SVG Outline untuk disisipkan langsung ke DOM (bukan <img>): vector-effect non-scaling-stroke baru konstan di layar
// bila SVG-nya bagian dokumen. Titik jangkar = subpath panjang nol dengan ujung bulat, jadi ukurannya juga tetap saat zoom.
export function outlineSvg(svg, { stroke = '#0891b2', node = '#e11d48', nodes = true } = {}) {
  const vb = (svg.match(/viewBox="([^"]+)"/) || [])[1] || '0 0 100 100';
  const [, , W, H] = vb.split(/\s+/).map(Number);
  let body = svg.replace(/^[\s\S]*?<svg\b[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  body = body.replace(/<path\b([^>]*?)\s*\/>/g, (m, attrs) => {
    const d = (attrs.match(/\bd="([^"]*)"/) || [])[1];
    if (!d) return '';
    let out = `<path fill="none" stroke="${stroke}" stroke-width="1" vector-effect="non-scaling-stroke" d="${d}" />`;
    if (nodes) {
      const pts = anchors(d);
      if (pts.length) {
        const dd = pts.map(([x, y]) => `M${x} ${y}l0 0`).join('');
        out += `<path fill="none" stroke="${node}" stroke-width="3.5" stroke-linecap="round" vector-effect="non-scaling-stroke" d="${dd}" />`;
      }
    }
    return out;
  });
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" style="display:block;background:#fff">${body}</svg>`, W, H };
}

// titik jangkar = titik akhir tiap perintah M/L/C/Q (titik kendali Bezier tidak dihitung)
export function anchors(d) {
  const out = [];
  const re = /([MLCQ])([^MLCQZ]*)/g;
  let m;
  while ((m = re.exec(d))) {
    const n = m[2].trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (n.length >= 2) out.push([n[n.length - 2], n[n.length - 1]]);
  }
  return out;
}

// Bagian rawan. a = render SVG di latar putih, b = sumber di posisi tata letak yang sama (RGBA, W x H).
// Yang dicari bentuk, bukan warna (warna emas rata vs gradasi sumber memang beda dan bukan cacat):
// - tepi palsu: batas warna di hasil trace yang tidak punya tepi sumber dalam 2,5 px (cuilan, batas corak di dalam garis,
//   benjolan). Tepi sumber dicari dengan ambang rendah berjarak 2 px supaya garis emas pucat di atas krem tetap terbaca.
// - tepi hilang: tepi kuat di sumber (dekat objek) yang tidak punya tepi hasil trace dalam 2,5 px (garis tipis tertelan).
// Gelombang < 2 px tidak tertangkap di sini; untuk itu pakai mode Outline dan zoom.
export function findHotspots(a, b, W, H, { max = 8, tol = 2.5, minPx = 8 } = {}) {
  const N = W * H;
  const obj = new Uint8Array(N);
  for (let p = 0; p < N; p++) { const i = p * 4; if (a[i] < 250 || a[i + 1] < 250 || a[i + 2] < 250) obj[p] = 1; }
  const near = dilate(obj, W, H, 4);
  const er = edgeMap(a, W, H, 30, 1, near);
  const esSoft = edgeMap(b, W, H, 12, 2, near);
  const esStrong = edgeMap(b, W, H, 40, 1, near);
  const Ds = distMap(esSoft, W, H), Dr = distMap(er, W, H);
  const bad = new Uint8Array(N);
  let fake = 0, lost = 0;
  for (let p = 0; p < N; p++) {
    if (er[p] && Ds[p] > tol) { bad[p] = 1; fake++; }
    else if (esStrong[p] && Dr[p] > tol) { bad[p] = 1; lost++; }
  }
  const long = Math.max(W, H);
  const g = Math.max(12, Math.round(long / 40));
  const gx = Math.ceil(W / g), gy = Math.ceil(H / g);
  const cnt = new Int32Array(gx * gy);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (bad[y * W + x]) cnt[((y / g) | 0) * gx + ((x / g) | 0)]++;
  const need = minPx;
  const cells = [];
  for (let c = 0; c < cnt.length; c++) if (cnt[c] >= need) cells.push(c);
  cells.sort((p, q) => cnt[q] - cnt[p]);
  const picked = [];
  for (const c of cells) {
    const cx = c % gx, cy = (c / gx) | 0;
    if (picked.some((s) => Math.abs(s.cx - cx) <= 1 && Math.abs(s.cy - cy) <= 1)) continue;
    // kotak = sel + tetangganya yang juga bermasalah, dilebarkan setengah sel
    let x0 = cx, x1 = cx, y0 = cy, y1 = cy, sum = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = cx + dx, Y = cy + dy;
      if (X < 0 || Y < 0 || X >= gx || Y >= gy) continue;
      const v = cnt[Y * gx + X];
      sum += v;
      if (v >= need / 2) { x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); }
    }
    const bx = Math.max(0, x0 * g - g / 2), by = Math.max(0, y0 * g - g / 2);
    picked.push({ cx, cy, x: bx, y: by, w: Math.min(W, (x1 + 1) * g + g / 2) - bx, h: Math.min(H, (y1 + 1) * g + g / 2) - by, score: sum });
    if (picked.length >= max) break;
  }
  return { spots: picked.map(({ cx, cy, ...s }) => s), fake, lost, more: Math.max(0, cells.length - picked.length), cell: g };
}

// tepi: piksel yang selisih kanal terbesarnya ke tetangga berjarak span > T (hanya di dalam mask)
function edgeMap(a, W, H, T, span, mask) {
  const e = new Uint8Array(W * H);
  for (let y = 0; y < H - span; y++) {
    for (let x = 0; x < W - span; x++) {
      const p = y * W + x;
      if (!mask[p]) continue;
      const i = p * 4;
      for (const q of [p + span, p + W * span]) {
        const j = q * 4;
        const d = Math.max(Math.abs(a[i] - a[j]), Math.abs(a[i + 1] - a[j + 1]), Math.abs(a[i + 2] - a[j + 2]));
        if (d > T) { e[p] = 1; e[q] = 1; }
      }
    }
  }
  return e;
}

// jarak chamfer (1, akar 2) ke piksel tepi terdekat
function distMap(e, W, H) {
  const D = new Float32Array(W * H).fill(1e9);
  for (let p = 0; p < W * H; p++) if (e[p]) D[p] = 0;
  const s = Math.SQRT2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x; let v = D[p];
    if (x > 0) v = Math.min(v, D[p - 1] + 1);
    if (y > 0) { v = Math.min(v, D[p - W] + 1); if (x > 0) v = Math.min(v, D[p - W - 1] + s); if (x < W - 1) v = Math.min(v, D[p - W + 1] + s); }
    D[p] = v;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const p = y * W + x; let v = D[p];
    if (x < W - 1) v = Math.min(v, D[p + 1] + 1);
    if (y < H - 1) { v = Math.min(v, D[p + W] + 1); if (x < W - 1) v = Math.min(v, D[p + W + 1] + s); if (x > 0) v = Math.min(v, D[p + W - 1] + s); }
    D[p] = v;
  }
  return D;
}

function dilate(src, W, H, r) {
  const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    let last = -1e9;
    for (let x = 0; x < W; x++) { if (src[y * W + x]) last = x; if (x - last <= r) tmp[y * W + x] = 1; }
    last = 1e9;
    for (let x = W - 1; x >= 0; x--) { if (src[y * W + x]) last = x; if (last - x <= r) tmp[y * W + x] = 1; }
  }
  for (let x = 0; x < W; x++) {
    let last = -1e9;
    for (let y = 0; y < H; y++) { if (tmp[y * W + x]) last = y; if (y - last <= r) out[y * W + x] = 1; }
    last = 1e9;
    for (let y = H - 1; y >= 0; y--) { if (tmp[y * W + x]) last = y; if (last - y <= r) out[y * W + x] = 1; }
  }
  return out;
}

// path tertutup: tiap subpath (M) diakhiri Z
export function openSubpaths(svg) {
  let open = 0;
  for (const m of svg.matchAll(/\bd="([^"]*)"/g)) {
    const subs = m[1].split(/(?=M)/).filter((s) => s.trim());
    for (const s of subs) if (!/Z\s*$/i.test(s.trim())) open++;
  }
  return open;
}

// Daftar periksa Adobe Stock. auto: dicek aplikasi. manual: harus dicentang pengguna (tidak bisa dicek dari file).
export function adobeChecklist(result, { maxNodes, maxColors }) {
  const st = result.stats;
  const objColorsOk = result.objects.every((o) => o.stats.colors <= maxColors);
  const open = openSubpaths(result.svg);
  const spots = result.hotspots?.spots?.length ?? null;
  const auto = [
    { id: 'fmt', ok: true, label: 'Format SVG (diterima Adobe bersama AI/EPS)' },
    { id: 'raster', ok: !st.hasRaster, label: st.hasRaster ? 'Ada gambar raster tertanam' : 'Tanpa gambar raster tertanam' },
    { id: 'fx', ok: !st.hasEffects, label: st.hasEffects ? 'Ada efek (filter/mask/transparansi/gradasi radial)' : 'Tanpa efek (filter/mask/transparansi)' },
    { id: 'closed', ok: open === 0, label: open === 0 ? 'Semua path tertutup' : `${open} path belum tertutup` },
    { id: 'nodes', ok: st.nodes <= maxNodes, label: `${st.nodes} titik (batas ${maxNodes})` },
    { id: 'colors', ok: objColorsOk, label: objColorsOk ? `Warna per objek <= ${maxColors}` : `Ada objek dengan warna > ${maxColors}` },
    { id: 'diff', ok: result.diff == null || result.diff <= 0.09, label: result.diff == null ? 'Selisih dari asli tidak terukur' : `Selisih dari asli ${(result.diff * 100).toFixed(1)}%` },
    { id: 'spots', ok: spots === 0, warn: spots > 0, label: spots == null ? 'Bagian rawan tidak terukur' : spots === 0 ? 'Tidak ada bagian rawan' : `${spots} bagian rawan, cek dari dekat` }
  ];
  const manual = [
    { id: 'look', label: 'Sudah cek bagian rawan + mode Outline di zoom 8x' },
    { id: 'ai', label: 'Saat unggah: centang "Created using generative AI tools"' },
    { id: 'meta', label: 'Judul & keyword tanpa nama merek, seniman, atau karakter' }
  ];
  return { auto, manual };
}

// ---------- SVG dari luar (Illustrator Image Trace, vectorizer online, PixelVault lama) ----------
// Analisis berbasis teks supaya bisa diuji di Node. Menghitung semua bentuk (path, polygon, rect, ...), bukan hanya
// <path/> tertutup sendiri seperti analyzeSvg. Titik = titik akhir tiap ruas (argumen implisit ikut dihitung).
const ARGS = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
export function pathStats(d) {
  let nodes = 0, sub = 0, closed = 0;
  const re = /([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g;
  let m;
  while ((m = re.exec(d))) {
    const c = m[1].toLowerCase();
    if (c === 'z') { closed++; continue; }
    const n = (m[2].match(/-?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) || []).length;
    const segs = Math.max(1, Math.floor(n / ARGS[c]));
    if (c === 'm') sub++;
    nodes += segs;
  }
  return { nodes, sub, open: Math.max(0, sub - closed) };
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  if (m) return m[2] ?? m[3];
  const st = tag.match(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/i);
  if (st) { const s = (st[2] ?? st[3]).match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'i')); if (s) return s[1].trim(); }
  return null;
};

export function analyzeForeignSvg(svg) {
  const root = (svg.match(/<svg\b[^>]*>/i) || [''])[0];
  if (!root) throw new Error('Bukan file SVG');
  let vb = attr(root, 'viewBox');
  let W, H, ox = 0, oy = 0;
  if (vb) { [ox, oy, W, H] = vb.trim().split(/[\s,]+/).map(Number); }
  else {
    W = parseFloat(attr(root, 'width')) || 0; H = parseFloat(attr(root, 'height')) || 0;
    if (!W || !H) throw new Error('SVG tanpa viewBox dan tanpa ukuran');
    vb = `0 0 ${W} ${H}`;
  }
  const shapes = svg.match(/<(path|polygon|polyline|rect|circle|ellipse|line)\b[^>]*>/gi) || [];
  const fills = new Set();
  let nodes = 0, open = 0, strokes = 0;
  for (const t of shapes) {
    const tag = t.match(/^<(\w+)/)[1].toLowerCase();
    const fill = attr(t, 'fill');
    const stroke = attr(t, 'stroke');
    const filled = !(fill && /^none$/i.test(fill));
    if (filled) fills.add((fill || '#000').toLowerCase());
    if (stroke && !/^none$/i.test(stroke)) { strokes++; fills.add(stroke.toLowerCase()); }
    if (tag === 'path') {
      const st = pathStats(attr(t, 'd') || '');
      nodes += st.nodes;
      if (filled) open += st.open;
    } else if (tag === 'polygon' || tag === 'polyline') {
      nodes += Math.floor(((attr(t, 'points') || '').match(/-?[\d.]+(?:e[-+]?\d+)?/gi) || []).length / 2);
      if (tag === 'polyline' && filled) open++;
    } else nodes += tag === 'line' ? 2 : 4;
  }
  const hasRaster = /<image\b/i.test(svg);
  const hasEffects = /<(?:filter|mask|clipPath|radialGradient)\b/i.test(svg) || /(?:^|[\s;"'])(?:fill-)?opacity\s*[:=]\s*["']?(?!1(?:\.0*)?["';\s])0?\.\d/i.test(svg);
  const hasText = /<text\b/i.test(svg);
  const gradients = (svg.match(/<linearGradient\b/gi) || []).length;
  return { W, H, ox, oy, viewBox: vb, shapes: shapes.length, nodes, colors: fills.size, open, strokes, hasRaster, hasEffects, hasText, gradients, bytes: svg.length };
}

// Daftar periksa untuk SVG unggahan (tanpa data trace)
export function svgChecklist(st, { maxNodes, maxColors, hotspots = null }) {
  const spots = hotspots ? hotspots.spots.length : null;
  const auto = [
    { id: 'fmt', ok: true, label: 'Format SVG (diterima Adobe bersama AI/EPS)' },
    { id: 'raster', ok: !st.hasRaster, label: st.hasRaster ? 'Ada gambar raster tertanam (Adobe menolak)' : 'Tanpa gambar raster tertanam' },
    { id: 'fx', ok: !st.hasEffects, label: st.hasEffects ? 'Ada efek (filter/mask/clip/transparansi/gradasi radial)' : 'Tanpa efek (filter/mask/transparansi)' },
    { id: 'text', ok: !st.hasText, label: st.hasText ? 'Ada teks hidup; ubah ke outline (Create Outlines)' : 'Tanpa teks hidup' },
    { id: 'closed', ok: st.open === 0, label: st.open === 0 ? 'Semua bidang isi tertutup' : `${st.open} bidang isi belum tertutup` },
    { id: 'nodes', ok: st.nodes <= maxNodes, label: `${st.nodes} titik (batas ${maxNodes})` },
    { id: 'colors', ok: st.colors <= maxColors, label: `${st.colors} warna (batas ${maxColors})` },
    { id: 'spots', ok: spots === 0, label: spots == null ? 'Bagian rawan: unggah gambar asli (PNG/JPG) untuk mengecek' : spots === 0 ? 'Tidak ada bagian rawan' : `${spots} bagian rawan, cek dari dekat` }
  ];
  const manual = [
    { id: 'look', label: 'Sudah cek bagian rawan + mode Outline di zoom 8x' },
    { id: 'ai', label: 'Saat unggah: centang "Created using generative AI tools"' },
    { id: 'meta', label: 'Judul & keyword tanpa nama merek, seniman, atau karakter' }
  ];
  return { auto, manual };
}
