import React, { useEffect, useRef, useState } from 'react';
import GlassSelect from './GlassSelect.jsx';
import { Layers, Loader2, Archive, AlertTriangle, CheckCircle2, UploadCloud, X, Wand2, Square } from 'lucide-react';
import { SMOOTHNESS, RATIOS, DEFAULT_LIMITS } from './vectorize.js';
import { makeZip } from './zip.js';
import { objName, setName, slug, metadataCsv } from './adobe.js';
import { loadImage, saveBlob, analyzeImg, traceImg, safeName } from './traceRunner.js';

const EDGES = [1000, 1400, 2000];
const CHECKER = {
  backgroundImage:
    'linear-gradient(45deg,#8883 25%,transparent 25%),linear-gradient(-45deg,#8883 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#8883 75%),linear-gradient(-45deg,transparent 75%,#8883 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0'
};
const STATUS = { antri: 'Antri', analisis: 'Menganalisis', trace: 'Men-trace', selesai: 'Selesai', gagal: 'Gagal', batal: 'Dibatalkan' };

// Batch Auto-Trace: banyak PNG sekaligus, diproses satu per satu (hemat memori iPhone). Tiap berkas memakai deteksi
// otomatisnya sendiri (atau pengaturan manual yang sama untuk semua), lalu satu ZIP berisi folder per berkas.
export default function BatchTrace({ isDark }) {
  const [items, setItems] = useState([]);
  const [auto, setAuto] = useState(true);
  const [colors, setColors] = useState(14);
  const [edge, setEdge] = useState(1400);
  const [smoothness, setSmoothness] = useState('seimbang');
  const [ratio, setRatio] = useState('asli');
  const [removeBg, setRemoveBg] = useState(true);
  const [gradient, setGradient] = useState(false);
  const [lineUniform, setLineUniform] = useState(false);
  const [maxColors, setMaxColors] = useState(DEFAULT_LIMITS.maxColors);
  const [running, setRunning] = useState(false);
  const stopRef = useRef(false);
  const workerRef = useRef(null);
  const itemsRef = useRef(items);
  useEffect(() => { itemsRef.current = items; }, [items]);
  useEffect(() => () => { workerRef.current?.terminate(); itemsRef.current.forEach((it) => { URL.revokeObjectURL(it.url); if (it.svgUrl) URL.revokeObjectURL(it.svgUrl); }); }, []);

  const patch = (id, p) => setItems((arr) => arr.map((it) => (it.id === id ? { ...it, ...p } : it)));

  const pick = (e) => {
    const files = [...(e.target.files || [])].filter((f) => f.type.startsWith('image/') && f.type !== 'image/svg+xml');
    e.target.value = '';
    if (!files.length) return;
    const used = new Set(itemsRef.current.map((it) => it.name));
    const add = files.map((f, i) => {
      let name = safeName(f.name), n = 2;
      while (used.has(name)) name = `${safeName(f.name)}_${n++}`;
      used.add(name);
      return { id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`, name, url: URL.createObjectURL(f), status: 'antri' };
    });
    setItems((arr) => [...arr, ...add]);
  };

  const remove = (id) => setItems((arr) => {
    const it = arr.find((x) => x.id === id);
    if (it) { URL.revokeObjectURL(it.url); if (it.svgUrl) URL.revokeObjectURL(it.svgUrl); }
    return arr.filter((x) => x.id !== id);
  });

  const run = async () => {
    if (running) return;
    setRunning(true);
    stopRef.current = false;
    const limits = { maxNodes: DEFAULT_LIMITS.maxNodes, maxColors };
    const todo = itemsRef.current.filter((it) => it.status !== 'selesai');
    for (const it of todo) {
      if (stopRef.current) { patch(it.id, { status: 'batal' }); continue; }
      try {
        const img = await loadImage(it.url);
        let settings = { colors, edge, smoothness, removeBg, bgTol: 8, shadow: true, holes: false, gradient };
        let profile = null;
        if (auto) {
          patch(it.id, { status: 'analisis', error: '' });
          const a = await analyzeImg(img, limits, workerRef);
          if (a.settings) settings = { ...a.settings };
          profile = a.profile;
        }
        if (stopRef.current) { patch(it.id, { status: 'batal' }); continue; }
        patch(it.id, { status: 'trace', settings, profile });
        const out = await traceImg(img, { ...settings, lineUniform, ratio, limits }, workerRef);
        const svgUrl = URL.createObjectURL(new Blob([out.svg], { type: 'image/svg+xml' }));
        patch(it.id, {
          status: 'selesai', svgUrl, svg: out.svg,
          objects: out.objects.map((o) => ({ index: o.index, svg: o.svg, nodes: o.stats.nodes, colors: o.stats.colors })),
          stats: out.stats
        });
      } catch (e) {
        patch(it.id, { status: stopRef.current ? 'batal' : 'gagal', error: e.message || 'Trace gagal' });
      }
    }
    setRunning(false);
  };

  const stop = () => { stopRef.current = true; workerRef.current?.terminate(); workerRef.current = null; };

  const done = items.filter((it) => it.status === 'selesai');
  const downloadZip = () => {
    const files = [];
    done.forEach((it) => {
      files.push({ name: `${slug(it.name)}/${setName(it.name)}`, data: it.svg });
      it.objects.forEach((o) => files.push({ name: `${slug(it.name)}/${objName(it.name, o.index)}`, data: o.svg }));
    });
    files.push({ name: 'adobe_stock_metadata.csv', data: metadataCsv(files.map((f) => f.name.split('/').pop())) });
    saveBlob(makeZip(files), `batch_svg_${done.length}berkas.zip`);
  };

  const sub = isDark ? 'text-slate-400' : 'text-slate-500';
  const card = isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-white/60';
  const totalObj = done.reduce((s, it) => s + it.objects.length, 0);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-[11px] leading-relaxed ${sub}`}>
          Banyak gambar sekaligus. Tiap berkas jadi satu folder di ZIP.
        </p>
        <label className="shrink-0 min-h-[40px] px-3 rounded-xl border border-white/15 text-xs font-medium flex items-center gap-1.5 cursor-pointer">
          <UploadCloud className="w-3.5 h-3.5" /> Tambah gambar
          <input type="file" accept="image/png,image/jpeg,image/webp" multiple className="hidden" onChange={pick} disabled={running} />
        </label>
      </div>

      <div className={`rounded-xl border p-3 space-y-3 backdrop-blur-md ${card}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-semibold"><Wand2 className="w-4 h-4 text-cyan-400" /> Pengaturan otomatis per berkas</div>
          <button type="button" role="switch" aria-checked={auto} aria-label="Pengaturan otomatis per berkas" onClick={() => setAuto(!auto)} disabled={running}
            className={`relative h-6 w-11 rounded-full border transition-colors disabled:opacity-40 ${auto ? 'bg-cyan-500/70 border-cyan-400/60' : isDark ? 'bg-white/10 border-white/20' : 'bg-slate-200 border-slate-300'}`}>
            <span className={`absolute top-0.5 rounded-full bg-white shadow transition-all ${auto ? 'left-[22px]' : 'left-0.5'}`} style={{ height: 18, width: 18 }} />
          </button>
        </div>
        <p className={`text-[11px] ${sub}`}>{auto ? 'Pengaturan dipilih per gambar.' : 'Semua gambar memakai pengaturan di bawah.'}</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <label className={`text-[11px] space-y-1 ${auto ? 'opacity-40' : ''}`}>
            <span className={sub}>Jumlah warna: {colors}</span>
            <input type="range" min={4} max={24} value={colors} disabled={auto || running} onChange={(e) => setColors(+e.target.value)} className="w-full" />
          </label>
          <label className={`text-[11px] space-y-1 ${auto ? 'opacity-40 pointer-events-none' : ''}`}>
            <span className={sub}>Sisi terpanjang kerja</span>
            <GlassSelect isDark={isDark} ariaLabel="Sisi terpanjang kerja batch" value={edge} onChange={(v) => setEdge(+v)} options={EDGES.map((v) => ({ value: v, label: `${v}px` }))} />
          </label>
          <label className={`text-[11px] space-y-1 ${auto ? 'opacity-40 pointer-events-none' : ''}`}>
            <span className={sub}>Kehalusan kurva</span>
            <GlassSelect isDark={isDark} ariaLabel="Kehalusan kurva batch" value={smoothness} onChange={setSmoothness} options={Object.entries(SMOOTHNESS).map(([k, v]) => ({ value: k, label: v.label }))} />
          </label>
          <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${auto ? 'opacity-40' : ''}`}>
            <input type="checkbox" checked={removeBg} disabled={auto || running} onChange={(e) => setRemoveBg(e.target.checked)} className="w-5 h-5" />
            <span>Buang latar otomatis</span>
          </label>
          <label className={`text-[11px] flex items-center gap-2 min-h-[40px] ${auto ? 'opacity-40' : ''}`}>
            <input type="checkbox" checked={gradient} disabled={auto || running} onChange={(e) => setGradient(e.target.checked)} className="w-5 h-5" />
            <span>Isi gradien</span>
          </label>
          <label className="text-[11px] flex items-center gap-2 min-h-[40px]">
            <input type="checkbox" checked={lineUniform} disabled={running} onChange={(e) => setLineUniform(e.target.checked)} className="w-5 h-5" />
            <span>Garis tepi rata</span>
          </label>
          <label className="text-[11px] space-y-1">
            <span className={sub}>Rasio kanvas SVG</span>
            <GlassSelect isDark={isDark} ariaLabel="Rasio kanvas batch" value={ratio} onChange={setRatio} options={Object.entries(RATIOS).map(([k, v]) => ({ value: k, label: v.label }))} />
          </label>
          <label className="text-[11px] space-y-1">
            <span className={sub}>Maks warna per objek: {maxColors}</span>
            <input type="range" min={4} max={24} value={maxColors} disabled={running} onChange={(e) => setMaxColors(+e.target.value)} className="w-full" />
          </label>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {running ? (
          <button onClick={stop} className="min-h-[46px] rounded-xl border border-red-400/40 text-red-300 text-sm font-semibold flex items-center justify-center gap-2"><Square className="w-4 h-4" /> Hentikan</button>
        ) : (
          <button onClick={run} disabled={!items.some((it) => it.status !== 'selesai')} className="min-h-[46px] rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-500 text-white text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50">
            <Layers className="w-4 h-4" /> Jalankan batch ({items.filter((it) => it.status !== 'selesai').length})
          </button>
        )}
        <button onClick={downloadZip} disabled={!done.length || running} className="min-h-[46px] rounded-xl bg-indigo-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50">
          <Archive className="w-4 h-4" /> Unduh ZIP ({done.length} berkas, {totalObj} objek)
        </button>
      </div>

      {items.length === 0 ? (
        <div className={`py-10 text-center text-xs ${sub}`}>Belum ada gambar. Tambah beberapa PNG sekaligus.</div>
      ) : (
        <div className="space-y-2">
          {items.map((it) => (
            <div key={it.id} className={`rounded-xl border p-2 flex gap-3 items-center ${card}`}>
              <div className="w-16 h-16 shrink-0 rounded-lg overflow-hidden bg-white"><img src={it.url} alt={it.name} className="w-full h-full object-contain" /></div>
              <div className="w-16 h-16 shrink-0 rounded-lg overflow-hidden" style={CHECKER}>
                {it.svgUrl ? <img src={it.svgUrl} alt={`${it.name} svg`} className="w-full h-full object-contain" /> : null}
              </div>
              <div className="flex-1 min-w-0 space-y-0.5">
                <div className="text-xs font-semibold truncate">{it.name}</div>
                <div className={`text-[10px] flex items-center gap-1 ${it.status === 'gagal' ? 'text-red-400' : it.status === 'selesai' ? 'text-emerald-400' : sub}`}>
                  {(it.status === 'analisis' || it.status === 'trace') && <Loader2 className="w-3 h-3 animate-spin" />}
                  {it.status === 'selesai' && <CheckCircle2 className="w-3 h-3" />}
                  {it.status === 'gagal' && <AlertTriangle className="w-3 h-3" />}
                  {STATUS[it.status]}{it.error ? `: ${it.error}` : ''}
                </div>
                {it.status === 'selesai' && (
                  <div className={`text-[10px] font-mono ${sub}`}>
                    {it.objects.length} objek · maks {Math.max(...it.objects.map((o) => o.nodes))} titik/objek · maks {Math.max(...it.objects.map((o) => o.colors))} warna/objek
                  </div>
                )}
                {it.settings && <div className={`text-[10px] ${sub}`}>{it.profile ? `${it.profile} · ` : ''}{it.settings.edge}px · {it.settings.colors} warna · {it.settings.smoothness}{it.settings.gradient ? ' · gradien' : ''}</div>}
                {it.status === 'selesai' && it.objects.some((o) => o.colors > maxColors) && <div className="text-[10px] text-amber-400">Ada objek melebihi {maxColors} warna.</div>}
              </div>
              <button onClick={() => remove(it.id)} disabled={running} aria-label={`Hapus ${it.name}`} className="w-9 h-9 shrink-0 rounded-lg border border-white/10 flex items-center justify-center disabled:opacity-30"><X className="w-4 h-4" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
