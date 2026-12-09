import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Film, UploadCloud, Download, Play, Pause, Sliders, Terminal,
  CheckCircle2, AlertTriangle, Copy, Check, RefreshCw, Eye, Sparkles,
  Volume2, Cpu, Smartphone, Share2, Square
} from 'lucide-react';
import {
  createWebGLRenderer,
  detectBrowserVideoCapabilities,
  renderVideoWebCodecs,
  renderVideoRealtimeFallback
} from './videoEngine.js';

const VIDEO_PRESETS = [
  {
    id: 'muse-abyss-1080p',
    name: 'Muse Abyss 1080p',
    resMode: '1080p',
    width: 1920,
    height: 1080,
    fps: 24,
    sharpen: 0.45,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 10_000_000,
    desc: '1280×720 → 1920×1080 (24fps). Cepat di iPhone & Mac Intel, anti-banding gelap + LUT Archival Carbon.'
  },
  {
    id: 'muse-abyss-1440p',
    name: 'Muse Abyss 2K / 1440p',
    resMode: '1440p',
    width: 2560,
    height: 1440,
    fps: 24,
    sharpen: 0.50,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 15_000_000,
    desc: 'Sweet-spot YouTube VP9/AV1 (2560×1440) — sangat tajam, ringan untuk iPhone WebCodecs MP4.'
  },
  {
    id: 'muse-abyss-4k',
    name: 'Muse Abyss 4K UHD',
    resMode: '4k',
    width: 3840,
    height: 2160,
    fps: 24,
    sharpen: 0.55,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 20_000_000,
    desc: '1280×720 → 3840×2160. Frame-exact MP4 di WebCodecs (otomatis step-down aman jika GPU menolak 4K).'
  },
  {
    id: 'clean-4k-neutral',
    name: 'Clean 4K Neutral',
    resMode: '4k',
    width: 3840,
    height: 2160,
    fps: 24,
    sharpen: 0.40,
    lut: 'none',
    grain: 0,
    bitrate: 20_000_000,
    desc: 'Upscale netral tanpa LUT warna & tanpa grain (ideal untuk footage arsip NOAA/MBARI terang).'
  }
];

const RES_OPTIONS = [
  { id: 'source', label: 'Match Source', width: null, height: null, bitrate: 8_000_000 },
  { id: '1080p', label: '1080p (1920×1080)', width: 1920, height: 1080, bitrate: 10_000_000 },
  { id: '1440p', label: '2K (2560×1440)', width: 2560, height: 1440, bitrate: 15_000_000 },
  { id: '4k', label: '4K (3840×2160)', width: 3840, height: 2160, bitrate: 20_000_000 }
];

