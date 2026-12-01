// Service worker de PDF2MD Ultra v1: precarga total y versionada.
// Sin precarga no hay offline: todo lo que la app necesita para
// convertir (motores e idiomas incluidos) entra en la instalación.
const VERSION = 'pdf2md-v1.0.0';
const ASSETS = [
  './', './index.html', './app.js', './core.mjs', './manifest.json',
  './icon.svg', './apple-touch-icon.png', './icon-192.png', './icon-512.png',
  './vendor/pdfjs/pdf.mjs', './vendor/pdfjs/pdf.worker.mjs',
  './vendor/tesseract/tesseract.min.js', './vendor/tesseract/worker.min.js',
  './vendor/tesseract/core-simd-lstm.wasm.js',
  './vendor/tesseract/core-simd.wasm.js',
  './vendor/tesseract/core.wasm.js',
  './vendor/data/spa.traineddata.gz', './vendor/data/eng.traineddata.gz',
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // nada externo: ni caché ni red por aquí
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request))
  );
});
