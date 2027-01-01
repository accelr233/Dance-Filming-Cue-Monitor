const CACHE_VERSION = 'cue-monitor-v40';
const API_CACHE = 'cue-monitor-api-v2';

const APP_SHELL = [
  '/',
  '/index.html',
  '/monitor.html',
  '/maker.html',
  '/library.html',
  '/manifest.json',
  '/icons/avatar.jpg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/socket.io/socket.io.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) =>
      Promise.all(
        APP_SHELL.map((url) =>
          fetch(url, { cache: 'reload' })
            .then((res) => (res && res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_VERSION && k !== API_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

// Fetch with timeout so underground weak signal falls back to cache quickly
function fetchWithTimeout(request, ms = 2500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(request).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept Socket.IO transport, keep-alive ping, live lyrics, video APIs, booking, or dynamic portfolio data
  if (url.pathname === '/ping') return;
  if (
    url.pathname.startsWith('/api/lyrics') ||
    url.pathname.startsWith('/api/video') ||
    url.pathname.startsWith('/api/works') ||
    url.pathname.startsWith('/api/profile') ||
    url.pathname.startsWith('/api/booking') ||
    url.pathname.startsWith('/api/calendar') ||
    url.pathname.startsWith('/api/bts') ||
    url.pathname.startsWith('/api/ai-keys') ||
    url.pathname.startsWith('/api/admin')
  ) return;
  if (url.pathname.startsWith('/socket.io/') && url.pathname !== '/socket.io/socket.io.js') {
    return;
  }

  // Google Fonts: cache-first, fail silently when offline
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetchWithTimeout(req, 3000)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_VERSION).then((c) => c.put(req, copy));
            }
            return res;
          })
          .catch(() => new Response('', { status: 504 }));
      })
    );
    return;
  }

  // Song Library API (GET /api/songs): network-first, fallback to cached JSON for underground offline use
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/songs')) {
    event.respondWith(
      fetchWithTimeout(req, 3000)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(API_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.open(API_CACHE).then((c) => c.match(req)).then((cached) => {
            if (cached) return cached;
            return new Response(JSON.stringify({ error: '当前处于离线状态，且暂无本地缓存数据' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json; charset=utf-8' }
            });
          })
        )
    );
    return;
  }

  // Same-origin App Shell & static assets: network-first (2s timeout) -> cache fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetchWithTimeout(req, 2000)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.open(CACHE_VERSION).then((cache) =>
            cache.match(req, { ignoreSearch: req.mode === 'navigate' }).then((cached) => {
              if (cached) return cached;
              if (req.mode === 'navigate') return cache.match('/index.html');
              return new Response('', { status: 504 });
            })
          )
        )
    );
  }
});
