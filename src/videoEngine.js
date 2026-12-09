import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

export const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// GPU Fragment Shader: Y-Luma 5-tap Unsharp (zero chroma halo) + Archival Carbon LUT + 24fps Anti-Banding Grain
export const FRAG_SRC = `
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

  if (u_sharpen > 0.001) {
    vec3 n = texture2D(u_tex, v_uv + vec2(0.0, -u_texel.y)).rgb;
    vec3 s = texture2D(u_tex, v_uv + vec2(0.0,  u_texel.y)).rgb;
    vec3 e = texture2D(u_tex, v_uv + vec2( u_texel.x, 0.0)).rgb;
    vec3 w = texture2D(u_tex, v_uv + vec2(-u_texel.x, 0.0)).rgb;
    vec3 lap = 4.0 * c - (n + s + e + w);
    float lumDelta = dot(lap, vec3(0.299, 0.587, 0.114)) * (u_sharpen * 0.65);
    c = clamp(c + vec3(lumDelta), 0.0, 1.0);
  }

  if (u_lut > 0.5) {
    float luma = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(luma), c, 0.86);
    c = clamp((c - 0.5) * 1.04 + 0.505, 0.0, 1.0);
    c = pow(c, vec3(1.02));
  }

  if (u_grain > 0.001) {
    float g = (hash12(gl_FragCoord.xy + floor(u_time * 24.0) * 13.37) - 0.5) * (u_grain * 0.018);
    c = clamp(c + vec3(g), 0.0, 1.0);
  }

  gl_FragColor = vec4(c, 1.0);
}`;

