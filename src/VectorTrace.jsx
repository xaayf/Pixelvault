import React, { useEffect, useMemo, useRef, useState } from 'react';
import GlassSelect from './GlassSelect.jsx';
import { Shapes, Loader2, Download, AlertTriangle, CheckCircle2, UploadCloud, Archive, Wand2, Layers, Scissors, FileSearch, Image as ImageIcon, MousePointerClick, Undo2, ScanSearch, PenTool, ListChecks, Square, CheckSquare } from 'lucide-react';
import BatchTrace from './BatchTrace.jsx';
import SvgSplit from './SvgSplit.jsx';
import SvgInspect from './SvgInspect.jsx';
import { DETAIL_LEVELS, SMOOTHNESS, RATIOS, DEFAULT_LIMITS, meanAbsDiff } from './vectorize.js';
import { makeZip } from './zip.js';
import { outlineSvg, findHotspots, adobeChecklist } from './inspect.js';

const EDGES = [1000, 1400, 2000];
const ZOOMS = [1, 2, 4, 8];
const PROFILE_LABEL = { 'garis-tipis': 'Garis tipis', gradasi: 'Gradasi / painterly', stiker: 'Stiker / bentuk tebal', 'ilustrasi-garis': 'Ilustrasi bergaris tepi' };
const CHECKER = {
  backgroundImage:
    'linear-gradient(45deg,#8883 25%,transparent 25%),linear-gradient(-45deg,#8883 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#8883 75%),linear-gradient(-45deg,transparent 75%,#8883 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0'
};

const loadImage = (url) =>
  new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('Gambar gagal dimuat'));
    i.src = url;
  });

const saveBlob = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

