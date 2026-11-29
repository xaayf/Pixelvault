import React, { useEffect, useMemo, useRef, useState } from 'react';
import { UploadCloud, Loader2, AlertTriangle, CheckCircle2, ScanSearch, PenTool, ListChecks, Square, CheckSquare, X, Image as ImageIcon, FileCode2 } from 'lucide-react';
import { analyzeForeignSvg, svgChecklist, findHotspots, matchObject } from './inspect.js';
import { DEFAULT_LIMITS, analyzeImage, detectBackground, separateObjects } from './vectorize.js';
import { loadImage } from './traceRunner.js';
import { fitArtboard, objName, ADOBE } from './adobe.js';

const ZOOMS = [1, 2, 4, 8];
const CHECKER = {
  backgroundImage:
    'linear-gradient(45deg,#8883 25%,transparent 25%),linear-gradient(-45deg,#8883 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#8883 75%),linear-gradient(-45deg,transparent 75%,#8883 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0'
};
const SVG_NS = 'http://www.w3.org/2000/svg';
const SHAPES = 'path,polygon,polyline,rect,circle,ellipse,line';

// Bersihkan SVG unggahan sebelum disisipkan ke DOM (mode Outline): buang skrip, foreignObject, tautan, dan atribut on*.
function parseSafe(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) throw new Error('File SVG tidak bisa dibaca');
  doc.querySelectorAll('script,foreignObject,a,iframe,use[href^="http"]').forEach((n) => n.remove());
  doc.querySelectorAll('*').forEach((n) => {
    [...n.attributes].forEach((a) => { if (/^on/i.test(a.name) || (/href$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name); });
  });
  return { doc, svg };
}

// kotak pembatas piksel yang bukan latar terang (sudut kiri atas = warna latar)
function bbox(d, W, H) {
  const br = d[0], bg = d[1], bb = d[2];
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb) < 36) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// SVG untuk dirender ke kanvas: ukuran eksplisit supaya browser tidak memakai 300x150 bawaan
function sizedSvg(text, W, H, viewBox) {
  const { doc, svg } = parseSafe(text);
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('preserveAspectRatio', 'none');
  return new XMLSerializer().serializeToString(doc);
}

// Outline: semua bentuk tanpa isi, garis 1 px layar; titik jangkar path/polygon sebagai subpath panjang nol di induk yang sama
function outlineMarkup(text, viewBox) {
  const { doc, svg } = parseSafe(text);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('style', 'display:block;background:#fff');
  doc.querySelectorAll('image').forEach((n) => n.setAttribute('opacity', '0.25'));
  doc.querySelectorAll('filter,mask,clipPath').forEach((n) => n.remove());
  doc.querySelectorAll('[filter],[mask],[clip-path]').forEach((n) => { n.removeAttribute('filter'); n.removeAttribute('mask'); n.removeAttribute('clip-path'); });
  doc.querySelectorAll(SHAPES).forEach((n) => {
    n.removeAttribute('style');
    n.setAttribute('fill', 'none');
    n.setAttribute('stroke', '#0891b2');
    n.setAttribute('stroke-width', '1');
    n.setAttribute('vector-effect', 'non-scaling-stroke');
    n.removeAttribute('opacity');
    let pts = [];
    const tag = n.nodeName.toLowerCase();
    if (tag === 'path') pts = anchorsAny(n.getAttribute('d') || '');
    else if (tag === 'polygon' || tag === 'polyline') {
      const v = (n.getAttribute('points') || '').match(/-?[\d.]+(?:e[-+]?\d+)?/gi) || [];
      for (let i = 0; i + 1 < v.length; i += 2) pts.push([+v[i], +v[i + 1]]);
    }
    if (pts.length) {
      const dot = doc.createElementNS(SVG_NS, 'path');
      dot.setAttribute('d', pts.map(([x, y]) => `M${x} ${y}l0 0`).join(''));
      dot.setAttribute('fill', 'none');
      dot.setAttribute('stroke', '#e11d48');
      dot.setAttribute('stroke-width', '3.5');
      dot.setAttribute('stroke-linecap', 'round');
      dot.setAttribute('vector-effect', 'non-scaling-stroke');
      const tr = n.getAttribute('transform');
      if (tr) dot.setAttribute('transform', tr);
      n.after(dot);
    }
  });
  doc.querySelectorAll('text').forEach((n) => { n.setAttribute('fill', 'none'); n.setAttribute('stroke', '#0891b2'); n.setAttribute('stroke-width', '0.5'); });
  return new XMLSerializer().serializeToString(svg);
}

