import React, { useEffect, useRef, useState } from 'react';
import GlassSelect from './GlassSelect.jsx';
import { Scissors, Archive, Download, AlertTriangle, UploadCloud, X, Loader2 } from 'lucide-react';
import { splitSvg, SPLIT_RATIOS } from './svgSplit.js';
import { makeZip } from './zip.js';
import { saveBlob, safeName } from './traceRunner.js';

const CHECKER = {
  backgroundImage:
    'linear-gradient(45deg,#8883 25%,transparent 25%),linear-gradient(-45deg,#8883 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#8883 75%),linear-gradient(-45deg,transparent 75%,#8883 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0,0 8px,8px -8px,-8px 0'
};

const countNodes = (svg) => {
  let n = 0;
  (svg.match(/\sd="([^"]*)"/g) || []).forEach((d) => { n += (d.match(/[MLHVCSQTAZmlhvcsqtaz]/g) || []).length - 1; });
  return n;
};

// Pecah SVG massal: banyak SVG sekaligus, tiap SVG dipecah per objek berdasarkan posisi (tanpa trace ulang, kurva asli utuh).
export default function SvgSplit({ isDark }) {
  const [files, setFiles] = useState([]); // {id,name,text,result,error,urls}
  const [gap, setGap] = useState(0.5);
  const [dropBg, setDropBg] = useState(true);
  const [ratio, setRatio] = useState('asli');
  const [margin, setMargin] = useState(4);
  const [busy, setBusy] = useState(false);
  const filesRef = useRef(files);
  useEffect(() => { filesRef.current = files; }, [files]);
  useEffect(() => () => filesRef.current.forEach((f) => f.urls?.forEach((u) => URL.revokeObjectURL(u))), []);

  const process = (list) => Promise.all(list.map(async (f) => {
    f.urls?.forEach((u) => URL.revokeObjectURL(u));
    try {
      const result = await splitSvg(f.text, { gapRel: gap / 100, dropBackground: dropBg, ratio, marginRel: margin / 100 });
      const objects = result.objects.map((o) => {
        const blob = new Blob([o.svg], { type: 'image/svg+xml' });
        return { ...o, blob, url: URL.createObjectURL(blob), nodes: countNodes(o.svg) };
      });
      return { ...f, result: { ...result, objects }, error: '', urls: objects.map((o) => o.url) };
    } catch (e) {
      return { ...f, result: null, error: e.message || 'Gagal memecah SVG', urls: [] };
    }
  }));

  // hitung ulang semua saat opsi berubah (cepat: hanya ukur DOM, tanpa trace)
  useEffect(() => {
    if (!filesRef.current.length) return undefined;
    setBusy(true);
    let dead = false;
    const t = setTimeout(async () => {
      const next = await process(filesRef.current);
      if (!dead) { setFiles(next); setBusy(false); }
    }, 150);
    return () => { dead = true; clearTimeout(t); };
  }, [gap, dropBg, ratio, margin]); // eslint-disable-line

  const pick = async (e) => {
    const picked = [...(e.target.files || [])].filter((f) => /svg/i.test(f.type) || /\.svg$/i.test(f.name));
    e.target.value = '';
    if (!picked.length) return;
    setBusy(true);
    const used = new Set(filesRef.current.map((f) => f.name));
    const add = await Promise.all(picked.map(async (f, i) => {
      let name = safeName(f.name), n = 2;
      while (used.has(name)) name = `${safeName(f.name)}_${n++}`;
      used.add(name);
      return { id: `${Date.now()}_${i}`, name, text: await f.text() };
    }));
    const done = await process(add);
    setFiles((arr) => [...arr, ...done]);
    setBusy(false);
  };

  const remove = (id) => setFiles((arr) => {
    arr.find((f) => f.id === id)?.urls?.forEach((u) => URL.revokeObjectURL(u));
    return arr.filter((f) => f.id !== id);
  });

  const ok = files.filter((f) => f.result);
  const total = ok.reduce((s, f) => s + f.result.objects.length, 0);
  const downloadZip = () => {
    const multi = ok.length > 1;
    const out = [];
    ok.forEach((f) => f.result.objects.forEach((o) => out.push({ name: `${multi ? `${f.name}/` : ''}${f.name}_objek${o.index}.svg`, data: o.svg })));
    saveBlob(makeZip(out), multi ? `pecah_svg_${ok.length}berkas.zip` : `${ok[0].name}_pecah.zip`);
  };

  const sub = isDark ? 'text-slate-400' : 'text-slate-500';
  const card = isDark ? 'border-white/10 bg-white/[0.04]' : 'border-slate-200 bg-white/60';

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-[11px] leading-relaxed ${sub}`}>
          Masukkan SVG berisi banyak objek (bisa banyak berkas sekaligus). Objek dipisah menurut posisinya; kurva, warna, grup, dan gradasi asli tidak diubah. Hasil: satu SVG per objek, viewBox dirapatkan.
        </p>
        <label className="shrink-0 min-h-[40px] px-3 rounded-xl border border-white/15 text-xs font-medium flex items-center gap-1.5 cursor-pointer">
          <UploadCloud className="w-3.5 h-3.5" /> Tambah SVG
          <input type="file" accept=".svg,image/svg+xml" multiple className="hidden" onChange={pick} />
        </label>
      </div>

      <div className={`rounded-xl border p-3 grid grid-cols-2 sm:grid-cols-4 gap-3 ${card}`}>
        <label className="text-[11px] space-y-1">
          <span className={sub}>Celah gabung: {gap}%</span>
          <input type="range" min={0} max={5} step={0.25} value={gap} onChange={(e) => setGap(+e.target.value)} className="w-full" />
        </label>
        <label className="text-[11px] space-y-1">
          <span className={sub}>Margin: {margin}%</span>
          <input type="range" min={0} max={15} value={margin} onChange={(e) => setMargin(+e.target.value)} className="w-full" />
        </label>
        <label className="text-[11px] space-y-1">
          <span className={sub}>Rasio kanvas</span>
          <GlassSelect isDark={isDark} ariaLabel="Rasio kanvas pecah SVG" value={ratio} onChange={setRatio} options={Object.entries(SPLIT_RATIOS).map(([k, v]) => ({ value: k, label: v.label }))} />
        </label>
        <label className="text-[11px] flex items-center gap-2 min-h-[40px]">
          <input type="checkbox" checked={dropBg} onChange={(e) => setDropBg(e.target.checked)} className="w-5 h-5" />
          <span>Buang bidang latar penuh</span>
        </label>
        <p className={`col-span-2 sm:col-span-4 text-[10px] ${sub}`}>Celah gabung: bagian yang jaraknya di bawah angka ini (persen sisi terpanjang) dianggap satu objek. Naikkan bila satu objek terpecah, turunkan bila dua objek menyatu. Objek dicari dari hasil render SVG, jadi latar putih hasil tracer lain tidak lagi menyatukan semuanya.</p>
      </div>

      <button onClick={downloadZip} disabled={!total || busy} className="w-full min-h-[46px] rounded-xl bg-indigo-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50">
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Archive className="w-4 h-4" />} Unduh ZIP ({ok.length} berkas, {total} objek)
      </button>

      {files.length === 0 ? (
        <div className={`py-10 text-center text-xs ${sub}`}>Belum ada SVG.</div>
      ) : (
        files.map((f) => (
          <div key={f.id} className={`rounded-xl border p-3 space-y-2 ${card}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate flex items-center gap-1.5"><Scissors className="w-3.5 h-3.5 text-cyan-400" />{f.name}</div>
                {f.result && <div className={`text-[10px] ${sub}`}>{f.result.objects.length} objek dari {f.result.pieces} bagian{f.result.background ? ` · ${f.result.background} bidang latar dibuang` : ''}</div>}
                {f.error && <div className="text-[10px] text-red-400 flex items-center gap-1"><AlertTriangle className="w-3 h-3" />{f.error}</div>}
              </div>
              <button onClick={() => remove(f.id)} aria-label={`Hapus ${f.name}`} className="w-9 h-9 shrink-0 rounded-lg border border-white/10 flex items-center justify-center"><X className="w-4 h-4" /></button>
            </div>
            {f.result && (
              <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                {f.result.objects.map((o) => (
                  <div key={o.index} className="rounded-lg border border-white/10 p-1.5 space-y-1">
                    <div className="rounded overflow-hidden" style={CHECKER}><img src={o.url} alt={`objek ${o.index}`} className="w-full h-20 object-contain" /></div>
                    <div className={`text-[10px] font-mono ${sub}`}>#{o.index} · {o.nodes > 0 ? `${o.nodes} titik` : `${o.elements} elemen`}</div>
                    <button onClick={() => saveBlob(o.blob, `${f.name}_objek${o.index}.svg`)} className="w-full min-h-[32px] rounded border border-white/15 text-[10px] flex items-center justify-center gap-1"><Download className="w-3 h-3" /> SVG</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}
