import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Film, UploadCloud, Download, Play, Pause, Sliders, Terminal,
  CheckCircle2, AlertTriangle, Copy, Check, RefreshCw, Eye, Sparkles, Volume2
} from 'lucide-react';

const VIDEO_PRESETS = [
  {
    id: 'muse-abyss-1080p',
    name: 'Muse Abyss 1080p (Browser & Lokal)',
    width: 1920,
    height: 1080,
    sharpen: 0.45,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 8_000_000,
    browserSafe: true,
    desc: '1280×720 → 1920×1080. Cepat di GPU WebGL browser & Mac Intel; anti-banding gelap + LUT Archival Carbon.'
  },
  {
    id: 'muse-abyss-4k',
    name: 'Muse Abyss 4K (Rekomendasi CLI FFmpeg)',
    width: 3840,
    height: 2160,
    sharpen: 0.55,
    lut: 'archival-carbon',
    grain: 2,
    bitrate: 18_000_000,
    browserSafe: false,
    desc: '1280×720 → 3840×2160. Render 4K real-time di browser rawan drop-frame; pakai CLI FFmpeg lokal untuk 24fps mulus.'
  },
  {
    id: 'clean-4k-neutral',
    name: 'Clean 4K Neutral (Rekomendasi CLI FFmpeg)',
    width: 3840,
    height: 2160,
    sharpen: 0.40,
    lut: 'none',
    grain: 0,
    bitrate: 18_000_000,
    browserSafe: false,
    desc: 'Upscale 4K netral tanpa LUT warna & tanpa grain (cocok untuk footage arsip terang).'
  }
];

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// GPU Fragment Shader: Y-Luma Unsharp Convolution (zero chroma halo) + Archival Carbon LUT + Temporal Film Grain
const FRAG_SRC = `
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform float u_sharpen;
uniform float u_lut;
uniform float u_grain;
uniform float u_time;
uniform float u_orig;
varying vec2 v_uv;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec3 c = texture2D(u_tex, v_uv).rgb;
  if (u_orig > 0.5) {
    gl_FragColor = vec4(c, 1.0);
    return;
  }

  // 1. Y-channel-only 5-tap unsharp mask (prevents chromatic haloing)
  if (u_sharpen > 0.001) {
    vec3 n = texture2D(u_tex, v_uv + vec2(0.0, -u_texel.y)).rgb;
    vec3 s = texture2D(u_tex, v_uv + vec2(0.0,  u_texel.y)).rgb;
    vec3 e = texture2D(u_tex, v_uv + vec2( u_texel.x, 0.0)).rgb;
    vec3 w = texture2D(u_tex, v_uv + vec2(-u_texel.x, 0.0)).rgb;
    vec3 lap = 4.0 * c - (n + s + e + w);
    float lumDelta = dot(lap, vec3(0.299, 0.587, 0.114)) * (u_sharpen * 0.65);
    c = clamp(c + vec3(lumDelta), 0.0, 1.0);
  }

  // 2. Archival Carbon LUT (subtle editorial contrast + restrained saturation + lifted floor)
  if (u_lut > 0.5) {
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, 0.86);
    c = clamp((c - 0.5) * 1.04 + 0.505, 0.0, 1.0);
    c = pow(c, vec3(1.02));
  }

  // 3. Anti-banding micro film grain (prevents dark-abyss compression blocks)
  if (u_grain > 0.001) {
    float g = (hash12(gl_FragCoord.xy + floor(u_time * 24.0) * 13.37) - 0.5) * (u_grain * 0.018);
    c = clamp(c + vec3(g), 0.0, 1.0);
  }

  gl_FragColor = vec4(c, 1.0);
}`;

function createWebGLRenderer(canvas) {
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance'
  });
  if (!gl) return null;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) return null;

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const locPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const uTexel = gl.getUniformLocation(prog, 'u_texel');
  const uSharpen = gl.getUniformLocation(prog, 'u_sharpen');
  const uLut = gl.getUniformLocation(prog, 'u_lut');
  const uGrain = gl.getUniformLocation(prog, 'u_grain');
  const uTime = gl.getUniformLocation(prog, 'u_time');
  const uOrig = gl.getUniformLocation(prog, 'u_orig');

  return {
    draw(vid, opts) {
      if (vid.readyState < 2) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vid);
      gl.uniform2f(uTexel, 1 / Math.max(1, vid.videoWidth), 1 / Math.max(1, vid.videoHeight));
      gl.uniform1f(uSharpen, opts.sharpen);
      gl.uniform1f(uLut, opts.lut === 'archival-carbon' ? 1.0 : 0.0);
      gl.uniform1f(uGrain, opts.grain);
      gl.uniform1f(uTime, vid.currentTime || 0);
      gl.uniform1f(uOrig, opts.showOriginal ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      gl.deleteTexture(tex);
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    }
  };
}

function pickBestRecorderMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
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
  const [fpsWarning, setFpsWarning] = useState('');
  const [outputUrl, setOutputUrl] = useState('');
  const [outputExt, setOutputExt] = useState('webm');
  const [outputSizeMB, setOutputSizeMB] = useState(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const fileInputRef = useRef(null);
  const videoRef = useRef(null);
  const previewCanvasRef = useRef(null);
  const previewGlRef = useRef(null);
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
    setFpsWarning('');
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
    setOutputSizeMB(null);
    setProgress(0);
    setStatusMsg('');
    setFpsWarning('');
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
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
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
    setFpsWarning('');
    // Cap browser real-time render safely at 1080p unless user explicitly uses local CLI for 4K
    const renderW = preset.browserSafe ? preset.width : 1920;
    const renderH = preset.browserSafe ? preset.height : 1080;
    const renderBitrate = preset.browserSafe ? preset.bitrate : 9_000_000;

    setStatusMsg(
      preset.browserSafe
        ? `Merender GPU WebGL ${renderW}×${renderH} (24fps)...`
        : `Mode browser otomatis dikunci ke ${renderW}×${renderH} agar bebas delay/patah-patah (untuk 4K penuh 3840×2160 gunakan CLI FFmpeg lokal).`
    );
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl('');

    // Use an isolated offscreen video element so AudioContext never conflicts on repeat runs
    const recVid = document.createElement('video');
    recVid.src = videoUrl;
    recVid.playsInline = true;
    recVid.muted = false;
    recVid.crossOrigin = 'anonymous';

    let glRenderer = null;
    let audioCtx = null;

    try {
      await new Promise((resolve, reject) => {
        recVid.onloadeddata = resolve;
        recVid.onerror = () => reject(new Error('Gagal memuat stream video'));
      });

      const workCanvas = document.createElement('canvas');
      workCanvas.width = renderW;
      workCanvas.height = renderH;
      glRenderer = createWebGLRenderer(workCanvas);
      const fallbackCtx = glRenderer ? null : workCanvas.getContext('2d');

      const drawOnce = () => {
        if (glRenderer) {
          glRenderer.draw(recVid, { lut, sharpen, grain, showOriginal: false });
        } else if (fallbackCtx) {
          fallbackCtx.imageSmoothingEnabled = true;
          fallbackCtx.imageSmoothingQuality = 'high';
          fallbackCtx.drawImage(recVid, 0, 0, renderW, renderH);
        }
      };

      // Pre-warm GPU shader & frame 0 BEFORE starting MediaRecorder (fixes 0:00-0:04 freeze!)
      recVid.currentTime = 0;
      await new Promise((res) => {
        const onS = () => { recVid.removeEventListener('seeked', onS); res(); };
        recVid.addEventListener('seeked', onS);
      });
      drawOnce();

      const canvasStream = workCanvas.captureStream(24);
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          audioCtx = new AudioCtx();
          const source = audioCtx.createMediaElementSource(recVid);
          const dest = audioCtx.createMediaStreamDestination();
          source.connect(dest);
          dest.stream.getAudioTracks().forEach((tr) => canvasStream.addTrack(tr));
        }
      } catch {
        if (recVid.captureStream) {
          recVid.captureStream().getAudioTracks().forEach((tr) => canvasStream.addTrack(tr));
        }
      }

      const chunks = [];
      const recorder = new MediaRecorder(canvasStream, {
        mimeType,
        videoBitsPerSecond: renderBitrate
      });
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      const stopPromise = new Promise((resolve) => {
        recorder.onstop = resolve;
      });

      // Start playback first, wait until decoder actually advances a frame, THEN start MediaRecorder
      await recVid.play();
      await new Promise((resolve) => {
        const waitMotion = () => {
          drawOnce();
          if (recVid.currentTime >= 0.03 || recVid.ended) return resolve();
          requestAnimationFrame(waitMotion);
        };
        requestAnimationFrame(waitMotion);
      });

      const startWall = performance.now();
      let renderedFrames = 0;
      recorder.start();

      const useRVFC = typeof recVid.requestVideoFrameCallback === 'function';
      const pump = () => {
        if (recVid.ended || recVid.paused) return;
        drawOnce();
        renderedFrames += 1;
        setProgress(Math.min(98, Math.round((recVid.currentTime / Math.max(0.1, recVid.duration)) * 100)));
        if (useRVFC) recVid.requestVideoFrameCallback(pump);
        else requestAnimationFrame(pump);
      };
      if (useRVFC) recVid.requestVideoFrameCallback(pump);
      else requestAnimationFrame(pump);

      await new Promise((resolve) => {
        recVid.onended = resolve;
      });

      drawOnce();
      recorder.stop();
      await stopPromise;

      const elapsedSec = (performance.now() - startWall) / 1000;
      const effectiveFps = renderedFrames / Math.max(0.2, elapsedSec);

      const blob = new Blob(chunks, { type: mimeType });
      const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
      setOutputExt(ext);
      setOutputUrl(URL.createObjectURL(blob));
      setOutputSizeMB(Number((blob.size / (1024 * 1024)).toFixed(2)));
      setProgress(100);
      setStatusMsg(`Selesai: ${renderW}×${renderH} (${ext.toUpperCase()}, ~${effectiveFps.toFixed(1)} fps efektif) siap diunduh.`);
      if (effectiveFps < 18) {
        setFpsWarning(`Perangkat hanya sanggup ~${effectiveFps.toFixed(1)} fps real-time di browser. Untuk hasil 24.00 fps bebas patah-patah, gunakan perintah Batch FFmpeg Lokal di sebelah kanan.`);
      }
    } catch (err) {
      setStatusMsg(`Gagal render di browser: ${err?.message || 'Error tidak dikenal'}. Gunakan CLI FFmpeg lokal di sebelah kanan.`);
    } finally {
      recVid.pause();
      recVid.src = '';
      if (glRenderer) glRenderer.dispose();
      if (audioCtx && audioCtx.state !== 'closed') {
        try { await audioCtx.close(); } catch {}
      }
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
                WebGL GPU + FFmpeg CLI
              </span>
            </div>
            <p className={`text-xs mt-1 ${mutedCls}`}>
              Preview &amp; render cepat <strong>1080p GPU WebGL</strong> langsung di browser (nol <code>ctx.filter</code> CPU bottleneck), plus generator <strong>Batch FFmpeg Lokal</strong> untuk master <strong>4K 24.00 fps presisi</strong> bebas patah-patah.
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

          {!preset.browserSafe && (
            <div className="p-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                <strong>Batas Fisika Browser (4K Real-Time):</strong> Encoding <code>3840×2160</code> real-time di Safari/Mac Intel pasti drop-frame. Tombol browser otomatis mengunci output ke <strong>1080p mulus</strong>; untuk <strong>4K penuh 24fps</strong> salin perintah <strong>Batch FFmpeg Lokal</strong> di sebelah kanan.
              </span>
            </div>
          )}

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
              {isProcessing
                ? `Merender GPU ${progress}%...`
                : `Render Cepat di Browser (1920×1080 WebGL)`}
            </button>

            {statusMsg && (
              <p className={`text-[11px] ${mutedCls}`}>{statusMsg}</p>
            )}

            {fpsWarning && (
              <div className="p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200">
                {fpsWarning}
              </div>
            )}

            {outputUrl && (
              <a
                href={outputUrl}
                download={`${(videoFile?.name || 'muse_clip').replace(/\.[^/.]+$/, '')}_1080p_webgl.${outputExt}`}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30 font-semibold text-xs flex items-center justify-center gap-2 transition-colors"
              >
                <Download className="w-4 h-4" />
                Unduh Hasil Browser (1920×1080 • {outputSizeMB} MB • {outputExt.toUpperCase()})
              </a>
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
                    {showOriginal ? 'Mode: Original 720p' : 'Mode: Enhanced WebGL'}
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
                <Terminal className="w-3.5 h-3.5" /> Master 4K Tanpa Drop Frame — Batch FFmpeg Lokal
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
              FFmpeg merender <strong>non-real-time (frame-exact 24.00 fps)</strong> dengan <code>hqdn3d + Lanczos + gradfun</code> — hasilnya 100% mulus, audio sinkron tepat 0,00s, dan tidak mungkin delay/patah-patah.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
