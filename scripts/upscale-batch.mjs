#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { VIDEO_PRESETS, detectVideoRuntime, upscaleVideoBatch, upscaleVideoFile } from '../tools/video-upscale.js';

function parseArgs(argv) {
  const args = {
    preset: 'muse-abyss-4k',
    threads: 2,
    extractFoley: false
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--in' || token === '-i') args.in = argv[++i];
    else if (token === '--out' || token === '-o') args.out = argv[++i];
    else if (token === '--preset' || token === '-p') args.preset = argv[++i];
    else if (token === '--lut') args.lut = argv[++i];
    else if (token === '--grain') args.grain = Number(argv[++i]);
    else if (token === '--threads' || token === '-t') args.threads = Number(argv[++i]);
    else if (token === '--crf') args.crf = Number(argv[++i]);
    else if (token === '--extract-foley') args.extractFoley = true;
    else if (token === '--list-presets') args.listPresets = true;
    else if (token === '--help' || token === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`
Pixelvault — Temporal-Stable Video Batch Upscaler (Muse AI 720p -> 1080p/4K)

Usage:
  npm run upscale:video -- --in <video.mp4|folder> --out <out.mp4|out_folder> [options]

Options:
  --preset, -p <id>   muse-abyss-4k (default) | muse-abyss-1080p | clean-4k-neutral
  --lut <mode>        archival-carbon | none
  --grain <0..5>      Film grain percentage (default: 2 on abyss presets, 0 on neutral)
  --threads, -t <n>   FFmpeg CPU threads (default: 2)
  --crf <n>           x264 quality CRF (default: 17)
  --extract-foley     Also export 48kHz PCM WAV sidecar from Muse native audio
  --list-presets      Print available video presets
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  if (args.listPresets) {
    console.log(JSON.stringify(VIDEO_PRESETS, null, 2));
    process.exit(0);
  }
  if (!args.in || !args.out) {
    printHelp();
    console.error('Error: --in dan --out wajib diisi.');
    process.exit(1);
  }

  const runtime = detectVideoRuntime();
  if (!runtime.available) {
    console.error('Error: ffmpeg / ffprobe tidak ditemukan di PATH.');
    process.exit(1);
  }

  const inPath = path.resolve(args.in);
  const outPath = path.resolve(args.out);
  const stat = await fs.stat(inPath);

  if (stat.isDirectory()) {
    console.log(`[Pixelvault Video] Batch upscaling: ${inPath} -> ${outPath} (preset=${args.preset}, threads=${args.threads})`);
    const { manifestPath, manifest } = await upscaleVideoBatch(inPath, outPath, args);
    console.log(`[Pixelvault Video] DONE: ${manifest.count} video(s). Manifest: ${manifestPath}`);
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    const finalOut = outPath.endsWith('.mp4')
      ? outPath
      : path.join(outPath, `${path.parse(inPath).name}_${args.preset}.mp4`);
    console.log(`[Pixelvault Video] Upscaling: ${inPath} -> ${finalOut} (preset=${args.preset}, threads=${args.threads})`);
    const res = await upscaleVideoFile(inPath, finalOut, args);
    console.log(JSON.stringify(res, null, 2));
  }
}

main().catch((err) => {
  console.error('[Pixelvault Video] FAILED:', err.message);
  process.exit(1);
});
