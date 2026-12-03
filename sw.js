// Binaa Manhaji — offline support. App files: network first, the saved copy when offline. Files, images and
// transcripts: saved the first time they are opened, then served from the device. Never cached: /api/, /login,
// /cal/, the login page itself, partial (range) responses and anything over 40 MB.
const APP = 'binaa-app-v10';
const FILES = 'binaa-files-v1';
const SHELL = ['./', 'index.html', 'lms.js', 'lms.css', 'curriculum.js', 'enrichment.js', 'guide.js', 'quizzes.js', 'hifz.js', 'audiobooks.js', 'icon.svg', 'icon-192.png', 'logo.png', 'about.js', 'qr.js', 'manifest.webmanifest', 'fonts/AmiriQuran.ttf', 'fonts/fonts.css'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then((c) => Promise.all(SHELL.map((u) => fetch(u, { credentials: 'same-origin' }).then((r) => (good(r) ? c.put(u, r) : null)).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== APP && k !== FILES).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const good = (r) => r && r.ok && r.status === 200 && r.type === 'basic' && !r.headers.get('x-binaa-login')
  && Number(r.headers.get('content-length') || 0) < 40 * 1024 * 1024;
const isApp = (p) => p === '/' || /\.(html|js|css|webmanifest)$/.test(p) || /\/$/.test(p);
const isFile = (p) => /^\/(transcripts|files|photos|images|fonts|media\/enrich|media\/books\/[^/]+\/pages|css|js)\//.test(p) && !/\.(mp3|m4a|mp4|mov|webm|ogg|wav|aac)$/i.test(p);

self.addEventListener('fetch', (e) => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || req.headers.get('range')) return;
  const p = url.pathname;
  if (/^\/(api|login|cal|review)\b/.test(p) || p === '/sw.js') return;
  if (req.mode === 'navigate' || isApp(p)) {
    e.respondWith(fetch(req).then((r) => {
      if (good(r)) { const c = r.clone(); caches.open(APP).then((k) => k.put(req.mode === 'navigate' ? 'index.html' : req, c)); }
      return r;
    }).catch(() => caches.match(req.mode === 'navigate' ? 'index.html' : req, { ignoreSearch: true, cacheName: APP }).then((r) => r || caches.match(req, { ignoreSearch: true }))));
    return;
  }
  if (isFile(p)) {
    e.respondWith(caches.match(req, { cacheName: FILES }).then((hit) => hit || fetch(req).then((r) => {
      if (good(r)) { const c = r.clone(); caches.open(FILES).then((k) => k.put(req, c)); }
      return r;
    })));
  }
});

// «احفظ تفريغات المحاضرات»: save a list of files for offline reading, reporting progress to the page
self.addEventListener('message', (e) => {
  const m = e.data || {}; if (m.type !== 'precache' || !Array.isArray(m.urls)) return;
  const urls = m.urls.filter((u) => typeof u === 'string' && /^transcripts\/[\w-]{6,20}\.json$/.test(u)).slice(0, 2000);
  const src = e.source;
  e.waitUntil((async () => {
    const c = await caches.open(FILES); let done = 0, ok = 0;
    for (const u of urls) {
      try { if (await c.match(u)) ok++; else { const r = await fetch(u, { credentials: 'same-origin' }); if (good(r)) { await c.put(u, r); ok++; } } } catch {}
      done++; if (done % 10 === 0 || done === urls.length) src && src.postMessage({ type: 'precache', done, ok, total: urls.length });
    }
  })());
});

// daily reminder (server.js pushTick / webPush): show it; a tap opens or focuses the site at that page
self.addEventListener('push', (e) => {
  let m = {}; try { m = e.data ? e.data.json() : {}; } catch { m = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(m.title || 'البناء المنهجي', {
    body: m.body || '', tag: m.tag || 'binaa', renotify: false, dir: 'rtl', lang: 'ar',
    icon: 'icon-192.png', badge: 'badge.png', data: { url: m.url || '#/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(self.registration.scope + (e.notification.data && e.notification.data.url || '#/').replace(/^\/+/, '')).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
    const w = ws.find((c) => c.url.startsWith(self.registration.scope));
    if (w) return w.focus().then(() => w.navigate ? w.navigate(url) : null).catch(() => self.clients.openWindow(url));
    return self.clients.openWindow(url);
  }));
});