export function createWebGLRenderer(canvas) {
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
    draw(vid, opts, overrideTime = null) {
      if (vid.readyState < 2) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vid);
      gl.uniform2f(uTexel, 1 / Math.max(1, vid.videoWidth), 1 / Math.max(1, vid.videoHeight));
      gl.uniform1f(uSharpen, opts.sharpen);
      gl.uniform1f(uLut, opts.lut === 'archival-carbon' ? 1.0 : 0.0);
      gl.uniform1f(uGrain, opts.grain);
      gl.uniform1f(uTime, overrideTime !== null ? overrideTime : (vid.currentTime || 0));
      gl.uniform1f(uOrig, opts.showOriginal ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.finish();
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

export async function detectBrowserVideoCapabilities() {
  const hasWebCodecs = typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
  const hasAudioEncoder = typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined';
  const hasMediaRecorder = typeof MediaRecorder !== 'undefined';
  const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

  let supports4kWebCodecs = false;
  let supports1080WebCodecs = false;
  if (hasWebCodecs) {
    const c4k = await resolveEncoderConfig(3840, 2160, 24, 18_000_000, false);
    const c1080 = await resolveEncoderConfig(1920, 1080, 24, 9_000_000, false);
    supports4kWebCodecs = Boolean(c4k);
    supports1080WebCodecs = Boolean(c1080);
  }

  return {
    hasWebCodecs,
    hasAudioEncoder,
    hasMediaRecorder,
    isIOS,
    supports4kWebCodecs,
    supports1080WebCodecs
  };
}

async function resolveEncoderConfig(width, height, fps, bitrate, allowStepDown = true) {
  if (typeof VideoEncoder === 'undefined') return null;

  const ensureEven = (n) => Math.max(2, Math.round(n / 2) * 2);
  const w0 = ensureEven(width);
  const h0 = ensureEven(height);
  const ratio = w0 / h0;

  const tiers = [[w0, h0, bitrate]];
  if (allowStepDown) {
    if (w0 > 2560) tiers.push([2560, ensureEven(2560 / ratio), Math.min(bitrate, 14_000_000)]);
    if (w0 > 1920) tiers.push([1920, ensureEven(1920 / ratio), Math.min(bitrate, 10_000_000)]);
    if (w0 > 1280) tiers.push([1280, ensureEven(1280 / ratio), Math.min(bitrate, 6_000_000)]);
  }

  for (const [tw, th, tbr] of tiers) {
    const codecs = tw > 2560
      ? ['avc1.640033', 'avc1.4d0033', 'avc1.640032', 'avc1.420033']
      : tw > 1920
      ? ['avc1.640032', 'avc1.640033', 'avc1.4d0032']
      : ['avc1.64002a', 'avc1.640028', 'avc1.4d002a', 'avc1.420028'];

    for (const hw of ['prefer-hardware', 'no-preference']) {
      for (const codec of codecs) {
        try {
          const cfg = {
            codec,
            width: tw,
            height: th,
            bitrate: tbr,
            framerate: fps,
            hardwareAcceleration: hw,
            avc: { format: 'avc' }
          };
          const res = await VideoEncoder.isConfigSupported(cfg);
          if (res?.supported) {
            return { config: res.config || cfg, width: tw, height: th, codec, steppedDown: tw !== w0 };
          }
        } catch {
          // try next codec
        }
      }
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function seekVideo(vid, targetTime) {
  return new Promise((resolve, reject) => {
    const safeT = Math.min(Math.max(0, targetTime), Math.max(0, (vid.duration || 0) - 0.005));
    if (Math.abs((vid.currentTime || 0) - safeT) < 0.001 && vid.readyState >= 2) {
      return resolve();
    }
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    }, 1500);
    const onSeeked = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error('Gagal seek frame video'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      vid.removeEventListener('seeked', onSeeked);
      vid.removeEventListener('error', onError);
    };
    vid.addEventListener('seeked', onSeeked, { once: true });
    vid.addEventListener('error', onError, { once: true });
    vid.currentTime = safeT;
  });
}

async function tryDecodeAudio(file) {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  let ctx = null;
  try {
    const buf = await file.arrayBuffer();
    ctx = new AudioCtx();
    const audioBuffer = await ctx.decodeAudioData(buf.slice(0));
    const channels = Math.min(2, audioBuffer.numberOfChannels || 1);
    const sampleRate = audioBuffer.sampleRate || 48000;
    const support = await AudioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      numberOfChannels: channels,
      sampleRate,
      bitrate: 192_000
    });
    if (!support?.supported) return null;
    return { audioBuffer, channels, sampleRate, config: support.config };
  } catch {
    return null;
  } finally {
    if (ctx && ctx.state !== 'closed') {
      try { await ctx.close(); } catch {}
    }
  }
}

/**
 * TIER 1: Non-Real-Time Frame-Exact WebCodecs MP4 Encoder (iPhone iOS 16.4+ & macOS/Desktop)
 * Zero wall-clock frame drops, zero 0:00-0:04 freeze, exact 24/30 fps timestamps!
 */
export async function renderVideoWebCodecs({
  file,
  videoUrl,
  width,
  height,
  fps = 24,
  bitrate = 14_000_000,
  lut = 'archival-carbon',
  sharpen = 0.45,
  grain = 2,
  signal,
  onProgress
}) {
  const resolved = await resolveEncoderConfig(width, height, fps, bitrate, true);
  if (!resolved) {
    throw new Error('Perangkat tidak mendukung WebCodecs H.264 encoder untuk resolusi ini.');
  }

  const outW = resolved.width;
  const outH = resolved.height;

  // Attach hidden video in DOM so iOS Safari VideoToolbox decodes every seeked frame reliably
  const vid = document.createElement('video');
  vid.src = videoUrl;
  vid.muted = true;
  vid.playsInline = true;
  vid.preload = 'auto';
  vid.crossOrigin = 'anonymous';
  vid.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;';
  document.body.appendChild(vid);

  let glRenderer = null;
  let videoEncoder = null;
  let audioEncoder = null;

  try {
    await new Promise((resolve, reject) => {
      if (vid.readyState >= 2) return resolve();
      vid.onloadeddata = resolve;
      vid.onerror = () => reject(new Error('Gagal membuka video untuk WebCodecs'));
    });

    const duration = vid.duration || 0;
    if (duration <= 0.05) throw new Error('Durasi video tidak valid');

    const totalFrames = Math.max(1, Math.round(duration * fps));
    const frameDurUs = Math.round(1_000_000 / fps);

    onProgress?.({ pct: 3, frame: 0, totalFrames, phase: 'Menyiapkan audio & GPU shader...' });
    const decodedAudio = await tryDecodeAudio(file);

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width: outW,
        height: outH
      },
      audio: decodedAudio
        ? {
            codec: 'aac',
            numberOfChannels: decodedAudio.channels,
            sampleRate: decodedAudio.sampleRate
          }
        : undefined,
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset'
    });

    let encoderErr = null;
    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => { encoderErr = err; }
    });
    videoEncoder.configure(resolved.config);

    // Encode Audio first (offline, instantaneous, exact sample timestamps)
    if (decodedAudio) {
      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => { encoderErr = err; }
      });
      audioEncoder.configure({
        codec: 'mp4a.40.2',
        numberOfChannels: decodedAudio.channels,
        sampleRate: decodedAudio.sampleRate,
        bitrate: 192_000
      });

      const ab = decodedAudio.audioBuffer;
      const chCount = decodedAudio.channels;
      const sr = decodedAudio.sampleRate;
      const totalSamples = Math.min(ab.length, Math.ceil(duration * sr));
      const chunkFrames = 4096;

      for (let off = 0; off < totalSamples; off += chunkFrames) {
        if (signal?.aborted) throw new Error('Render dibatalkan');
        const frames = Math.min(chunkFrames, totalSamples - off);
        const planar = new Float32Array(frames * chCount);
        for (let c = 0; c < chCount; c++) {
          const chData = ab.getChannelData(Math.min(c, ab.numberOfChannels - 1));
          planar.set(chData.subarray(off, off + frames), c * frames);
        }
        const ad = new AudioData({
          format: 'f32-planar',
          sampleRate: sr,
          numberOfFrames: frames,
          numberOfChannels: chCount,
          timestamp: Math.round((off / sr) * 1_000_000),
          data: planar
        });
        audioEncoder.encode(ad);
        ad.close();
        if (audioEncoder.encodeQueueSize > 8) await sleep(4);
      }
      await audioEncoder.flush();
    }

    // Prepare GPU WebGL canvas
    const workCanvas = document.createElement('canvas');
    workCanvas.width = outW;
    workCanvas.height = outH;
    glRenderer = createWebGLRenderer(workCanvas);
    const fallbackCtx = glRenderer ? null : workCanvas.getContext('2d');

    const startWall = performance.now();

    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) throw new Error('Render dibatalkan');
      if (encoderErr) throw encoderErr;

      const tSec = i / fps;
      await seekVideo(vid, tSec);

      if (glRenderer) {
        glRenderer.draw(vid, { lut, sharpen, grain, showOriginal: false }, tSec);
      } else if (fallbackCtx) {
        fallbackCtx.imageSmoothingEnabled = true;
        fallbackCtx.imageSmoothingQuality = 'high';
        fallbackCtx.drawImage(vid, 0, 0, outW, outH);
      }

      const vf = new VideoFrame(workCanvas, {
        timestamp: i * frameDurUs,
        duration: frameDurUs
      });
      videoEncoder.encode(vf, { keyFrame: i === 0 || i % (fps * 2) === 0 });
      vf.close();

      // Backpressure guard so iPhone & older Macs stay cool & RAM-safe
      while (videoEncoder.encodeQueueSize > 4) {
        await sleep(8);
      }

      if (i % 3 === 0 || i === totalFrames - 1) {
        const elapsed = (performance.now() - startWall) / 1000;
        const rate = (i + 1) / Math.max(0.1, elapsed);
        const etaSec = Math.max(0, Math.round((totalFrames - (i + 1)) / Math.max(0.1, rate)));
        const pct = Math.min(97, Math.round(5 + ((i + 1) / totalFrames) * 92));
        onProgress?.({
          pct,
          frame: i + 1,
          totalFrames,
          etaSec,
          phase: `Frame-Exact ${outW}×${outH} (${i + 1}/${totalFrames} • ETA ${etaSec}s)`
        });
        await sleep(0);
      }
    }

    onProgress?.({ pct: 98, frame: totalFrames, totalFrames, etaSec: 0, phase: 'Finalisasi MP4...' });
    await videoEncoder.flush();
    if (encoderErr) throw encoderErr;

    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    const totalElapsed = Number(((performance.now() - startWall) / 1000).toFixed(1));

    return {
      blob,
      ext: 'mp4',
      width: outW,
      height: outH,
      fps,
      totalFrames,
      engine: 'webcodecs-mp4',
      codec: resolved.codec,
      steppedDown: resolved.steppedDown,
      audioIncluded: Boolean(decodedAudio),
      elapsedSec: totalElapsed
    };
  } finally {
    try { videoEncoder?.close(); } catch {}
    try { audioEncoder?.close(); } catch {}
    if (glRenderer) glRenderer.dispose();
    vid.pause();
    vid.src = '';
    if (vid.parentNode) vid.parentNode.removeChild(vid);
  }
}

