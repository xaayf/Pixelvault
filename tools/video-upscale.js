import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const FFMPEG_CANDIDATES = [
  process.env.FFMPEG_BIN,
  '/usr/local/bin/ffmpeg',
  '/opt/homebrew/bin/ffmpeg',
  'ffmpeg'
].filter(Boolean);

const FFPROBE_CANDIDATES = [
  process.env.FFPROBE_BIN,
  '/usr/local/bin/ffprobe',
  '/opt/homebrew/bin/ffprobe',
  'ffprobe'
].filter(Boolean);

export const VIDEO_PRESETS = {
  'muse-abyss-4k': {
    id: 'muse-abyss-4k',
    name: 'Muse Abyss 4K (3840x2160, Temporal Denoise + Debanding)',
    width: 3840,
    height: 2160,
    fps: 24,
    crf: 17,
    preset: 'medium',
    lumaSharpen: 0.55,
    denoise: '1.2:1.2:4.5:4.5',
    debandStrength: 1.4,
    defaultLut: 'archival-carbon',
    defaultGrain: 2
  },
  'muse-abyss-1080p': {
    id: 'muse-abyss-1080p',
    name: 'Muse Abyss 1080p Fast (1920x1080, CPU-Friendly Iteration)',
    width: 1920,
    height: 1080,
    fps: 24,
    crf: 17,
    preset: 'medium',
    lumaSharpen: 0.48,
    denoise: '1.1:1.1:4.0:4.0',
    debandStrength: 1.3,
    defaultLut: 'archival-carbon',
    defaultGrain: 2
  },
  'clean-4k-neutral': {
    id: 'clean-4k-neutral',
    name: 'Clean 4K Neutral (3840x2160, No LUT / No Grain)',
    width: 3840,
    height: 2160,
    fps: null,
    crf: 16,
    preset: 'medium',
    lumaSharpen: 0.45,
    denoise: '0.8:0.8:3.0:3.0',
    debandStrength: 1.1,
    defaultLut: 'none',
    defaultGrain: 0
  }
};

function findExecutable(candidates) {
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function detectVideoRuntime() {
  const ffmpeg = findExecutable(FFMPEG_CANDIDATES);
  const ffprobe = findExecutable(FFPROBE_CANDIDATES);
  return {
    available: Boolean(ffmpeg && ffprobe),
    ffmpeg,
    ffprobe,
    presets: Object.values(VIDEO_PRESETS).map(({ id, name, width, height, fps }) => ({
      id,
      name,
      width,
      height,
      fps
    }))
  };
}

/**
 * Temporal-stable FFmpeg super-resolution filter graph for Muse Video 720p -> 1080p/4K:
 * 1) hqdn3d temporal chroma/spatial denoise (zero inter-frame flicker)
 * 2) Lanczos-3 accurate-rounding scale
 * 3) Y-channel-only unsharp detail synthesis (zero chroma halo)
 * 4) gradfun debanding for dark-abyss / Matte Carbon footage
 * 5) Optional Archival Carbon LUT + subtle 2% film grain to unify AI clips with NOAA/MBARI archival media
 */
export function buildVideoFilterGraph(options = {}) {
  const presetObj = VIDEO_PRESETS[options.preset || 'muse-abyss-4k'] || VIDEO_PRESETS['muse-abyss-4k'];
  const width = Number(options.width) || presetObj.width;
  const height = Number(options.height) || presetObj.height;
  const lut = options.lut ?? presetObj.defaultLut;
  const grainPct = options.grain !== undefined ? Number(options.grain) : presetObj.defaultGrain;

  const filters = [
    `hqdn3d=${presetObj.denoise}`,
    `scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int`,
    `unsharp=5:5:${presetObj.lumaSharpen}:3:3:0.0`,
    `gradfun=strength=${presetObj.debandStrength}:radius=16`
  ];

  if (lut === 'archival-carbon') {
    filters.push('eq=contrast=1.04:brightness=0.005:saturation=0.86:gamma=0.98');
  }

  if (grainPct > 0) {
    const strength = Math.max(1, Math.min(12, Math.round(grainPct * 2)));
    filters.push(`noise=alls=${strength}:allf=t+u`);
  }

  filters.push('format=yuv420p');
  return filters.join(',');
}

export async function probeVideo(filePath, ffprobeBin = null) {
  const ffprobe = ffprobeBin || findExecutable(FFPROBE_CANDIDATES);
  if (!ffprobe) {
    throw new Error('ffprobe tidak ditemukan di lingkungan ini.');
  }
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate,channels,sample_rate',
    '-of', 'json',
    filePath
  ]);
  return JSON.parse(stdout || '{}');
}

