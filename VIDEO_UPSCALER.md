# Pixelvault Video Batch Upscaler (Muse AI 720p → 1080p / 4K)

Modul lokal temporal-stabil berbasis FFmpeg (nol dependency npm tambahan, aman untuk build Vercel `vite build`) untuk meng-upscale klip video `720p / 24fps` (khususnya **Meta Muse Video**) ke `1080p` atau `4K` tanpa *inter-frame flicker* dan tanpa *banding* di adegan gelap (*Matte Carbon / Abyss*).

## Pipeline 4-Tahap Temporal
1. `hqdn3d` — *temporal spatial/chroma denoise* (menghilangkan blok kompresi 720p tanpa kedip antar frame).
2. `scale=...:flags=lanczos+accurate_rnd+full_chroma_int` — penskalaan presisi tinggi (`1920×1080` atau `3840×2160`).
3. `unsharp=5:5:0.55:3:3:0.0` — penajaman hanya pada kanal luminans `Y` (nol halo warna).
4. `gradfun` + LUT opsional `archival-carbon` + *grain* 2% — mencegah *banding* di area gelap & menyatukan klip AI dengan arsip NOAA/MBARI.

## Penggunaan CLI
```bash
# Batch 1 folder klip Muse 720p -> 4K + ekstrak foley WAV 48kHz
npm run upscale:video -- --in ./02_muse_raw_720p --out ./05_upscaled_4k --preset muse-abyss-4k --extract-foley

# Mode cepat harian untuk CPU Intel (720p -> 1080p, 2 threads)
npm run upscale:video -- --in ./02_muse_raw_720p --out ./05_upscaled_1080p --preset muse-abyss-1080p --threads 2

# Verifikasi otomatis engine video
npm run test:video
```