function pickRecorderMime() {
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

/**
 * TIER 2: Fallback Real-Time WebGL MediaRecorder (capped at 1080p for legacy browsers without WebCodecs)
 */
export async function renderVideoRealtimeFallback({
  videoUrl,
  width,
  height,
  fps = 24,
  lut = 'archival-carbon',
  sharpen = 0.45,
  grain = 2,
  signal,
  onProgress
}) {
  const mimeType = pickRecorderMime();
  if (!mimeType) throw new Error('Browser tidak mendukung MediaRecorder.');

  const outW = Math.min(1920, width);
  const outH = Math.round(outW * (height / Math.max(1, width)));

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
      recVid.onerror = () => reject(new Error('Gagal memuat video fallback'));
    });

    const workCanvas = document.createElement('canvas');
    workCanvas.width = outW;
    workCanvas.height = outH;
    glRenderer = createWebGLRenderer(workCanvas);
    const fallbackCtx = glRenderer ? null : workCanvas.getContext('2d');

    const drawOnce = () => {
      if (glRenderer) glRenderer.draw(recVid, { lut, sharpen, grain, showOriginal: false });
      else if (fallbackCtx) fallbackCtx.drawImage(recVid, 0, 0, outW, outH);
    };

    await seekVideo(recVid, 0);
    drawOnce();

    const stream = workCanvas.captureStream(fps);
    let audioIncluded = false;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const srcNode = audioCtx.createMediaElementSource(recVid);
        const dest = audioCtx.createMediaStreamDestination();
        srcNode.connect(dest);
        dest.stream.getAudioTracks().forEach((tr) => {
          stream.addTrack(tr);
          audioIncluded = true;
        });
      }
    } catch {}

    const chunks = [];
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
    recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    const stopped = new Promise((r) => { recorder.onstop = r; });

    await recVid.play();
    await new Promise((resolve) => {
      const waitMove = () => {
        drawOnce();
        if (recVid.currentTime >= 0.03 || recVid.ended) return resolve();
        requestAnimationFrame(waitMove);
      };
      requestAnimationFrame(waitMove);
    });

    const startWall = performance.now();
    let renderedFrames = 0;
    recorder.start();

    const pump = () => {
      if (signal?.aborted) {
        recVid.pause();
        return;
      }
      if (recVid.ended || recVid.paused) return;
      drawOnce();
      renderedFrames += 1;
      const pct = Math.min(98, Math.round((recVid.currentTime / Math.max(0.1, recVid.duration)) * 100));
      onProgress?.({ pct, frame: renderedFrames, totalFrames: Math.round(recVid.duration * fps), phase: `WebGL Real-Time ${outW}×${outH}...` });
      requestAnimationFrame(pump);
    };
    requestAnimationFrame(pump);

    await new Promise((resolve) => {
      recVid.onended = resolve;
      if (signal) signal.addEventListener('abort', resolve, { once: true });
    });

    recorder.stop();
    await stopped;
    if (signal?.aborted) throw new Error('Render dibatalkan');

    const elapsedSec = Number(((performance.now() - startWall) / 1000).toFixed(1));
    const blob = new Blob(chunks, { type: mimeType });
    return {
      blob,
      ext: mimeType.includes('mp4') ? 'mp4' : 'webm',
      width: outW,
      height: outH,
      fps,
      totalFrames: renderedFrames,
      effectiveFps: Number((renderedFrames / Math.max(0.2, elapsedSec)).toFixed(1)),
      engine: 'webgl-realtime',
      codec: mimeType,
      steppedDown: outW !== width,
      audioIncluded,
      elapsedSec
    };
  } finally {
    recVid.pause();
    recVid.src = '';
    if (glRenderer) glRenderer.dispose();
    if (audioCtx && audioCtx.state !== 'closed') {
      try { await audioCtx.close(); } catch {}
    }
  }
}
