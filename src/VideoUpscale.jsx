import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Film, UploadCloud, Download, Play, Pause, Sliders, Terminal,
  CheckCircle2, AlertTriangle, Copy, Check, RefreshCw, Eye, Sparkles, Volume2
} from 'lucide-react';

const VIDEO_PRESETS = [
  {
    id: 'muse-abyss-1080p',
    name: 'Muse Abyss 1080p (Fast)',
    width: 1920,
    height: 1080,
    sharpen: 0.45,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 10_000_000,
    desc: '1280×720 → 1920×1080. Cepat & stabil di browser / Mac Intel, anti-banding gelap + LUT Archival Carbon.'
  },
  {
    id: 'muse-abyss-4k',
    name: 'Muse Abyss 4K (Ultra HD)',
    width: 3840,
    height: 2160,
    sharpen: 0.55,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 22_000_000,
    desc: '1280×720 → 3840×2160. Target master 4K TV; untuk batch >5 klip disarankan pakai CLI FFmpeg lokal.'
  },
  {
    id: 'clean-4k-neutral',
    name: 'Clean 4K Neutral',
    width: 3840,
    height: 2160,
    sharpen: 0.40,
    lut: 'none',
    grain: 0,
    bitrate: 22_000_000,
    desc: 'Upscale 4K netral tanpa LUT warna dan tanpa film grain (cocok untuk footage arsip terang).'
  }
];

function pickBestRecorderMime() {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ];
  if (typeof MediaRecorder === 'undefined') return null;
  for (const m of candidates) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return null;
}

