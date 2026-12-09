const CACHE_NAME = 'deskflow-pwa-v1';
const ASSETS = ['/', '/index.html', '/mobile.css', '/mobile.js', '/crypto.js', '/manifest.json'];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (ev) => {
  if (ev.request.method !== 'GET') return;
  const url = new URL(ev.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return;
  ev.respondWith(
    fetch(ev.request).catch(() => caches.match(ev.request))
  );
});