function SingleTrace({ imageUrl, baseName, isDark }) {
  const [ownUrl, setOwnUrl] = useState('');
  const [ownName, setOwnName] = useState('');
  const [colors, setColors] = useState(14);
  const [detail, setDetail] = useState('sedang');
  const [removeBg, setRemoveBg] = useState(true);
  const [bgTol, setBgTol] = useState(8);
  const [shadow, setShadow] = useState(true);
  const [holes, setHoles] = useState(false);
  const [gradient, setGradient] = useState(false);
  const [lineUniform, setLineUniform] = useState(false);
  const [ratio, setRatio] = useState('asli');
  const [smoothness, setSmoothness] = useState('seimbang');
  const [edge, setEdge] = useState(1400);
  const [maxNodes, setMaxNodes] = useState(DEFAULT_LIMITS.maxNodes);
  const [maxColors, setMaxColors] = useState(DEFAULT_LIMITS.maxColors);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [auto, setAuto] = useState(true);
  const [analysis, setAnalysis] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  // Ketukan di pratinjau: tiap titik membalik satu bidang sewarna latar (lubang putih di bawah bus/bangku dibuang,
  // bidang yang ikut terbuang dikembalikan). Disimpan sebagai pecahan ukuran gambar kerja supaya tetap berlaku bila sisi kerja diganti.
  const [seeds, setSeeds] = useState([]);
  const [tapMode, setTapMode] = useState(false);
  const [zoom, setZoom] = useState(1);
  // Inspeksi: mode Outline (garis path + titik jangkar), kotak bagian rawan, daftar periksa Adobe Stock
  const [outline, setOutline] = useState(false);
  const [showSpots, setShowSpots] = useState(true);
  const [focus, setFocus] = useState(-1);
  const [checked, setChecked] = useState({});
  const boxRef = useRef(null);
  const workerRef = useRef(null);
  const reqRef = useRef(0);

  const srcUrl = ownUrl || imageUrl || '';
  const name = (ownUrl ? ownName : baseName) || 'trace';

  useEffect(() => () => { workerRef.current?.terminate(); if (ownUrl) URL.revokeObjectURL(ownUrl); }, []); // eslint-disable-line
  useEffect(() => { setResult(null); setError(''); setAuto(true); setSeeds([]); setTapMode(false); setZoom(1); setOutline(false); setFocus(-1); }, [srcUrl]);
  // Deteksi otomatis: ukur karakter gambar (sisi pendek 800 px) lalu isi pengaturan. Mengubah kontrol manual mematikan mode otomatis.
  const applySettings = (st) => {
    if (!st) return;
    setColors(st.colors); setEdge(st.edge); setSmoothness(st.smoothness); setBgTol(st.bgTol); setRemoveBg(st.removeBg); setShadow(st.shadow); setHoles(!!st.holes); setGradient(!!st.gradient);
  };
  const autoRef = useRef(true);
  useEffect(() => { autoRef.current = auto; }, [auto]);
  useEffect(() => {
    if (!srcUrl) { setAnalysis(null); return undefined; }
    let dead = false;
    let worker = null;
    const timer = setTimeout(async () => {
      setAnalyzing(true);
      try {
        const img = await loadImage(srcUrl);
        const k = Math.min(1, 800 / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * k));
        const h = Math.max(1, Math.round(img.naturalHeight * k));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
        const buf = ctx.getImageData(0, 0, w, h).data.buffer.slice(0);
        worker = new Worker(new URL('./vectorWorker.js', import.meta.url), { type: 'module' });
        const out = await new Promise((res, rej) => {
          worker.onmessage = (ev) => (ev.data.ok ? res(ev.data) : rej(new Error(ev.data.error)));
          worker.onerror = (ev) => rej(new Error(ev.message || 'Analisis gagal'));
          worker.postMessage({ id: 0, kind: 'analyze', width: w, height: h, buffer: buf, opts: { limits: { maxNodes, maxColors }, naturalLong: Math.max(img.naturalWidth, img.naturalHeight) } }, [buf]);
        });
        if (dead) return;
        setAnalysis(out);
        if (autoRef.current) applySettings(out.settings);
      } catch { if (!dead) setAnalysis(null); } finally {
        worker?.terminate();
        if (!dead) setAnalyzing(false);
      }
    }, 350);
    return () => { dead = true; clearTimeout(timer); worker?.terminate(); };
  }, [srcUrl, maxColors]); // eslint-disable-line

  const man = (fn) => (v) => { setAuto(false); fn(v); };
  const turnAuto = (on) => { setAuto(on); if (on && analysis) applySettings(analysis.settings); };


  const pickFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (ownUrl) URL.revokeObjectURL(ownUrl);
    setOwnUrl(URL.createObjectURL(f));
    setOwnName(f.name.replace(/\.[^/.]+$/, ''));
    e.target.value = '';
  };

  const run = async (seedList = seeds) => {
    if (!srcUrl || busy) return;
    setBusy(true);
    setError('');
    setResult(null);
    const id = ++reqRef.current;
    try {
      const img = await loadImage(srcUrl);
      const k = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * k));
      const h = Math.max(1, Math.round(img.naturalHeight * k));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const src = ctx.getImageData(0, 0, w, h);
      workerRef.current?.terminate();
      const worker = new Worker(new URL('./vectorWorker.js', import.meta.url), { type: 'module' });
      workerRef.current = worker;
      const out = await new Promise((res, rej) => {
        worker.onmessage = (ev) => (ev.data.ok ? res(ev.data) : rej(new Error(ev.data.error)));
        worker.onerror = (ev) => rej(new Error(ev.message || 'Worker gagal'));
        const copy = src.data.buffer.slice(0);
        worker.postMessage({ id, width: w, height: h, buffer: copy, opts: { colors, detail, removeBg, bgTol, shadow, holes, gradient, lineUniform, ratio, smoothness, bgSeeds: seedList, limits: { maxNodes, maxColors } } }, [copy]);
      });
      worker.terminate();
      workerRef.current = null;
      if (id !== reqRef.current) return;
      // cek kemiripan: render SVG gabungan di kanvasnya, bandingkan dengan sumber yang diletakkan pada posisi tata letaknya
      const svgBlob = new Blob([out.svg], { type: 'image/svg+xml' });
      const svgUrl = URL.createObjectURL(svgBlob);
      const objects = out.objects.map((o) => {
        const blob = new Blob([o.svg], { type: 'image/svg+xml' });
        return { ...o, blob, url: URL.createObjectURL(blob) };
      });
      let diff = null, hotspots = null;
      try {
        const rimg = await loadImage(svgUrl);
        const cw = Math.max(1, Math.round(out.layout.W));
        const chh = Math.max(1, Math.round(out.layout.H));
        const rc = document.createElement('canvas');
        rc.width = cw;
        rc.height = chh;
        const rctx = rc.getContext('2d', { willReadFrequently: true });
        rctx.fillStyle = '#fff';
        rctx.fillRect(0, 0, cw, chh);
        rctx.drawImage(rimg, 0, 0, cw, chh);
        const sc = document.createElement('canvas');
        sc.width = cw;
        sc.height = chh;
        const sctx = sc.getContext('2d', { willReadFrequently: true });
        sctx.fillStyle = '#fff';
        sctx.fillRect(0, 0, cw, chh);
        sctx.drawImage(c, Math.round(out.layout.originX), Math.round(out.layout.originY));
        // hanya bandingkan piksel di dalam objek (latar yang dibuang sengaja berbeda dari sumber)
        const a = rctx.getImageData(0, 0, cw, chh).data;
        const b = sctx.getImageData(0, 0, cw, chh).data;
        let sum = 0, n = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (a[i] === 255 && a[i + 1] === 255 && a[i + 2] === 255) continue;
          sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
          n += 3;
        }
        diff = n ? sum / n / 255 : null;
        // bagian rawan: tepi palsu (cuilan, benjol, batas corak) dan tepi sumber yang hilang
        try { hotspots = findHotspots(a, b, cw, chh); } catch { hotspots = null; }
      } catch { /* pratinjau tetap tampil tanpa skor */ }
      setResult({ ...out, svgUrl, svgBlob, objects, diff, hotspots, w, h });
      setFocus(-1);
      setChecked({});
    } catch (e) {
      setError(e.message || 'Trace gagal');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => () => { if (result?.svgUrl) URL.revokeObjectURL(result.svgUrl); result?.objects?.forEach((o) => URL.revokeObjectURL(o.url)); }, [result]);

  const warnings = useMemo(() => {
    if (!result) return [];
    const w = [...result.stats.warnings];
    if (result.diff != null && result.diff > 0.09) w.push(`Hasil menyimpang ${(result.diff * 100).toFixed(1)}% dari gambar asli. Naikkan jumlah warna atau detail.`);
    return w;
  }, [result]);

  const onPreviewTap = (e) => {
    if (!tapMode || !result || busy) return;
    // bingkai pratinjau mengikuti rasio kanvas SVG persis (tanpa letterbox): layar -> satuan viewBox -> koordinat sumber
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const sx = ((e.clientX - rect.left) / rect.width) * result.layout.W - result.layout.originX;
    const sy = ((e.clientY - rect.top) / rect.height) * result.layout.H - result.layout.originY;
    if (sx < 0 || sy < 0 || sx >= result.w || sy >= result.h) return;
    // radius jepret ~14 pt layar (ujung jari), dalam pecahan sisi panjang gambar kerja
    const pxPerPt = result.layout.W / rect.width;
    const r = (14 * pxPerPt) / Math.max(result.w, result.h);
    const next = [...seeds, [sx / result.w, sy / result.h, r]];
    setSeeds(next);
    run(next);
  };
  const spots = result?.hotspots?.spots || [];
  const outlineHtml = useMemo(() => (result && outline ? outlineSvg(result.svg).svg : ''), [result, outline]);
  const checklist = useMemo(() => (result ? adobeChecklist(result, { maxNodes, maxColors }) : null), [result, maxNodes, maxColors]);
  const focusSpot = (i) => { setTapMode(false); setShowSpots(true); setZoom(8); setFocus(i); };
  // geser kotak pratinjau supaya bagian rawan yang dipilih ada di tengah
  useEffect(() => {
    if (focus < 0 || !result || !spots[focus]) return undefined;
    const id = requestAnimationFrame(() => {
      const box = boxRef.current, inner = box?.firstElementChild;
      if (!box || !inner) return;
      const s = spots[focus], k = inner.clientWidth / result.layout.W;
      box.scrollLeft = (s.x + s.w / 2) * k - box.clientWidth / 2;
      box.scrollTop = (s.y + s.h / 2) * k - box.clientHeight / 2;
    });
    return () => cancelAnimationFrame(id);
  }, [focus, zoom, result]); // eslint-disable-line
  const undoSeed = () => { const next = seeds.slice(0, -1); setSeeds(next); run(next); };
  const resetSeeds = () => { setSeeds([]); run([]); };

  const downloadJpg = async () => {
    if (!result) return;
    const img = await loadImage(result.svgUrl);
    const long = 2000;
    const k = long / Math.max(result.layout.W, result.layout.H);
    const c = document.createElement('canvas');
    c.width = Math.round(result.layout.W * k);
    c.height = Math.round(result.layout.H * k);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    c.toBlob((b) => b && saveBlob(b, `${name}_preview.jpg`), 'image/jpeg', 0.92);
  };

  const downloadZip = () => {
    if (!result) return;
    const files = [{ name: `${name}_gabungan.svg`, data: result.svg }, ...result.objects.map((o) => ({ name: `${name}_objek${o.index}.svg`, data: o.svg }))];
    saveBlob(makeZip(files), `${name}_svg.zip`);
  };

  const sub = isDark ? 'text-slate-400' : 'text-slate-500';
  const field = `w-full rounded-lg border px-2 py-2 text-xs ${isDark ? 'bg-slate-950 border-white/10' : 'bg-slate-50 border-slate-200'}`;
  const chip = (ok) => `px-2 py-0.5 rounded-full text-[10px] font-mono border ${ok ? 'border-emerald-500/40 text-emerald-400' : 'border-amber-500/40 text-amber-400'}`;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className={`text-[11px] leading-relaxed ${sub}`}>
            Untuk gambar datar warna solid (stiker/ilustrasi flat) di latar polos atau bergradasi lembut, satu objek atau banyak objek. Latar dan bayangan dibuang otomatis, tiap objek jadi SVG sendiri plus satu SVG gabungan. Gambar painterly atau penuh gradasi tidak cocok.
          </p>
        </div>
        <label className="shrink-0 min-h-[40px] px-3 rounded-xl border border-white/15 text-xs font-medium flex items-center gap-1.5 cursor-pointer">
          <UploadCloud className="w-3.5 h-3.5" /> Pilih gambar
          <input type="file" accept="image/*" className="hidden" onChange={pickFile} />
        </label>
      </div>

      {!srcUrl ? (
        <div className={`py-10 text-center text-xs ${sub}`}>Pilih gambar, atau muat gambar di tab Studio dulu.</div>
      ) : (
        <>
          <div className={`rounded-xl border p-3 space-y-2 backdrop-blur-md ${isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-white/60'}`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-semibold">
                {analyzing ? <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> : <Wand2 className="w-4 h-4 text-cyan-400" />}
                Pengaturan otomatis
                {analysis?.profile && !analyzing && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-medium border border-cyan-500/30 text-cyan-300">
                    {PROFILE_LABEL[analysis.profile] || analysis.profile}
                  </span>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={auto}
                aria-label="Pengaturan otomatis"
                onClick={() => turnAuto(!auto)}
                disabled={!analysis?.settings}
                className={`relative h-6 w-11 rounded-full border transition-colors disabled:opacity-40 ${auto ? 'bg-cyan-500/70 border-cyan-400/60' : isDark ? 'bg-white/10 border-white/20' : 'bg-slate-200 border-slate-300'}`}
              >
                <span className={`absolute top-0.5 h-4.5 w-4.5 rounded-full bg-white shadow transition-all ${auto ? 'left-[22px]' : 'left-0.5'}`} style={{ height: 18, width: 18 }} />
              </button>
            </div>
            {analysis?.settings && (
              <p className={`text-[11px] leading-relaxed ${sub}`}>
                {auto ? 'Terdeteksi: ' : 'Saran otomatis: '}
                <span className={isDark ? 'text-slate-200' : 'text-slate-700'}>
                  {analysis.settings.edge}px, {analysis.settings.colors} warna, kurva {SMOOTHNESS[analysis.settings.smoothness]?.label.split(' (')[0].toLowerCase()}, toleransi latar {analysis.settings.bgTol}
                </span>
                . {analysis.reasons.join('; ')}.
                {!auto && ' Kamu sudah mengubah pengaturan manual.'}
              </p>
            )}
            {analysis?.warnings?.length > 0 && (
              <ul className="space-y-1">
                {analysis.warnings.map((w, i) => <li key={i} className="text-[11px] text-amber-400 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{w}</li>)}
              </ul>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <label className="text-[11px] space-y-1">
              <span className={sub}>Jumlah warna: {colors}</span>
              <input type="range" min={4} max={24} value={colors} onChange={(e) => man(setColors)(+e.target.value)} className="w-full" />
            </label>
            {smoothness === 'tangga' && (
              <label className="text-[11px] space-y-1">
                <span className={sub}>Detail mode lama</span>
                <GlassSelect isDark={isDark} ariaLabel="Detail" value={detail} onChange={man(setDetail)} options={Object.entries(DETAIL_LEVELS).map(([k, v]) => ({ value: k, label: v.label }))} />
              </label>
            )}
            <label className="text-[11px] space-y-1">
              <span className={sub}>Sisi terpanjang kerja</span>
              <GlassSelect isDark={isDark} ariaLabel="Sisi terpanjang kerja" value={edge} onChange={(v) => man(setEdge)(+v)} options={EDGES.map((v) => ({ value: v, label: `${v}px${analysis?.settings?.edge === v ? ' (disarankan)' : ''}` }))} />
            </label>
            <label className="text-[11px] space-y-1">
              <span className={sub}>Kehalusan kurva</span>
              <GlassSelect isDark={isDark} ariaLabel="Kehalusan kurva" value={smoothness} onChange={man(setSmoothness)} options={Object.entries(SMOOTHNESS).map(([k, v]) => ({ value: k, label: v.label }))} />
            </label>
            <label className="text-[11px] space-y-1">
              <span className={sub}>Rasio kanvas SVG</span>
              <GlassSelect isDark={isDark} ariaLabel="Rasio kanvas SVG" value={ratio} onChange={setRatio} options={Object.entries(RATIOS).map(([k, v]) => ({ value: k, label: v.label }))} />
            </label>
            <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${smoothness === 'tangga' ? 'opacity-40' : ''}`}>
              <input type="checkbox" checked={lineUniform} disabled={smoothness === 'tangga'} onChange={(e) => setLineUniform(e.target.checked)} className="w-5 h-5" />
              <span>Garis tepi rata (rampingkan garis hitam yang menebal)</span>
            </label>
            <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${smoothness === 'tangga' ? 'opacity-40' : ''}`}>
              <input type="checkbox" checked={gradient} disabled={smoothness === 'tangga'} onChange={(e) => man(setGradient)(e.target.checked)} className="w-5 h-5" />
              <span>Isi gradien (gradasi halus, bukan pita)</span>
            </label>
            <label className="text-[11px] flex items-center gap-2 min-h-[40px]">
              <input type="checkbox" checked={removeBg} onChange={(e) => man(setRemoveBg)(e.target.checked)} className="w-5 h-5" />
              <span>Buang latar otomatis</span>
            </label>
            <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${removeBg ? '' : 'opacity-40'}`}>
              <input type="checkbox" checked={shadow} disabled={!removeBg} onChange={(e) => man(setShadow)(e.target.checked)} className="w-5 h-5" />
              <span>Buang bayangan lembut</span>
            </label>
            <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${removeBg ? '' : 'opacity-40'}`}>
              <input type="checkbox" checked={holes} disabled={!removeBg} onChange={(e) => man(setHoles)(e.target.checked)} className="w-5 h-5" />
              <span>Buang lubang sewarna latar (dalam huruf/logo)</span>
            </label>
            <label className={`text-[11px] space-y-1 ${removeBg ? '' : 'opacity-40'}`}>
              <span className={sub}>Toleransi latar: {bgTol}</span>
              <input type="range" min={2} max={30} value={bgTol} disabled={!removeBg} onChange={(e) => man(setBgTol)(+e.target.value)} className="w-full" />
            </label>
            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <label className="space-y-1"><span className={sub}>Maks titik</span>
                <input type="number" min={1000} step={1000} value={maxNodes} onChange={(e) => setMaxNodes(Math.max(1000, +e.target.value || 1000))} className={field} /></label>
              <label className="space-y-1"><span className={sub}>Maks warna</span>
                <input type="number" min={2} max={24} value={maxColors} onChange={(e) => setMaxColors(Math.max(2, +e.target.value || 2))} className={field} /></label>
            </div>
          </div>

          <button onClick={() => run()} disabled={busy} className="w-full min-h-[46px] rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-500 text-white text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Shapes className="w-4 h-4" />}
            {busy ? 'Men-trace...' : 'Jalankan Auto-Trace'}
          </button>
          {error && <p className="text-xs text-red-400">{error}</p>}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <div className={`text-[10px] uppercase tracking-wider ${sub}`}>Asli</div>
              <div className="rounded-xl overflow-hidden border border-white/10 bg-white"><img src={srcUrl} alt="asli" className="w-full max-h-[360px] object-contain" /></div>
            </div>
            <div className="space-y-1">
              <div className={`text-[10px] uppercase tracking-wider ${sub}`}>SVG hasil trace</div>
              <div ref={boxRef} className={`rounded-xl border border-white/10 min-h-[120px] ${zoom > 1 ? 'overflow-auto max-h-[420px]' : 'overflow-hidden'}`} style={CHECKER}>
                {result ? (
                  <div className="relative mx-auto" style={{ width: zoom > 1 ? `${zoom * 100}%` : `min(100%, ${Math.round((360 * result.layout.W) / result.layout.H)}px)`, aspectRatio: `${result.layout.W} / ${result.layout.H}` }}>
                    {outline
                      ? <div onClick={onPreviewTap} className={`absolute inset-0 ${tapMode ? 'cursor-crosshair' : ''}`} dangerouslySetInnerHTML={{ __html: outlineHtml }} />
                      : <img src={result.svgUrl} alt="svg" onClick={onPreviewTap} className={`absolute inset-0 w-full h-full ${tapMode ? 'cursor-crosshair' : ''}`} />}
                    {showSpots && spots.map((sp, i) => (
                      <button key={i} type="button" aria-label={`Bagian rawan ${i + 1}`} onClick={() => focusSpot(i)}
                        className={`absolute rounded-md border-2 ${focus === i ? 'border-amber-400 bg-amber-400/10' : 'border-rose-500/90'} ${tapMode ? 'pointer-events-none' : ''}`}
                        style={{ left: `${(sp.x / result.layout.W) * 100}%`, top: `${(sp.y / result.layout.H) * 100}%`, width: `${(sp.w / result.layout.W) * 100}%`, height: `${(sp.h / result.layout.H) * 100}%` }}>
                        <span className="absolute -top-[18px] -left-[2px] min-w-[16px] px-1 rounded bg-rose-500 text-white text-[9px] font-bold leading-4">{i + 1}</span>
                      </button>
                    ))}
                  </div>
                ) : <div className={`py-10 text-center text-xs ${sub}`}>Belum ada hasil</div>}
              </div>
              {result && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button onClick={() => setOutline((v) => !v)} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border ${outline ? 'bg-cyan-500 text-slate-950 border-cyan-400' : 'border-white/15'}`}>
                      <PenTool className="w-3.5 h-3.5" /> {outline ? 'Outline aktif' : 'Outline'}
                    </button>
                    <button onClick={() => setZoom((z) => ZOOMS[(ZOOMS.indexOf(z) + 1) % ZOOMS.length])} className="min-h-[36px] px-3 rounded-lg border border-white/15 text-[11px] font-semibold">Perbesar {zoom}x</button>
                    {result.hotspots && (
                      <button onClick={() => setShowSpots((v) => !v)} disabled={!spots.length} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border disabled:opacity-60 ${spots.length ? (showSpots ? 'border-rose-500/60 text-rose-300' : 'border-white/15') : 'border-emerald-500/40 text-emerald-400'}`}>
                        <ScanSearch className="w-3.5 h-3.5" /> {spots.length ? `${showSpots ? 'Sembunyikan' : 'Tampilkan'} rawan (${spots.length})` : 'Tidak ada bagian rawan'}
                      </button>
                    )}
                    {removeBg && (
                      <button onClick={() => setTapMode((v) => !v)} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border ${tapMode ? 'bg-amber-500 text-slate-950 border-amber-400' : 'border-white/15'}`}>
                        <MousePointerClick className="w-3.5 h-3.5" /> {tapMode ? 'Mode ketuk aktif' : 'Ketuk untuk buang/kembalikan'}
                      </button>
                    )}
                    {removeBg && seeds.length > 0 && <>
                      <button onClick={undoSeed} disabled={busy} className="min-h-[36px] px-3 rounded-lg border border-white/15 text-[11px] flex items-center gap-1 disabled:opacity-50"><Undo2 className="w-3.5 h-3.5" /> Batal</button>
                      <button onClick={resetSeeds} disabled={busy} className="min-h-[36px] px-3 rounded-lg border border-white/15 text-[11px] disabled:opacity-50">Reset ({seeds.length})</button>
                    </>}
                  </div>
                  {spots.length > 0 && showSpots && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`text-[10px] ${sub}`}>Lihat dari dekat:</span>
                      {spots.map((_, i) => (
                        <button key={i} onClick={() => focusSpot(i)} className={`min-h-[32px] min-w-[32px] px-2 rounded-lg text-[11px] font-bold border ${focus === i ? 'bg-amber-400 text-slate-950 border-amber-300' : 'border-rose-500/50 text-rose-300'}`}>{i + 1}</button>
                      ))}
                    </div>
                  )}
                  {spots.length > 0 && showSpots && <p className={`text-[10px] ${sub}`}>Kotak merah = tepi yang tidak ada di gambar asli (cuilan, benjol, batas warna di dalam garis) atau garis asli yang hilang/terpotong. Ketuk nomornya untuk zoom 8x ke situ. Gelombang halus di bawah ~2 px tidak tertangkap: cek dengan Outline.</p>}
                  {outline && <p className={`text-[10px] ${sub}`}>Outline: garis biru = path, titik merah = titik jangkar. Titik yang menumpuk rapat atau garis yang berkelok = bagian yang perlu dirapikan.</p>}
                  {tapMode && <p className={`text-[10px] ${sub}`}>Ketuk bidang putih yang seharusnya transparan (mis. sela di bawah bus) untuk membuangnya, atau ketuk area kosong yang ikut terbuang untuk mengembalikannya. Ketukan yang meleset ke garis/roda otomatis menempel ke sela putih terdekat. Untuk sela kecil, perbesar dulu (2x/4x) lalu geser. Garis tepi tidak bisa terhapus lewat ketukan.</p>}
                </div>
              )}
            </div>
          </div>

          {result && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                <span className={chip(result.stats.nodes <= maxNodes)}>{result.stats.nodes} titik</span>
                <span className={chip(result.stats.colors <= maxColors)}>{result.stats.colors} warna</span>
                <span className={chip(true)}>{result.stats.paths} path</span>
                {result.stats.gradients > 0 && <span className={chip(true)}>{result.stats.gradients} gradien</span>}
                <span className={chip(true)}>{(result.stats.bytes / 1024).toFixed(1)} KB</span>
                {result.diff != null && <span className={chip(result.diff <= 0.09)}>selisih {(result.diff * 100).toFixed(1)}%</span>}
                <span className={chip(!result.stats.hasRaster)}>{result.stats.hasRaster ? 'ada raster' : 'tanpa raster'}</span>
              </div>
              {warnings.length > 0 ? (
                <ul className="space-y-1">
                  {warnings.map((w, i) => <li key={i} className="text-[11px] text-amber-400 flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{w}</li>)}
                </ul>
              ) : (
                <p className="text-[11px] text-emerald-400 flex gap-1.5"><CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />Lolos pemeriksaan otomatis. Selesaikan daftar periksa di bawah sebelum unggah.</p>
              )}
              {checklist && (() => {
                const manualDone = checklist.manual.filter((m) => checked[m.id]).length;
                const autoOk = checklist.auto.filter((c) => c.ok).length;
                return (
                  <div className={`rounded-xl border p-3 space-y-2 ${isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-white/60'}`}>
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                      <span className="flex items-center gap-1.5"><ListChecks className="w-4 h-4 text-cyan-400" /> Cek sebelum unggah Adobe Stock</span>
                      <span className={chip(autoOk === checklist.auto.length && manualDone === checklist.manual.length)}>{autoOk + manualDone}/{checklist.auto.length + checklist.manual.length}</span>
                    </div>
                    <ul className="space-y-1">
                      {checklist.auto.map((c) => (
                        <li key={c.id} className={`text-[11px] flex gap-1.5 ${c.ok ? 'text-emerald-400' : 'text-amber-400'}`}>
                          {c.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                          {c.id === 'spots' && !c.ok && spots.length ? <button onClick={() => focusSpot(0)} className="underline text-left">{c.label}</button> : c.label}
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
                  </div>
                );
              })()}
              <div className="grid grid-cols-2 gap-2">
                <button onClick={() => saveBlob(result.svgBlob, `${name}_gabungan.svg`)} className="min-h-[44px] rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5"><Download className="w-4 h-4" /> SVG gabungan</button>
                <button onClick={downloadJpg} className="min-h-[44px] rounded-xl border border-white/15 text-xs font-semibold flex items-center justify-center gap-1.5"><Download className="w-4 h-4" /> Pratinjau JPG</button>
              </div>
              <button onClick={downloadZip} className="w-full min-h-[44px] rounded-xl bg-indigo-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5"><Archive className="w-4 h-4" /> Unduh semua (ZIP: gabungan + {result.objects.length} objek)</button>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {result.objects.map((o) => (
                  <div key={o.index} className="rounded-xl border border-white/10 p-2 space-y-1.5">
                    <div className="rounded-lg overflow-hidden" style={CHECKER}><img src={o.url} alt={`objek ${o.index}`} className="w-full h-24 object-contain" /></div>
                    <div className={`text-[10px] font-mono ${sub}`}>Objek {o.index} · {o.stats.nodes} titik · {o.stats.colors} warna</div>
                    <button onClick={() => saveBlob(o.blob, `${name}_objek${o.index}.svg`)} className="w-full min-h-[36px] rounded-lg border border-white/15 text-[11px] font-medium flex items-center justify-center gap-1"><Download className="w-3.5 h-3.5" /> SVG</button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className={`rounded-xl border p-3 text-[11px] leading-relaxed space-y-1 ${isDark ? 'border-white/10 bg-slate-950/60' : 'border-slate-200 bg-slate-50'}`}>
            <div className="font-semibold">Catatan Adobe Stock (Vector, konten AI)</div>
            <div className={sub}>
              Terima format AI/EPS/SVG (bukan ZIP/JPEG); SVG dari sini bisa langsung diunggah. Hasil AI harus dirapikan agar semudah diedit seperti vektor biasa. Wajib centang &quot;Created using generative AI tools&quot; saat unggah. Angka batas titik dan warna di atas hanya asumsi, bukan aturan resmi Adobe. Cek halaman syarat teknis vektor Adobe sebelum unggah massal, dan uji 5 file dulu.
            </div>
          </div>
        </>
      )}
    </div>
  );
}

const MODES = [
  { key: 'satu', label: 'Satu gambar', icon: ImageIcon },
  { key: 'batch', label: 'Batch PNG', icon: Layers },
  { key: 'pecah', label: 'Pecah SVG', icon: Scissors },
  { key: 'inspeksi', label: 'Inspeksi SVG', icon: FileSearch }
];

// Tab Auto-Trace: empat mode. Semua mode tetap terpasang (disembunyikan saja) supaya hasil dan antrean tidak hilang saat pindah mode.
export default function VectorTrace({ imageUrl, baseName, isDark }) {
  const [mode, setMode] = useState('satu');
  const panel = isDark ? 'bg-slate-900/80 border-white/10' : 'bg-white border-slate-200';
  return (
    <div className={`p-4 sm:p-5 rounded-2xl border ${panel} backdrop-blur-xl space-y-4`}>
      <h2 className="text-base font-bold flex items-center gap-2"><Shapes className="w-4 h-4 text-cyan-400" /> Auto-Trace ke SVG (Adobe Stock Vector)</h2>
      <div role="tablist" aria-label="Mode Auto-Trace" className={`grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-xl border ${isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-slate-100'}`}>
        {MODES.map((m) => (
          <button key={m.key} role="tab" aria-selected={mode === m.key} onClick={() => setMode(m.key)}
            className={`min-h-[40px] rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors ${mode === m.key ? 'bg-gradient-to-r from-cyan-500/80 to-indigo-500/80 text-white' : isDark ? 'text-slate-300' : 'text-slate-600'}`}>
            <m.icon className="w-3.5 h-3.5" />{m.label}
          </button>
        ))}
      </div>
      <div hidden={mode !== 'satu'}><SingleTrace imageUrl={imageUrl} baseName={baseName} isDark={isDark} /></div>
      <div hidden={mode !== 'batch'}><BatchTrace isDark={isDark} /></div>
      <div hidden={mode !== 'pecah'}><SvgSplit isDark={isDark} /></div>
      <div hidden={mode !== 'inspeksi'}><SvgInspect isDark={isDark} /></div>
    </div>
  );
}