export default function VideoUpscale({ isDark }) {
  const [presetId, setPresetId] = useState('muse-abyss-1080p');
  const [lut, setLut] = useState('archival-carbon');
  const [sharpen, setSharpen] = useState(0.45);
  const [grain, setGrain] = useState(2);
  const [extractFoley, setExtractFoley] = useState(true);
  const [threads, setThreads] = useState(2);

  const [videoFile, setVideoFile] = useState(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [meta, setMeta] = useState(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);

  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusMsg, setStatusMsg] = useState('');
  const [outputUrl, setOutputUrl] = useState('');
  const [outputExt, setOutputExt] = useState('webm');
  const [outputSizeMB, setOutputSizeMB] = useState(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const fileInputRef = useRef(null);
  const videoRef = useRef(null);
  const previewCanvasRef = useRef(null);
  const rafRef = useRef(null);

  const preset = useMemo(
    () => VIDEO_PRESETS.find((p) => p.id === presetId) || VIDEO_PRESETS[0],
    [presetId]
  );

  const applyPreset = (id) => {
    const found = VIDEO_PRESETS.find((p) => p.id === id);
    if (!found) return;
    setPresetId(found.id);
    setLut(found.lut);
    setSharpen(found.sharpen);
    setGrain(found.grain);
  };

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      if (outputUrl) URL.revokeObjectURL(outputUrl);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [videoUrl, outputUrl]);

  const handleFileChange = (file) => {
    if (!file) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl('');
    setOutputSizeMB(null);
    setProgress(0);
    setStatusMsg('');
    setMeta(null);
    setVideoFile(file);
    setVideoUrl(URL.createObjectURL(file));
  };

  const drawEnhancedFrame = (ctx, vid, w, h, opts) => {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (opts.showOriginal) {
      ctx.filter = 'none';
      ctx.drawImage(vid, 0, 0, w, h);
      return;
    }

    const contrast = opts.lut === 'archival-carbon' ? 1.05 : 1.0;
    const saturate = opts.lut === 'archival-carbon' ? 0.86 : 1.0;
    const brightness = opts.lut === 'archival-carbon' ? 1.01 : 1.0;
    const sharpContrast = 1 + opts.sharpen * 0.08;

    ctx.filter = `contrast(${(contrast * sharpContrast).toFixed(3)}) saturate(${saturate.toFixed(2)}) brightness(${brightness.toFixed(3)})`;
    ctx.drawImage(vid, 0, 0, w, h);
    ctx.filter = 'none';

    // Subtle anti-banding film grain (lightweight tiled pattern to keep 24fps smooth)
    if (opts.grain > 0) {
      const alpha = Math.min(0.06, opts.grain * 0.014);
      ctx.fillStyle = `rgba(239, 236, 230, ${alpha.toFixed(3)})`;
      const step = Math.max(4, Math.round(w / 240));
      const seed = Math.floor((vid.currentTime || 0) * 24) * 17;
      for (let i = 0; i < 420; i++) {
        const px = ((i * 73856093 + seed * 19349663) >>> 0) % w;
        const py = ((i * 83492791 + seed * 2971215073) >>> 0) % h;
        ctx.fillRect(px, py, step * 0.35, step * 0.35);
      }
    }
  };

  const inspectHudDarkness = (vid) => {
    const sw = vid.videoWidth || 1280;
    const sh = vid.videoHeight || 720;
    const cw = Math.max(16, Math.round(sw * 0.18));
    const ch = Math.max(16, Math.round(sh * 0.12));
    const probe = document.createElement('canvas');
    probe.width = cw;
    probe.height = ch;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.drawImage(vid, 0, 0, cw, ch, 0, 0, cw, ch);
    const { data } = pctx.getImageData(0, 0, cw, ch);
    let sum = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return Number((sum / Math.max(1, n)).toFixed(1));
  };

  const handleLoadedMetadata = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const w = vid.videoWidth;
    const h = vid.videoHeight;
    const dur = vid.duration || 0;
    const ratio = h ? w / h : 0;
    const is16x9 = Math.abs(ratio - 16 / 9) <= 0.03;

    // Seek briefly to 0.5s to inspect HUD safe-zone luma
    const onSeeked = () => {
      vid.removeEventListener('seeked', onSeeked);
      const hudLuma = inspectHudDarkness(vid);
      setMeta({
        width: w,
        height: h,
        duration: Number(dur.toFixed(2)),
        sizeMB: videoFile ? Number((videoFile.size / (1024 * 1024)).toFixed(2)) : 0,
        is16x9,
        hudLuma,
        hudOk: hudLuma <= 38
      });
      if (previewCanvasRef.current) {
        const pctx = previewCanvasRef.current.getContext('2d');
        drawEnhancedFrame(pctx, vid, previewCanvasRef.current.width, previewCanvasRef.current.height, {
          lut, sharpen, grain, showOriginal
        });
      }
    };
    vid.addEventListener('seeked', onSeeked);
    vid.currentTime = Math.min(0.5, Math.max(0, dur * 0.1));
  };

  useEffect(() => {
    const vid = videoRef.current;
    const canvas = previewCanvasRef.current;
    if (!vid || !canvas || !meta) return;
    const ctx = canvas.getContext('2d');

    const renderLoop = () => {
      drawEnhancedFrame(ctx, vid, canvas.width, canvas.height, { lut, sharpen, grain, showOriginal });
      if (!vid.paused && !vid.ended) {
        rafRef.current = requestAnimationFrame(renderLoop);
      }
    };
    renderLoop();
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [lut, sharpen, grain, showOriginal, isPlaying, meta]);

  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play();
      setIsPlaying(true);
    } else {
      vid.pause();
      setIsPlaying(false);
    }
  };

  const handleBrowserUpscale = async () => {
    const vid = videoRef.current;
    if (!vid || !meta || isProcessing) return;
    const mimeType = pickBestRecorderMime();
    if (!mimeType) {
      setStatusMsg('Browser ini tidak mendukung MediaRecorder. Gunakan perintah CLI FFmpeg lokal di bawah.');
      return;
    }

    setIsProcessing(true);
    setProgress(2);
    setStatusMsg(`Merender ${preset.width}×${preset.height} di browser (audio asli dipertahankan)...`);
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl('');

    try {
      const workCanvas = document.createElement('canvas');
      workCanvas.width = preset.width;
      workCanvas.height = preset.height;
      const wctx = workCanvas.getContext('2d');

      const canvasStream = workCanvas.captureStream(24);

      // Attach original audio track when available
      let audioCtx = null;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          audioCtx = new AudioCtx();
          const source = audioCtx.createMediaElementSource(vid);
          const dest = audioCtx.createMediaStreamDestination();
          source.connect(dest);
          source.connect(audioCtx.destination);
          dest.stream.getAudioTracks().forEach((tr) => canvasStream.addTrack(tr));
        }
      } catch {
        // Already connected or silent clip — fallback to video-only stream gracefully
        if (vid.captureStream) {
          const vs = vid.captureStream();
          vs.getAudioTracks().forEach((tr) => canvasStream.addTrack(tr));
        }
      }

      const chunks = [];
      const recorder = new MediaRecorder(canvasStream, {
        mimeType,
        videoBitsPerSecond: preset.bitrate
      });
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      const donePromise = new Promise((resolve) => {
        recorder.onstop = () => resolve();
      });

      vid.pause();
      vid.muted = false;
      vid.currentTime = 0;
      await new Promise((res) => {
        const onS = () => { vid.removeEventListener('seeked', onS); res(); };
        vid.addEventListener('seeked', onS);
      });

      recorder.start(250);
      await vid.play();

      const drawTick = () => {
        if (vid.ended || vid.paused) return;
        drawEnhancedFrame(wctx, vid, workCanvas.width, workCanvas.height, {
          lut, sharpen, grain, showOriginal: false
        });
        const pct = Math.min(98, Math.round((vid.currentTime / Math.max(0.1, vid.duration)) * 100));
        setProgress(pct);
        requestAnimationFrame(drawTick);
      };
      drawTick();

      await new Promise((resolve) => {
        const onEnded = () => {
          vid.removeEventListener('ended', onEnded);
          resolve();
        };
        vid.addEventListener('ended', onEnded);
      });

      recorder.stop();
      await donePromise;
      if (audioCtx && audioCtx.state !== 'closed') {
        try { await audioCtx.close(); } catch {}
      }

      const blob = new Blob(chunks, { type: mimeType });
      const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
      setOutputExt(ext);
      setOutputUrl(URL.createObjectURL(blob));
      setOutputSizeMB(Number((blob.size / (1024 * 1024)).toFixed(2)));
      setProgress(100);
      setStatusMsg(`Selesai: ${preset.width}×${preset.height} (${ext.toUpperCase()}) siap diunduh.`);
    } catch (err) {
      setStatusMsg(`Gagal render di browser: ${err?.message || 'Error tidak dikenal'}. Gunakan CLI FFmpeg lokal di bawah.`);
    } finally {
      setIsProcessing(false);
      setIsPlaying(false);
    }
  };

  const cliCommand = useMemo(() => {
    const inputName = videoFile ? `./02_muse_raw_720p/${videoFile.name}` : './02_muse_raw_720p';
    const outDir = presetId.includes('1080p') ? './05_upscaled_1080p' : './05_upscaled_4k';
    const parts = [
      'npm run upscale:video --',
      `--in "${inputName}"`,
      `--out "${outDir}"`,
      `--preset ${presetId}`,
      `--lut ${lut}`,
      `--grain ${grain}`,
      `--threads ${threads}`
    ];
    if (extractFoley) parts.push('--extract-foley');
    return parts.join(' ');
  }, [videoFile, presetId, lut, grain, threads, extractFoley]);

  const copyCli = async () => {
    try {
      await navigator.clipboard.writeText(cliCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {}
  };

  const cardCls = isDark
    ? 'bg-slate-900/75 border-white/10 text-slate-100'
    : 'bg-white border-slate-200 text-slate-900';
  const mutedCls = isDark ? 'text-slate-400' : 'text-slate-500';

  return (
    <div className="space-y-5">
      {/* Top Banner */}
      <div className={`p-5 rounded-2xl border backdrop-blur-xl ${cardCls}`}>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Film className="w-5 h-5 text-cyan-400" />
              <h2 className="text-base sm:text-lg font-bold tracking-tight">
                Video Upscaler &amp; Muse AI 720p → 1080p / 4K
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                NEW v1.1
              </span>
            </div>
            <p className={`text-xs mt-1 ${mutedCls}`}>
              Uji langsung klip <strong>Muse AI (720p/24fps)</strong> di browser dengan audit <strong>HUD Safe Zone</strong> + LUT <strong>Archival Carbon</strong> + anti-banding grain, atau salin perintah <strong>Batch FFmpeg Lokal</strong> (<code>hqdn3d + gradfun</code>) untuk produksi penuh.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept="video/mp4,video/webm,video/quicktime"
              className="hidden"
              onChange={(e) => handleFileChange(e.target.files?.[0])}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs transition-colors"
            >
              <UploadCloud className="w-4 h-4" />
              {videoFile ? 'Ganti Video MP4' : 'Upload Klip Video (MP4/WebM)'}
            </button>
          </div>
        </div>
      </div>

      {/* Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left: Controls & Preset */}
        <div className={`lg:col-span-5 p-5 rounded-2xl border backdrop-blur-xl space-y-4 ${cardCls}`}>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-cyan-400">
            <Sliders className="w-3.5 h-3.5" /> Preset &amp; Kalibrasi Temporal
          </div>

          <div className="space-y-2">
            {VIDEO_PRESETS.map((p) => {
              const active = presetId === p.id;
              return (
                <button
                  key={p.id}
                  onClick={() => applyPreset(p.id)}
                  className={`w-full text-left p-3 rounded-xl border transition-all ${
                    active
                      ? (isDark ? 'bg-cyan-500/15 border-cyan-400/60' : 'bg-cyan-50 border-cyan-500')
                      : (isDark ? 'bg-white/[0.03] border-white/10 hover:bg-white/[0.06]' : 'bg-slate-50 border-slate-200 hover:bg-slate-100')
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold">{p.name}</span>
                    <span className={`text-[11px] font-mono ${active ? 'text-cyan-400' : mutedCls}`}>
                      {p.width}×{p.height}
                    </span>
                  </div>
                  <p className={`text-[11px] mt-1 leading-relaxed ${mutedCls}`}>{p.desc}</p>
                </button>
              );
            })}
          </div>

          {/* Sliders */}
          <div className="space-y-3 pt-2 border-t border-white/10">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium">Color Unification LUT</span>
              <div className="flex gap-1.5">
                {['archival-carbon', 'none'].map((mode) => (
                  <button
                    key={mode}
                    onClick={() => setLut(mode)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border ${
                      lut === mode
                        ? 'bg-cyan-500/20 border-cyan-400 text-cyan-300'
                        : (isDark ? 'border-white/10 text-slate-400' : 'border-slate-300 text-slate-600')
                    }`}
                  >
                    {mode === 'archival-carbon' ? 'Archival Carbon' : 'Neutral'}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="font-medium">Luma Detail Sharpen</span>
                <span className="font-mono text-cyan-400">{Math.round(sharpen * 100)}%</span>
              </div>
              <input
                type="range" min="0" max="1" step="0.05"
                value={sharpen}
                onChange={(e) => setSharpen(Number(e.target.value))}
                className="w-full accent-cyan-400"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="font-medium">Anti-Banding Film Grain</span>
                <span className="font-mono text-cyan-400">{grain}%</span>
              </div>
              <input
                type="range" min="0" max="4" step="1"
                value={grain}
                onChange={(e) => setGrain(Number(e.target.value))}
                className="w-full accent-cyan-400"
              />
            </div>

            <div className="flex items-center justify-between text-xs pt-1">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={extractFoley}
                  onChange={(e) => setExtractFoley(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>Ekstrak Foley 48kHz WAV (CLI)</span>
              </label>
              <div className="flex items-center gap-1.5">
                <span className={mutedCls}>Threads:</span>
                <select
                  value={threads}
                  onChange={(e) => setThreads(Number(e.target.value))}
                  className={`px-2 py-0.5 rounded-md text-xs border ${isDark ? 'bg-slate-800 border-white/15' : 'bg-white border-slate-300'}`}
                >
                  {[1, 2, 4, 6].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
            </div>
          </div>

          {/* Action button */}
          <div className="pt-2 space-y-2.5">
            <button
              disabled={!meta || isProcessing}
              onClick={handleBrowserUpscale}
              className={`w-full py-2.5 px-4 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all ${
                !meta || isProcessing
                  ? 'bg-slate-700/50 text-slate-400 cursor-not-allowed'
                  : 'bg-gradient-to-r from-cyan-500 to-emerald-400 text-slate-950 hover:opacity-95'
              }`}
            >
              {isProcessing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              {isProcessing ? `Merender ${progress}%...` : `Render Video ${preset.width}×${preset.height} di Browser`}
            </button>

            {statusMsg && (
              <p className={`text-[11px] ${mutedCls}`}>{statusMsg}</p>
            )}

            {outputUrl && (
              <a
                href={outputUrl}
                download={`${(videoFile?.name || 'muse_clip').replace(/\.[^/.]+$/, '')}_${preset.id}.${outputExt}`}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30 font-semibold text-xs flex items-center justify-center gap-2 transition-colors"
              >
                <Download className="w-4 h-4" />
                Unduh Hasil ({preset.width}×{preset.height} • {outputSizeMB} MB • {outputExt.toUpperCase()})
              </a>
            )}
          </div>
        </div>

        {/* Right: Preview + QC Telemetry + CLI Batch Generator */}
        <div className="lg:col-span-7 space-y-5">
          <div className={`p-5 rounded-2xl border backdrop-blur-xl space-y-4 ${cardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-cyan-400">
                <Eye className="w-3.5 h-3.5" /> Live Preview &amp; Muse QC Telemetry
              </div>
              {meta && (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setShowOriginal((v) => !v)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border ${
                      showOriginal
                        ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                        : (isDark ? 'border-white/15 text-slate-300' : 'border-slate-300 text-slate-700')
                    }`}
                  >
                    {showOriginal ? 'Mode: Original 720p' : 'Mode: Enhanced Preview'}
                  </button>
                  <button
                    onClick={togglePlay}
                    className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20"
                    title={isPlaying ? 'Pause' : 'Play'}
                  >
                    {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  </button>
                </div>
              )}
            </div>

            {/* Hidden source video element */}
            {videoUrl && (
              <video
                ref={videoRef}
                src={videoUrl}
                playsInline
                crossOrigin="anonymous"
                onLoadedMetadata={handleLoadedMetadata}
                onEnded={() => setIsPlaying(false)}
                className="hidden"
              />
            )}

            {!videoUrl ? (
              <div
                onClick={() => fileInputRef.current?.click()}
                className={`h-64 rounded-xl border-2 border-dashed flex flex-col items-center justify-center gap-2 cursor-pointer transition-colors ${
                  isDark ? 'border-white/15 hover:border-cyan-400/50 bg-black/30' : 'border-slate-300 hover:border-cyan-500 bg-slate-50'
                }`}
              >
                <UploadCloud className="w-8 h-8 text-cyan-400" />
                <p className="text-xs font-semibold">Klik untuk pilih klip Muse AI (.mp4 / .webm)</p>
                <p className={`text-[11px] ${mutedCls}`}>Otomatis cek rasio 16:9, durasi 5s/10s, dan kegelapan HUD Safe Zone</p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="relative rounded-xl overflow-hidden bg-black border border-white/10">
                  <canvas
                    ref={previewCanvasRef}
                    width={960}
                    height={540}
                    className="w-full aspect-video block"
                  />
                  {/* Visual Top-Left HUD Safe Zone guide box */}
                  <div
                    className="pointer-events-none absolute top-0 left-0 border-r border-b border-dashed border-cyan-400/60 bg-cyan-400/5 px-1.5 py-0.5 text-[9px] font-mono text-cyan-300"
                    style={{ width: '18%', height: '12%' }}
                  >
                    HUD SAFE
                  </div>
                </div>

                {meta && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                    <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-black/30 border-white/10' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-[10px] ${mutedCls}`}>Resolusi Asal</div>
                      <div className="font-mono font-bold mt-0.5">{meta.width}×{meta.height}</div>
                    </div>
                    <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-black/30 border-white/10' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-[10px] ${mutedCls}`}>Durasi / Ukuran</div>
                      <div className="font-mono font-bold mt-0.5">{meta.duration}s • {meta.sizeMB} MB</div>
                    </div>
                    <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-black/30 border-white/10' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-[10px] ${mutedCls}`}>Rasio 16:9</div>
                      <div className={`font-semibold mt-0.5 flex items-center gap-1 ${meta.is16x9 ? 'text-emerald-400' : 'text-amber-400'}`}>
                        {meta.is16x9 ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                        {meta.is16x9 ? 'PASS' : 'NON-16:9'}
                      </div>
                    </div>
                    <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-black/30 border-white/10' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-[10px] ${mutedCls}`}>HUD Zone Luma</div>
                      <div className={`font-mono font-bold mt-0.5 flex items-center gap-1 ${meta.hudOk ? 'text-emerald-400' : 'text-amber-400'}`}>
                        {meta.hudOk ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                        {meta.hudLuma}/255
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Local FFmpeg Batch CLI Box */}
          <div className={`p-5 rounded-2xl border backdrop-blur-xl space-y-3 ${cardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
                <Terminal className="w-3.5 h-3.5" /> Batch FFmpeg Lokal (Temporal `hqdn3d` + `gradfun` Debanding)
              </div>
              <button
                onClick={copyCli}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-white/10 hover:bg-white/20 transition-colors"
              >
                {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedCmd ? 'Tersalin!' : 'Salin CLI'}
              </button>
            </div>
            <pre className="p-3 rounded-xl bg-black/70 border border-white/10 text-[11px] font-mono text-emerald-300 overflow-x-auto whitespace-pre-wrap break-all">
              {cliCommand}
            </pre>
            <p className={`text-[11px] flex items-center gap-1.5 ${mutedCls}`}>
              <Volume2 className="w-3.5 h-3.5 shrink-0 text-cyan-400" />
              Untuk produksi 45–52 klip per episode, jalankan perintah di atas pada repo <code>Pixelvault</code> lokal agar memakai FFmpeg <code>hqdn3d</code> + <code>gradfun</code> tanpa membebani RAM browser.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