// Titik jangkar path apa pun (relatif/absolut, H/V/S/T/A): titik akhir tiap ruas.
function anchorsAny(d) {
  const out = [];
  const N = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7 };
  let x = 0, y = 0, sx = 0, sy = 0;
  const re = /([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g;
  let m;
  while ((m = re.exec(d))) {
    const C = m[1], c = C.toLowerCase(), rel = C === c;
    if (c === 'z') { x = sx; y = sy; continue; }
    const a = (m[2].match(/-?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) || []).map(Number);
    const k = N[c];
    for (let i = 0; i + k <= a.length; i += k) {
      if (c === 'h') x = rel ? x + a[i] : a[i];
      else if (c === 'v') y = rel ? y + a[i] : a[i];
      else { const ex = a[i + k - 2], ey = a[i + k - 1]; x = rel ? x + ex : ex; y = rel ? y + ey : ey; }
      if (c === 'm' && i === 0) { sx = x; sy = y; }
      out.push([+x.toFixed(2), +y.toFixed(2)]);
    }
  }
  return out;
}

// Inspeksi SVG dari mana saja: Outline, zoom 8x, daftar periksa Adobe Stock; bagian rawan bila gambar asli ikut diunggah.
export default function SvgInspect({ isDark }) {
  const [svgFile, setSvgFile] = useState(null); // {name,text,url,stats}
  const [srcFile, setSrcFile] = useState(null); // {name,url}
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [hotspots, setHotspots] = useState(null);
  const [ratioWarn, setRatioWarn] = useState('');
  const [outline, setOutline] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [showSpots, setShowSpots] = useState(true);
  const [focus, setFocus] = useState(-1);
  const [checked, setChecked] = useState({});
  const [maxNodes, setMaxNodes] = useState(DEFAULT_LIMITS.maxNodes);
  const [maxColors, setMaxColors] = useState(DEFAULT_LIMITS.maxColors);
  const boxRef = useRef(null);

  useEffect(() => () => { if (svgFile?.url) URL.revokeObjectURL(svgFile.url); }, [svgFile]);
  useEffect(() => () => { if (srcFile?.url) URL.revokeObjectURL(srcFile.url); }, [srcFile]);

  const pickSvg = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setError('');
    try {
      const text = await f.text();
      const stats = analyzeForeignSvg(text);
      parseSafe(text);
      const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
      setSvgFile({ name: f.name, text, url, stats });
      setOutline(false); setZoom(1); setFocus(-1); setChecked({}); setHotspots(null);
    } catch (err) {
      setError(err.message || 'SVG gagal dibaca');
    }
  };
  const pickSrc = (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setSrcFile({ name: f.name, url: URL.createObjectURL(f) });
  };

  // bagian rawan: render SVG dan gambar asli ke kanvas seukuran (sisi panjang 1600), lalu bandingkan tepinya
  useEffect(() => {
    if (!svgFile || !srcFile) { setHotspots(null); setRatioWarn(''); return undefined; }
    let dead = false;
    setBusy(true);
    (async () => {
      try {
        const st = svgFile.stats;
        const k = 1600 / Math.max(st.W, st.H);
        const W = Math.max(1, Math.round(st.W * k)), H = Math.max(1, Math.round(st.H * k));
        const url = URL.createObjectURL(new Blob([sizedSvg(svgFile.text, W, H, st.viewBox)], { type: 'image/svg+xml' }));
        const [simg, oimg] = await Promise.all([loadImage(url), loadImage(srcFile.url)]);
        URL.revokeObjectURL(url);
        const canvasOf = (w, h) => {
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
          ctx.imageSmoothingQuality = 'high';
          return ctx;
        };
        const sctx = canvasOf(W, H);
        sctx.drawImage(simg, 0, 0, W, H);
        const a = sctx.getImageData(0, 0, W, H).data;
        // Gambar asli diselaraskan lewat kotak pembatas objek (bukan latar), karena SVG hasil trace biasanya dipotong
        // rapat ke objek + margin atau diberi kanvas 3:2/16:9, jadi kanvasnya tidak sama dengan gambar asli.
        const kk = Math.min(1, 1600 / Math.max(oimg.naturalWidth, oimg.naturalHeight));
        const iw = Math.round(oimg.naturalWidth * kk), ih = Math.round(oimg.naturalHeight * kk);
        const octx = canvasOf(iw, ih);
        octx.drawImage(oimg, 0, 0, iw, ih);
        const od = octx.getImageData(0, 0, iw, ih).data;
        const bs = bbox(a, W, H);
        if (!bs) throw new Error('SVG kosong');
        // Objek di gambar asli dipisah dengan cara yang sama seperti saat trace. Kandidat: gabungan semua objek (SVG gabungan
        // vs lembar utuh) dan tiap objek sendiri (SVG satu objek vs lembar berisi banyak ikon). Dipilih yang paling cocok.
        const src = { width: iw, height: ih, data: od };
        const an = analyzeImage(src, { naturalLong: Math.max(oimg.naturalWidth, oimg.naturalHeight) });
        const bgm = detectBackground(src, { tol: an.settings?.bgTol ?? 10, shadow: true, holes: !!an.settings?.holes });
        const sep = separateObjects(bgm.mask, iw, ih);
        const objs = sep.objects.length ? sep.objects : [{ index: 0, x: 0, y: 0, w: iw, h: ih }];
        const all = { index: 0, x: Math.min(...objs.map((o) => o.x)), y: Math.min(...objs.map((o) => o.y)) };
        all.w = Math.max(...objs.map((o) => o.x + o.w)) - all.x;
        all.h = Math.max(...objs.map((o) => o.y + o.h)) - all.y;
        const m = matchObject(a, W, H, bs, sep.labels, objs.length > 1 ? [all, ...objs] : objs, iw, od);
        if (!m || m.iou < 0.6) {
          if (!dead) {
            setHotspots(null);
            setRatioWarn(`Tidak cocok dengan gambar asli (${m ? Math.round(m.iou * 100) : 0}%). Kemungkinan dari gambar lain.`);
          }
          return;
        }
        const bo = m.obj;
        const sc = (bs.w / bo.w + bs.h / bo.h) / 2;
        const which = bo.index === 0 ? 'seluruh gambar' : `objek ${bo.index} dari ${objs.length}`;
        const warn = m.iou < 0.75
          ? `Cocok ke ${which}, tapi hanya ${Math.round(m.iou * 100)}%. Kotak bisa meleset.`
          : objs.length > 1 ? `Cocok ke ${which} (${Math.round(m.iou * 100)}%).` : '';
        const bctx = canvasOf(W, H);
        bctx.drawImage(octx.canvas, bs.x - bo.x * sc, bs.y - bo.y * sc, iw * sc, ih * sc);
        const b = bctx.getImageData(0, 0, W, H).data;
        const hs = findHotspots(a, b, W, H);
        // piksel kanvas -> satuan viewBox (relatif terhadap pojok kiri atas viewBox)
        hs.spots = hs.spots.map((s) => ({ ...s, x: s.x / k, y: s.y / k, w: s.w / k, h: s.h / k }));
        if (!dead) { setHotspots(hs); setRatioWarn(warn); setFocus(-1); }
      } catch (err) {
        if (!dead) { setHotspots(null); setError(err.message || 'Gagal membandingkan dengan gambar asli'); }
      } finally {
        if (!dead) setBusy(false);
      }
    })();
    return () => { dead = true; };
  }, [svgFile, srcFile]);

  const st = svgFile?.stats;
  const spots = hotspots?.spots || [];
  const outlineHtml = useMemo(() => {
    if (!svgFile || !outline) return '';
    try { return outlineMarkup(svgFile.text, svgFile.stats.viewBox); } catch { return ''; }
  }, [svgFile, outline]);
  const checklist = useMemo(() => (st ? svgChecklist(st, { maxNodes, maxColors, hotspots, mismatch: /^Tidak cocok/.test(ratioWarn), svg: svgFile?.text }) : null), [st, maxNodes, maxColors, hotspots, ratioWarn, svgFile]);
  // artboard di luar 15-65 MP: unduh salinan berukuran ~16 MP (isi tidak berubah)
  const saveFitted = () => {
    const blob = new Blob([fitArtboard(svgFile.text)], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = objName(svgFile.name, 1).replace(/_01\.svg$/, `_${ADOBE.targetMP}mp.svg`);
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };
  const focusSpot = (i) => { setShowSpots(true); setZoom(8); setFocus(i); };
  useEffect(() => {
    if (focus < 0 || !st || !spots[focus]) return undefined;
    const id = requestAnimationFrame(() => {
      const box = boxRef.current, inner = box?.firstElementChild;
      if (!box || !inner) return;
      const s = spots[focus], kk = inner.clientWidth / st.W;
      box.scrollLeft = (s.x + s.w / 2) * kk - box.clientWidth / 2;
      box.scrollTop = (s.y + s.h / 2) * kk - box.clientHeight / 2;
    });
    return () => cancelAnimationFrame(id);
  }, [focus, zoom, hotspots]); // eslint-disable-line

  const sub = isDark ? 'text-slate-400' : 'text-slate-500';
  const field = `w-full rounded-lg border px-2 py-2 text-xs ${isDark ? 'bg-slate-950 border-white/10' : 'bg-slate-50 border-slate-200'}`;
  const chip = (ok) => `px-2 py-0.5 rounded-full text-[10px] font-mono border ${ok ? 'border-emerald-500/40 text-emerald-400' : 'border-amber-500/40 text-amber-400'}`;
  const card = `rounded-xl border p-3 space-y-2 ${isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-white/60'}`;

  return (
    <div className="space-y-4">
      <p className={`text-[11px] leading-relaxed ${sub}`}>
        Cek SVG dari tracer mana pun. Tambah gambar asli untuk menandai bagian rawan.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <label className="min-h-[44px] px-3 rounded-xl border border-white/15 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer text-center">
          <FileCode2 className="w-4 h-4 shrink-0" /> {svgFile ? 'Ganti SVG' : 'Pilih SVG'}
          <input type="file" accept=".svg,image/svg+xml" className="hidden" onChange={pickSvg} />
        </label>
        <label className={`min-h-[44px] px-3 rounded-xl border text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer text-center ${srcFile ? 'border-emerald-500/40 text-emerald-400' : 'border-white/15'}`}>
          <ImageIcon className="w-4 h-4 shrink-0" /> {srcFile ? 'Ganti gambar asli' : 'Gambar asli (opsional)'}
          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={pickSrc} />
        </label>
      </div>
      {(svgFile || srcFile) && (
        <div className={`text-[10px] font-mono flex flex-wrap gap-x-3 gap-y-1 ${sub}`}>
          {svgFile && <span>SVG: {svgFile.name}</span>}
          {srcFile && <span className="flex items-center gap-1">Asli: {srcFile.name}<button aria-label="Lepas gambar asli" onClick={() => setSrcFile(null)} className="p-1"><X className="w-3 h-3" /></button></span>}
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}

      {!svgFile ? (
        <div className={`py-10 text-center text-xs ${sub}`}><UploadCloud className="w-5 h-5 mx-auto mb-2 opacity-60" />Pilih file SVG yang mau dicek.</div>
      ) : (
        <>
          <div className="space-y-1">
            <div className={`text-[10px] uppercase tracking-wider flex items-center gap-1.5 ${sub}`}>
              SVG {busy && <><Loader2 className="w-3 h-3 animate-spin" /> membandingkan dengan gambar asli...</>}
            </div>
            <div ref={boxRef} className={`rounded-xl border border-white/10 min-h-[120px] ${zoom > 1 ? 'overflow-auto max-h-[460px]' : 'overflow-hidden'}`} style={CHECKER}>
              <div className="relative mx-auto" style={{ width: zoom > 1 ? `${zoom * 100}%` : `min(100%, ${Math.round((400 * st.W) / st.H)}px)`, aspectRatio: `${st.W} / ${st.H}` }}>
                {outline && outlineHtml
                  ? <div className="absolute inset-0" dangerouslySetInnerHTML={{ __html: outlineHtml }} />
                  : <img src={svgFile.url} alt="svg" className="absolute inset-0 w-full h-full" />}
                {showSpots && spots.map((sp, i) => (
                  <button key={i} type="button" aria-label={`Bagian rawan ${i + 1}`} onClick={() => focusSpot(i)}
                    className={`absolute rounded-md border-2 ${focus === i ? 'border-amber-400 bg-amber-400/10' : 'border-rose-500/90'}`}
                    style={{ left: `${(sp.x / st.W) * 100}%`, top: `${(sp.y / st.H) * 100}%`, width: `${(sp.w / st.W) * 100}%`, height: `${(sp.h / st.H) * 100}%` }}>
                    <span className="absolute -top-[18px] -left-[2px] min-w-[16px] px-1 rounded bg-rose-500 text-white text-[9px] font-bold leading-4">{i + 1}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button onClick={() => setOutline((v) => !v)} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border ${outline ? 'bg-cyan-500 text-slate-950 border-cyan-400' : 'border-white/15'}`}>
                <PenTool className="w-3.5 h-3.5" /> {outline ? 'Outline aktif' : 'Outline'}
              </button>
              <button onClick={() => setZoom((z) => ZOOMS[(ZOOMS.indexOf(z) + 1) % ZOOMS.length])} className="min-h-[36px] px-3 rounded-lg border border-white/15 text-[11px] font-semibold">Perbesar {zoom}x</button>
              {hotspots && (
                <button onClick={() => setShowSpots((v) => !v)} disabled={!spots.length} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border disabled:opacity-60 ${spots.length ? (showSpots ? 'border-rose-500/60 text-rose-300' : 'border-white/15') : 'border-emerald-500/40 text-emerald-400'}`}>
                  <ScanSearch className="w-3.5 h-3.5" /> {spots.length ? `${showSpots ? 'Sembunyikan' : 'Tampilkan'} rawan (${spots.length})` : 'Tidak ada bagian rawan'}
                </button>
              )}
            </div>
            {spots.length > 0 && showSpots && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className={`text-[10px] ${sub}`}>Lihat dari dekat:</span>
                {spots.map((_, i) => (
                  <button key={i} onClick={() => focusSpot(i)} className={`min-h-[32px] min-w-[32px] px-2 rounded-lg text-[11px] font-bold border ${focus === i ? 'bg-amber-400 text-slate-950 border-amber-300' : 'border-rose-500/50 text-rose-300'}`}>{i + 1}</button>
                ))}
              </div>
            )}
            {ratioWarn && (/^Cocok ke [^,]*\(\d+%\)\.$/.test(ratioWarn)
              ? <p className="text-[11px] text-emerald-400 flex gap-1.5"><CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />{ratioWarn}</p>
              : <p className="text-[11px] text-amber-400 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{ratioWarn}</p>)}
            {!srcFile && <p className={`text-[10px] ${sub}`}>Gambar asli boleh lembar utuh; ikonnya dicari otomatis.</p>}
            {spots.length > 0 && showSpots && <p className={`text-[10px] ${sub}`}>Kotak merah: tepi beda dari gambar asli. Ketuk nomor untuk zoom 8x.</p>}
            {outline && <p className={`text-[10px] ${sub}`}>Biru = path, merah = titik jangkar.</p>}
          </div>

          <div className="flex flex-wrap gap-1.5">
            <span className={chip(st.nodes <= maxNodes)}>{st.nodes} titik</span>
            <span className={chip(st.colors <= maxColors)}>{st.colors} warna</span>
            <span className={chip(true)}>{st.shapes} bentuk</span>
            {st.gradients > 0 && <span className={chip(true)}>{st.gradients} gradien</span>}
            <span className={chip(true)}>{(st.bytes / 1024).toFixed(1)} KB</span>
            <span className={chip(!st.hasRaster)}>{st.hasRaster ? 'ada raster' : 'tanpa raster'}</span>
          </div>

          {checklist && (() => {
            const manualDone = checklist.manual.filter((m) => checked[m.id]).length;
            const autoOk = checklist.auto.filter((c) => c.ok).length;
            return (
              <div className={card}>
                <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                  <span className="flex items-center gap-1.5"><ListChecks className="w-4 h-4 text-cyan-400" /> Cek sebelum unggah Adobe Stock</span>
                  <span className={chip(autoOk === checklist.auto.length && manualDone === checklist.manual.length)}>{autoOk + manualDone}/{checklist.auto.length + checklist.manual.length}</span>
                </div>
                <ul className="space-y-1">
                  {checklist.auto.map((c) => (
                    <li key={c.id} className={`text-[11px] flex gap-1.5 ${c.ok ? 'text-emerald-400' : c.id === 'spots' && !hotspots ? sub : 'text-amber-400'}`}>
                      {c.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                      {c.id === 'spots' && spots.length ? <button onClick={() => focusSpot(0)} className="underline text-left">{c.label}</button>
                        : c.id === 'mp' && !c.ok ? <button onClick={saveFitted} className="underline text-left">{c.label}. Unduh versi {ADOBE.targetMP} MP</button> : c.label}
                    </li>
                  ))}
                </ul>
                <div className={`text-[10px] uppercase tracking-wider ${sub}`}>Centang sendiri</div>
                <ul className="space-y-0.5">
                  {checklist.manual.map((m) => (
                    <li key={m.id}>
                      <button onClick={() => setChecked((v) => ({ ...v, [m.id]: !v[m.id] }))} className="w-full min-h-[36px] text-left text-[11px] flex items-center gap-2">
                        {checked[m.id] ? <CheckSquare className="w-4 h-4 shrink-0 text-emerald-400" /> : <Square className={`w-4 h-4 shrink-0 ${sub}`} />}
                        <span className={checked[m.id] ? 'text-emerald-400' : ''}>{m.label}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="grid grid-cols-2 gap-2 text-[11px] pt-1">
                  <label className="space-y-1"><span className={sub}>Maks titik</span>
                    <input type="number" min={1000} step={1000} value={maxNodes} onChange={(e) => setMaxNodes(Math.max(1000, +e.target.value || 1000))} className={field} /></label>
                  <label className="space-y-1"><span className={sub}>Maks warna</span>
                    <input type="number" min={2} max={64} value={maxColors} onChange={(e) => setMaxColors(Math.max(2, +e.target.value || 2))} className={field} /></label>
                </div>
                <p className={`text-[10px] ${sub}`}>Batas = asumsi, bukan angka resmi Adobe.</p>
              </div>
            );
          })()}
        </>
      )}
    </div>
  );
}