export async function upscaleVideoFile(inputPath, outputPath, options = {}) {
  const runtime = detectVideoRuntime();
  if (!runtime.available) {
    throw new Error('FFmpeg/FFprobe tidak tersedia di mesin ini.');
  }

  const presetId = options.preset || 'muse-abyss-4k';
  const presetObj = VIDEO_PRESETS[presetId];
  if (!presetObj) {
    throw new Error(`Preset tidak dikenal: "${presetId}". Pilihan: ${Object.keys(VIDEO_PRESETS).join(', ')}`);
  }

  const threads = Number(options.threads) || 2;
  const vf = buildVideoFilterGraph({ ...options, preset: presetId });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const args = ['-y', '-i', inputPath, '-vf', vf];
  const targetFps = options.fps !== undefined ? Number(options.fps) : presetObj.fps;
  if (targetFps) {
    args.push('-r', String(targetFps));
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', options.encoderPreset || presetObj.preset,
    '-crf', String(options.crf ?? presetObj.crf),
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-threads', String(threads),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    outputPath
  );

  const startedAt = Date.now();
  await execFileAsync(runtime.ffmpeg, args, { maxBuffer: 20 * 1024 * 1024 });

  let foleyWavPath = null;
  if (options.extractFoley) {
    const parsed = path.parse(outputPath);
    foleyWavPath = path.join(parsed.dir, `${parsed.name}.foley.wav`);
    try {
      await execFileAsync(runtime.ffmpeg, [
        '-y', '-i', inputPath,
        '-vn', '-acodec', 'pcm_s16le', '-ar', '48000', '-ac', '2',
        foleyWavPath
      ]);
    } catch {
      foleyWavPath = null;
    }
  }

  const inInfo = await probeVideo(inputPath, runtime.ffprobe);
  const outInfo = await probeVideo(outputPath, runtime.ffprobe);
  const inV = (inInfo.streams || []).find((s) => s.codec_type === 'video') || {};
  const outV = (outInfo.streams || []).find((s) => s.codec_type === 'video') || {};

  return {
    ok: true,
    preset: presetId,
    input: inputPath,
    output: outputPath,
    foleyWav: foleyWavPath,
    sourceResolution: `${inV.width || '?'}x${inV.height || '?'}`,
    outputResolution: `${outV.width || '?'}x${outV.height || '?'}`,
    durationSec: Number(Number(outInfo.format?.duration || 0).toFixed(3)),
    elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    filterGraph: vf
  };
}

export async function upscaleVideoBatch(inputDir, outputDir, options = {}) {
  const entries = await fs.readdir(inputDir, { withFileTypes: true });
  const videoFiles = entries
    .filter((e) => e.isFile() && /\.(mp4|mov|mkv|webm)$/i.test(e.name))
    .map((e) => e.name)
    .sort();

  await fs.mkdir(outputDir, { recursive: true });
  const results = [];

  for (const fileName of videoFiles) {
    const inPath = path.join(inputDir, fileName);
    const outName = `${path.parse(fileName).name}_${options.preset || 'muse-abyss-4k'}.mp4`;
    const outPath = path.join(outputDir, outName);
    const res = await upscaleVideoFile(inPath, outPath, options);
    results.push(res);
  }

  const manifestPath = path.join(outputDir, 'upscale_manifest.json');
  const manifest = {
    generatedAt: new Date().toISOString(),
    preset: options.preset || 'muse-abyss-4k',
    threads: Number(options.threads) || 2,
    count: results.length,
    items: results
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifestPath, manifest };
}
