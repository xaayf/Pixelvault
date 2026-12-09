import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildVideoFilterGraph, detectVideoRuntime, upscaleVideoFile } from '../tools/video-upscale.js';

async function main() {
  const vf4k = buildVideoFilterGraph({ preset: 'muse-abyss-4k' });
  assert.ok(vf4k.includes('hqdn3d='), 'Must include temporal hqdn3d denoise');
  assert.ok(vf4k.includes('scale=3840:2160:flags=lanczos'), 'Must scale to 4K via Lanczos');
  assert.ok(vf4k.includes('unsharp=5:5:0.55:3:3:0.0'), 'Must sharpen Y-luma only');
  assert.ok(vf4k.includes('gradfun='), 'Must include dark-abyss debanding');

  const runtime = detectVideoRuntime();
  assert.equal(runtime.available, true, 'FFmpeg & FFprobe must be available for local video verification');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pixelvault-video-'));
  try {
    const sampleIn = path.join(tmpDir, 'muse_720p.mp4');
    const sampleOut = path.join(tmpDir, 'muse_1080p.mp4');
    execFileSync(runtime.ffmpeg, [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=0x0e0e0e:s=1280x720:d=0.5:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=55:duration=0.5:sample_rate=48000',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      sampleIn
    ], { stdio: 'ignore' });

    const res = await upscaleVideoFile(sampleIn, sampleOut, {
      preset: 'muse-abyss-1080p',
      threads: 2,
      extractFoley: true
    });
    assert.equal(res.ok, true);
    assert.equal(res.sourceResolution, '1280x720');
    assert.equal(res.outputResolution, '1920x1080');
    assert.ok(res.foleyWav, 'Must export 48kHz foley WAV sidecar');
    console.log('PASS Pixelvault video upscaler:', JSON.stringify(res));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