export default function VideoUpscale({ isDark }) {
  const [caps, setCaps] = useState(null);
  const [presetId, setPresetId] = useState('muse-abyss-1080p');
  const [resMode, setResMode] = useState('1080p');
  const [fps, setFps] = useState(24);
  const [engineMode, setEngineMode] = useState('auto'); // 'auto' | 'webcodecs' | 'realtime'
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
  const [progressInfo, setProgressInfo] = useState({ pct: 0, frame: 0, totalFrames: 0, phase: '' });
  const [resultInfo, setResultInfo] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [outputUrl, setOutputUrl] = useState('');
  const [outputBlob, setOutputBlob] = useState(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const fileInputRef = useRef(null);
  const videoRef = useRef(null);
  const previewCanvasRef = useRef(null);
  const previewGlRef = useRef(null);
  const rafRef = useRef(null);
  const abortRef = useRef(null);

  useEffect(() => {
    detectBrowserVideoCapabilities().then(setCaps);
  }, []);

  const targetDims = useMemo(() => {
    const opt = RES_OPTIONS.find((r) => r.id === resMode) || RES_OPTIONS[1];
    if (opt.id === 'source' && meta) {
      return { width: meta.width, height: meta.height, bitrate: 8_000_000 };
    }
    if (meta && meta.width && meta.height) {
      // Preserve source aspect ratio dynamically (handles both 16:9 and 9:16 Shorts!)
      const longTarget = opt.width || 1920;
      const isPortrait = meta.height > meta.width;
      const w = isPortrait ? Math.round((longTarget * (meta.width / meta.height)) / 2) * 2 : longTarget;
      const h = isPortrait ? longTarget : Math.round((longTarget * (meta.height / meta.width)) / 2) * 2;
      return { width: w, height: h, bitrate: opt.bitrate };
    }
    return { width: opt.width || 1920, height: opt.height || 1080, bitrate: opt.bitrate };
  }, [resMode, meta]);

  const applyPreset = (id) => {
    const found = VIDEO_PRESETS.find((p) => p.id === id);
    if (!found) return;
    setPresetId(found.id);
    setResMode(found.resMode);
    setFps(found.fps);
    setLut(found.lut);
    setSharpen(found.sharpen);
    setGrain(found.grain);
    setErrorMsg('');
  };

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      if (outputUrl) URL.revokeObjectURL(outputUrl);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (previewGlRef.current) {
        previewGlRef.current.dispose();
        previewGlRef.current = null;
      }
    };
  }, [videoUrl, outputUrl]);

  const handleFileChange = (file) => {
    if (!file) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl('');
    setOutputBlob(null);
    setResultInfo(null);
    setErrorMsg('');
    setProgressInfo({ pct: 0, frame: 0, totalFrames: 0, phase: '' });
    setMeta(null);
    setVideoFile(file);
    setVideoUrl(URL.createObjectURL(file));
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

  const drawPreviewFrame = (vid, opts) => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !vid) return;
    if (!previewGlRef.current) {
      previewGlRef.current = createWebGLRenderer(canvas);
    }
    if (previewGlRef.current) {
      previewGlRef.current.draw(vid, opts);
    } else {
      const ctx = canvas.getContext('2d');
      ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    }
  };

  const handleLoadedMetadata = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const w = vid.videoWidth;
    const h = vid.videoHeight;
    const dur = vid.duration || 0;
    const ratio = h ? w / h : 0;
    const is16x9 = Math.abs(ratio - 16 / 9) <= 0.03;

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
      drawPreviewFrame(vid, { lut, sharpen, grain, showOriginal });
    };
    vid.addEventListener('seeked', onSeeked);
    vid.currentTime = Math.min(0.5, Math.max(0, dur * 0.1));
  };

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !meta) return;
    const renderLoop = () => {
      drawPreviewFrame(vid, { lut, sharpen, grain, showOriginal });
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

  const cancelRender = () => {
    if (abortRef.current) abortRef.current.abort();
  };

  const handleHybridRender = async () => {
    if (!videoFile || !meta || isProcessing) return;
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
      setIsPlaying(false);
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsProcessing(true);
    setErrorMsg('');
    setResultInfo(null);
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl('');
    setOutputBlob(null);
    setProgressInfo({ pct: 1, frame: 0, totalFrames: Math.round(meta.duration * fps), phase: 'Memilih engine optimal...' });

    const useWebCodecs =
      engineMode === 'webcodecs' ||
      (engineMode === 'auto' && Boolean(caps?.hasWebCodecs && (caps?.supports1080WebCodecs || caps?.supports4kWebCodecs)));

    try {
      let res;
      if (useWebCodecs) {
        try {
          res = await renderVideoWebCodecs({
            file: videoFile,
            videoUrl,
            width: targetDims.width,
            height: targetDims.height,
            fps,
            bitrate: targetDims.bitrate,
            lut,
            sharpen,
            grain,
            signal: controller.signal,
            onProgress: setProgressInfo
          });
        } catch (wcErr) {
          if (controller.signal.aborted || engineMode === 'webcodecs') throw wcErr;
          setProgressInfo({ pct: 5, frame: 0, totalFrames: 0, phase: 'WebCodecs tidak cocok, beralih ke WebGL Fallback...' });
          res = await renderVideoRealtimeFallback({
            videoUrl,
            width: targetDims.width,
            height: targetDims.height,
            fps,
            lut,
            sharpen,
            grain,
            signal: controller.signal,
            onProgress: setProgressInfo
          });
        }
      } else {
        res = await renderVideoRealtimeFallback({
          videoUrl,
          width: targetDims.width,
          height: targetDims.height,
          fps,
          lut,
          sharpen,
          grain,
          signal: controller.signal,
          onProgress: setProgressInfo
        });
      }

      const url = URL.createObjectURL(res.blob);
      setOutputUrl(url);
      setOutputBlob(res.blob);
      setResultInfo({
        ...res,
        sizeMB: Number((res.blob.size / (1024 * 1024)).toFixed(2)),
        downloadName: `${videoFile.name.replace(/\.[^/.]+$/, '')}_${res.width}x${res.height}_${res.fps}fps.${res.ext}`
      });
      setProgressInfo({ pct: 100, frame: res.totalFrames, totalFrames: res.totalFrames, phase: 'Selesai!' });
    } catch (err) {
      setErrorMsg(err?.message || 'Render gagal.');
    } finally {
      abortRef.current = null;
      setIsProcessing(false);
    }
  };

  const handleNativeShare = async () => {
    if (!outputBlob || !resultInfo) return;
    try {
      const file = new File([outputBlob], resultInfo.downloadName, { type: outputBlob.type || 'video/mp4' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: resultInfo.downloadName
        });
      }
    } catch {}
  };

  const canShareFile = useMemo(() => {
    return typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
  }, []);

  const cliCommand = useMemo(() => {
    const inputName = videoFile ? `./02_muse_raw_720p/${videoFile.name}` : './02_muse_raw_720p';
    const cliPreset = resMode === '1080p' ? 'muse-abyss-1080p' : (lut === 'none' ? 'clean-4k-neutral' : 'muse-abyss-4k');
    const outDir = resMode === '1080p' ? './05_upscaled_1080p' : './05_upscaled_4k';
    const parts = [
      'npm run upscale:video --',
      `--in "${inputName}"`,
      `--out "${outDir}"`,
      `--preset ${cliPreset}`,
      `--lut ${lut}`,
      `--grain ${grain}`,
      `--threads ${threads}`
    ];
    if (extractFoley) parts.push('--extract-foley');
    return parts.join(' ');
  }, [videoFile, resMode, lut, grain, threads, extractFoley]);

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
      {/* Top Banner + Dynamic Hardware Capability Telemetry */}
      <div className={`p-5 rounded-2xl border backdrop-blur-xl ${cardCls}`}>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Film className="w-5 h-5 text-cyan-400" />
              <h2 className="text-base sm:text-lg font-bold tracking-tight">
                Hybrid Video Upscaler (iPhone + Mac + Batch FFmpeg)
              </h2>
              {caps?.hasWebCodecs ? (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
                  <Cpu className="w-3 h-3" /> WebCodecs Frame-Exact MP4 {caps.supports4kWebCodecs ? '(4K Ready)' : '(1080p Ready)'}
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  Fallback WebGL Mode
                </span>
              )}
              {caps?.isIOS && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 flex items-center gap-1">
                  <Smartphone className="w-3 h-3" /> iOS Safari Ready
                </span>
              )}
            </div>
            <p className={`text-xs ${mutedCls}`}>
              Mesin <strong>non-real-time frame-by-frame</strong> (<code>WebCodecs + WebGL GPU + MP4 Muxer</code>) — <strong>nol delay awal &amp; nol drop-frame</strong> di iPhone maupun Mac Intel, mendukung 16:9 maupun 9:16 Shorts secara dinamis.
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
              {videoFile ? 'Ganti Video' : 'Upload Klip Video (MP4/MOV)'}
            </button>
          </div>
        </div>
      </div>

      {/* Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left: Presets + Dynamic Resolution / FPS / Engine Controls */}
        <div className={`lg:col-span-5 p-5 rounded-2xl border backdrop-blur-xl space-y-4 ${cardCls}`}>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-cyan-400">
            <Sliders className="w-3.5 h-3.5" /> Preset Cepat &amp; Kontrol Dinamis
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {VIDEO_PRESETS.map((p) => {
              const active = presetId === p.id;
              return (
                <button
                  key={p.id}
                  onClick={() => applyPreset(p.id)}
                  className={`text-left p-2.5 rounded-xl border transition-all ${
                    active
                      ? (isDark ? 'bg-cyan-500/15 border-cyan-400/60' : 'bg-cyan-50 border-cyan-500')
                      : (isDark ? 'bg-white/[0.03] border-white/10 hover:bg-white/[0.06]' : 'bg-slate-50 border-slate-200 hover:bg-slate-100')
                  }`}
                >
                  <div className="text-xs font-bold">{p.name}</div>
                  <div className={`text-[10px] font-mono mt-0.5 ${active ? 'text-cyan-400' : mutedCls}`}>
                    {p.width}×{p.height} • {p.lut === 'none' ? 'Neutral' : 'Carbon'}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Dynamic Resolution, FPS & Engine Selectors */}
          <div className="grid grid-cols-2 gap-2.5 pt-2 border-t border-white/10 text-xs">
            <div>
              <label className={`block text-[10px] uppercase tracking-wider mb-1 ${mutedCls}`}>Target Resolusi</label>
              <select
                value={resMode}
                onChange={(e) => setResMode(e.target.value)}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs border ${isDark ? 'bg-slate-950 border-white/15' : 'bg-white border-slate-300'}`}
              >
                {RES_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={`block text-[10px] uppercase tracking-wider mb-1 ${mutedCls}`}>Frame Rate (Exact)</label>
              <select
                value={fps}
                onChange={(e) => setFps(Number(e.target.value))}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs border ${isDark ? 'bg-slate-950 border-white/15' : 'bg-white border-slate-300'}`}
              >
                <option value={24}>24 fps (Cinema / Muse)</option>
                <option value={30}>30 fps (Standard)</option>
              </select>
            </div>
            <div className="col-span-2">
              <label className={`block text-[10px] uppercase tracking-wider mb-1 ${mutedCls}`}>Engine Render Browser</label>
              <select
                value={engineMode}
                onChange={(e) => setEngineMode(e.target.value)}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs border ${isDark ? 'bg-slate-950 border-white/15' : 'bg-white border-slate-300'}`}
              >
                <option value="auto">Auto Hybrid (WebCodecs MP4 Frame-Exact → Fallback WebGL)</option>
                <option value="webcodecs">Paksa WebCodecs MP4 Frame-Exact (Zero Drop Frame)</option>
                <option value="realtime">Paksa WebGL Real-Time (Legacy)</option>
              </select>
            </div>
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
                <span className="font-medium">Luma Detail Sharpen (GPU)</span>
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

          {/* Render Action + Progress + Cancel */}
          <div className="pt-2 space-y-2.5">
            <div className="flex gap-2">
              <button
                disabled={!meta || isProcessing}
                onClick={handleHybridRender}
                className={`flex-1 py-2.5 px-4 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all ${
                  !meta || isProcessing
                    ? 'bg-slate-700/50 text-slate-400 cursor-not-allowed'
                    : 'bg-gradient-to-r from-cyan-500 to-emerald-400 text-slate-950 hover:opacity-95'
                }`}
              >
                {isProcessing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                {isProcessing
                  ? `Merender ${progressInfo.pct}%...`
                  : `Render Frame-Exact ${targetDims.width}×${targetDims.height} MP4`}
              </button>
              {isProcessing && (
                <button
                  onClick={cancelRender}
                  className="px-3 py-2.5 rounded-xl bg-rose-500/20 border border-rose-400/50 text-rose-300 hover:bg-rose-500/30 text-xs font-semibold flex items-center gap-1"
                >
                  <Square className="w-3.5 h-3.5" /> Batal
                </button>
              )}
            </div>

            {isProcessing && (
              <div className="space-y-1.5">
                <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-200"
                    style={{ width: `${progressInfo.pct}%` }}
                  />
                </div>
                <p className={`text-[11px] font-mono ${mutedCls}`}>{progressInfo.phase}</p>
              </div>
            )}

            {errorMsg && (
              <div className="p-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 text-[11px] text-rose-200">
                {errorMsg}
              </div>
            )}

            {resultInfo && outputUrl && (
              <div className="space-y-2 pt-1">
                <div className="p-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-[11px] text-emerald-200 space-y-0.5">
                  <div className="font-semibold flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    {resultInfo.width}×{resultInfo.height} • {resultInfo.fps} fps • {resultInfo.totalFrames} frame ({resultInfo.elapsedSec}s)
                  </div>
                  <div className="text-[10px] opacity-85 font-mono">
                    Engine: {resultInfo.engine} | Audio AAC: {resultInfo.audioIncluded ? 'Sinkron' : 'Senyap/Tidak ada'}
                    {resultInfo.steppedDown ? ' | Auto step-down sesuai batas GPU' : ''}
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <a
                    href={outputUrl}
                    download={resultInfo.downloadName}
                    className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30 font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <Download className="w-4 h-4" />
                    Unduh {resultInfo.ext.toUpperCase()} ({resultInfo.sizeMB} MB)
                  </a>
                  {canShareFile && (
                    <button
                      onClick={handleNativeShare}
                      className="py-2.5 px-3 rounded-xl bg-cyan-500/20 border border-cyan-400/50 text-cyan-300 hover:bg-cyan-500/30 font-semibold text-xs flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <Share2 className="w-4 h-4" /> Simpan ke Photos
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right: Preview + QC Telemetry + CLI Batch Generator */}
        <div className="lg:col-span-7 space-y-5">
          <div className={`p-5 rounded-2xl border backdrop-blur-xl space-y-4 ${cardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-cyan-400">
                <Eye className="w-3.5 h-3.5" /> Live WebGL Preview &amp; Muse QC Telemetry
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
                    {showOriginal ? 'Mode: Original' : 'Mode: Enhanced WebGL'}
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
                <p className="text-xs font-semibold">Klik untuk pilih klip Muse AI (.mp4 / .mov / .webm)</p>
                <p className={`text-[11px] ${mutedCls}`}>Otomatis deteksi WebCodecs iPhone/Mac, rasio 16:9/9:16, &amp; HUD Safe Zone</p>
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
                      <div className={`text-[10px] ${mutedCls}`}>Target Output</div>
                      <div className="font-mono font-bold mt-0.5 text-cyan-400">{targetDims.width}×{targetDims.height}</div>
                    </div>
                    <div className={`p-2.5 rounded-xl border ${isDark ? 'bg-black/30 border-white/10' : 'bg-slate-50 border-slate-200'}`}>
                      <div className={`text-[10px] ${mutedCls}`}>Durasi / Asal</div>
                      <div className="font-mono font-bold mt-0.5">{meta.duration}s • {meta.sizeMB} MB</div>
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
                <Terminal className="w-3.5 h-3.5" /> Batch 50+ Klip Offline — FFmpeg Lokal (`hqdn3d` + `gradfun`)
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
              Browser WebCodecs ideal untuk <strong>1–5 klip cepat di iPhone/Mac</strong>; untuk 1 episode penuh (45–52 klip + ekstrak foley WAV), jalankan perintah batch FFmpeg di atas.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
