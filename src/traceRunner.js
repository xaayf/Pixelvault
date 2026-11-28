// Pembantu Auto-Trace yang dipakai mode batch: muat gambar, rasterisasi ke sisi kerja, jalankan analisis/trace di Web Worker.
// Logika sama dengan mode satu gambar di VectorTrace.jsx (latar putih di bawah piksel transparan, smoothing kualitas tinggi).

export const loadImage = (url) =>
  new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('Gambar gagal dimuat'));
    i.src = url;
  });

export const saveBlob = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

export function rasterize(img, edge) {
  const k = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k));
  const h = Math.max(1, Math.round(img.naturalHeight * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  return { canvas: c, w, h, buffer: ctx.getImageData(0, 0, w, h).data.buffer };
}

// Satu worker per tugas; workerRef (opsional) dipakai untuk membatalkan dari luar.
export function runWorker(msg, workerRef) {
  return new Promise((res, rej) => {
    const worker = new Worker(new URL('./vectorWorker.js', import.meta.url), { type: 'module' });
    if (workerRef) workerRef.current = worker;
    const done = () => { worker.terminate(); if (workerRef && workerRef.current === worker) workerRef.current = null; };
    worker.onmessage = (ev) => { done(); if (ev.data.ok) res(ev.data); else rej(new Error(ev.data.error)); };
    worker.onerror = (ev) => { done(); rej(new Error(ev.message || 'Worker gagal')); };
    worker.postMessage(msg, [msg.buffer]);
  });
}

export async function analyzeImg(img, limits, workerRef) {
  const r = rasterize(img, 800);
  return runWorker({ id: 0, kind: 'analyze', width: r.w, height: r.h, buffer: r.buffer, opts: { limits, naturalLong: Math.max(img.naturalWidth, img.naturalHeight) } }, workerRef);
}

export async function traceImg(img, settings, workerRef) {
  const r = rasterize(img, settings.edge);
  const { edge, ...opts } = settings;
  const out = await runWorker({ id: 1, width: r.w, height: r.h, buffer: r.buffer, opts }, workerRef);
  return { ...out, w: r.w, h: r.h };
}

// nama aman untuk berkas/folder di dalam ZIP
export const safeName = (s) => (s || 'trace').replace(/\.[^/.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'trace';
