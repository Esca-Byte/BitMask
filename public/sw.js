// BitMask Service Worker
const CACHE_NAME = 'bitmask-v28';
const ASSETS = [
  '/',
  '/index.html',
  '/privacy.html',
  '/terms.html',
  '/css/style.css',
  '/css/legal.css',
  '/assets/plates/limestone-ground-texture.png',
  '/fonts/cairo-latin.woff2',
  '/fonts/cairo-latin-ext.woff2',
  '/fonts/archivo-latin.woff2',
  '/fonts/archivo-latin-ext.woff2',
  '/fonts/inclusive-sans-latin.woff2',
  '/fonts/inclusive-sans-latin-ext.woff2',
  '/fonts/dm-mono-400-latin.woff2',
  '/fonts/dm-mono-500-latin.woff2',
  '/js/crypto.js',
  '/js/identity.js',
  '/js/qrcode.js',
  '/js/notifications.js',
  '/js/config.js',
  '/js/socket.js',
  '/js/webrtc.js',
  '/js/panic.js',
  '/js/theme.js',
  '/js/app.js',
  '/manifest.json',
  '/brand/bitmasklogo.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function isCodeOrDocumentRequest(request) {
  if (request.mode === 'navigate') return true;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  return url.pathname === '/' || /\.(?:html|css|js|json)$/i.test(url.pathname);
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  if (e.request.url.includes('/socket.io/') || e.request.url.includes('/api/')) return;

  if (isCodeOrDocumentRequest(e.request)) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(e.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(e.request).then((cached) => {
          if (cached) return cached;
          if (e.request.mode === 'navigate') return caches.match('/index.html');
          return Response.error();
        }))
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then((res) => res || fetch(e.request)).catch(() => Response.error())
  );
});
