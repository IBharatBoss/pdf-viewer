/* Folio PDF — 100% Offline Service Worker + Web Share Target Handler */

const SHELL_CACHE = 'folio-shell-v1';
const CDN_CACHE = 'folio-cdn-v1';
const SHARE_CACHE = 'folio-shared-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './pwa-storage.js',
  './manifest.json',
  './icon.svg'
];

/* Optional modules (Phase 2 & 3) + External Libraries locked offline */
const OPTIONAL_ASSETS = [
  './pdf-engine.js',
  './ink-engine.js'
];

const CDN_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll(CORE_ASSETS);

    /* Safely cache Phase 2/3 files if they already exist */
    await Promise.allSettled(
      OPTIONAL_ASSETS.map(async (url) => {
        const res = await fetch(url);
        if (res.ok) await shell.put(url, res);
      })
    );

    /* Lock PDF.js & pdf-lib into local cache for 100% offline usage */
    const cdn = await caches.open(CDN_CACHE);
    await Promise.allSettled(
      CDN_ASSETS.map(async (url) => {
        const res = await fetch(url, { mode: 'cors' });
        if (res.ok) await cdn.put(url, res);
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const valid = new Set([SHELL_CACHE, CDN_CACHE, SHARE_CACHE]);
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => (!valid.has(k) ? caches.delete(k) : null)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  /* 1. Intercept OS Share Target POST (WhatsApp / Files / Telegram) */
  if (request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(handleShareTarget(request));
    return;
  }

  /* Only handle GET requests for caching */
  if (request.method !== 'GET') return;

  /* 2. External CDN Libraries: Cache-First (immutable) */
  if (url.origin !== self.location.origin) {
    if (
      url.hostname.includes('cdnjs.cloudflare.com') ||
      url.hostname.includes('unpkg.com')
    ) {
      event.respondWith(cacheFirst(request, CDN_CACHE));
    }
    return;
  }

  /* 3. Navigation requests: Network with instant Offline fallback */
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  /* 4. Local App Shell: Stale-While-Revalidate */
  event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    let file = formData.get('pdf_file');

    if (!(file instanceof File)) {
      for (const [, value] of formData.entries()) {
        if (value instanceof File) {
          file = value;
          break;
        }
      }
    }

    if (file instanceof File && file.size > 0) {
      const cache = await caches.open(SHARE_CACHE);
      const buffer = await file.arrayBuffer();
      const headers = new Headers({
        'Content-Type': file.type || 'application/pdf',
        'X-Shared-Filename': encodeURIComponent(file.name || 'Shared Document.pdf'),
        'X-Shared-Timestamp': String(Date.now())
      });
      await cache.put('./__shared_pdf__', new Response(buffer, { headers }));
    }
  } catch (err) {
    console.error('[Folio SW] Share Target error:', err);
  }

  return Response.redirect('./index.html?source=share_target', 303);
}

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, fresh.clone());
    }
    return fresh;
  } catch {
    return new Response('', { status: 503, statusText: 'Offline' });
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((res) => {
      if (res && res.ok) cache.put(request, res.clone());
      return res;
    })
    .catch(() => null);

  return cached || (await networkPromise) || new Response('Offline', { status: 503 });
}