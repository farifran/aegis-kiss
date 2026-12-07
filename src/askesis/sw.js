/**
 * @license
 * SPDX-License-Identifier: MIT
*/

/**
 * @file sw.js
 * @description Service Worker: Proxy de Rede e Gerenciador de Cache (Offline Engine).
 */

// Zero-deps por padrão: OneSignal SW SDK só é carregado quando o SW é registrado com ?push=1.
// Isso garante que o handler de push esteja ativo mesmo com o app fechado, sem depender de mensagens do client.
const _pushEnabled = (self.location && typeof self.location.search === 'string')
    ? self.location.search.includes('push=1')
    : false;

if (_pushEnabled) {
    try {
        importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");
    } catch (e) {
        console.warn('[SW] Failed to load OneSignal SW SDK:', e);
    }
}

try {
    importScripts('./workbox-sw.js');
} catch (e) {
    console.warn('[SW] Workbox runtime unavailable, using fallback cache:', e);
}

const HTML_FALLBACK = '/index.html';
const NETWORK_TIMEOUT_MS = 3000;

const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('Network Timeout')), ms));

if (self.workbox) {
    self.workbox.core.setCacheNameDetails({ prefix: 'askesis' });
    self.workbox.core.skipWaiting();
    self.workbox.core.clientsClaim();

    if (self.workbox.navigationPreload) {
        self.workbox.navigationPreload.enable();
    }

    self.workbox.precaching.precacheAndRoute(self.__WB_MANIFEST || [], {
        ignoreURLParametersMatching: [/.*/]
    });

    self.workbox.routing.registerRoute(
        ({ url }) => url.pathname.startsWith('/api/'),
        new self.workbox.strategies.NetworkOnly()
    );

    // CONTENT HASHING: CacheFirst para bundles com hash imutável (bundle-[hash].js / bundle-[hash].css).
    // Estes arquivos são imutáveis por definição — qualquer mudança de código gera um hash novo e uma URL nova.
    // Podem ser cacheados para sempre: o SW nunca servirá código desatualizado para assets hasheados.
    // IMPORTANTE: deve ser registrado ANTES do StaleWhileRevalidate genérico para ter precedência.
    self.workbox.routing.registerRoute(
        ({ url }) => /^\/bundle-[A-Za-z0-9]+\.(js|css)$/.test(url.pathname),
        new self.workbox.strategies.CacheFirst({
            cacheName: 'askesis-hashed-bundles',
        })
    );

    self.workbox.routing.registerRoute(
        ({ request }) => request.mode === 'navigate',
        new self.workbox.strategies.NetworkFirst({
            cacheName: 'pages',
            networkTimeoutSeconds: NETWORK_TIMEOUT_MS / 1000
        })
    );

    self.workbox.routing.registerRoute(
        ({ request }) => ['style', 'script', 'image', 'font'].includes(request.destination),
        new self.workbox.strategies.StaleWhileRevalidate({ cacheName: 'assets' })
    );
} else {
    // --- FALLBACK: Cache manual mínimo (sem Workbox) ---
    const CACHE_FILES = [
        '/',
        '/index.html',
        '/bundle.js',
        '/bundle.css',
        '/manifest.json',
        '/locales/pt.json',
        '/locales/en.json',
        '/locales/es.json',
        '/icons/icon-192.svg',
        '/icons/icon-512.svg',
        '/icons/icon-maskable-512.svg',
        '/icons/badge.svg'
    ];

    const BUNDLE_ENTRIES = CACHE_FILES.filter(u => /^\/bundle(?:-[A-Za-z0-9]+)?\.(?:js|css)$/.test(u));
    const BUNDLE_SIGNATURE = BUNDLE_ENTRIES.map(u => u.slice(1)).join('_') || 'v1';
    const CACHE_NAME = `askesis-fallback-${BUNDLE_SIGNATURE}`;

    const RELOAD_OPTS = { cache: 'reload' };
    const MATCH_OPTS = { ignoreSearch: true };

    const matchesActiveBundles = (html) => BUNDLE_ENTRIES.every((entry) => html.includes(entry.slice(1)));

    const getContentType = (res) => (res && res.headers && typeof res.headers.get === 'function'
        ? (res.headers.get('content-type') || '').toLowerCase()
        : '');

    const isHtmlContentType = (ct) => ct.includes('text/html') || ct.includes('application/xhtml+xml');

    const isCacheableAssetResponse = (req, url, res) => {
        if (!res || res.status !== 200 || res.type !== 'basic') return false;
        const ct = getContentType(res);
        if (!ct || isHtmlContentType(ct)) return false;
        const pathname = url.pathname.toLowerCase();
        const dest = req && typeof req.destination === 'string' ? req.destination : '';
        if (pathname.endsWith('.css') || dest === 'style') return ct.includes('text/css');
        if (pathname.endsWith('.js') || pathname.endsWith('.mjs') || dest === 'script') return ct.includes('javascript');
        if (pathname.endsWith('.json')) return ct.includes('json');
        if (pathname.endsWith('.svg')) return ct.includes('svg');
        return true;
    };

    const matchActiveCache = (reqOrUrl) => caches.open(CACHE_NAME)
        .then(cache => cache.match(reqOrUrl, MATCH_OPTS))
        .catch((e) => {
            console.warn('[SW] Active cache lookup failed:', e);
            return undefined;
        });

    const updateShellCache = (res) => {
        if (res && res.ok) {
            const copy = res.clone();
            res.clone().text().then((html) => {
                if (!matchesActiveBundles(html)) return;
                return caches.open(CACHE_NAME).then(c => c.put(HTML_FALLBACK, copy));
            }).catch((e) => {
                console.warn('[SW] Failed to update shell cache:', e);
            });
        }
        return res;
    };

    self.addEventListener('install', (event) => {
        self.skipWaiting();
        event.waitUntil(
            caches.open(CACHE_NAME).then(cache => {
                return Promise.all(CACHE_FILES.map(url => 
                    fetch(url, RELOAD_OPTS).then(res => {
                        if (!res.ok) throw new Error(`[SW] Failed to cache: ${url}`);
                        const isHtmlEntry = url === '/' || url === '/index.html';
                        if (!isHtmlEntry && isHtmlContentType(getContentType(res))) {
                            throw new Error(`[SW] Unexpected HTML response for asset: ${url}`);
                        }
                        return cache.put(url, res);
                    })
                ));
            })
        );
    });

    self.addEventListener('activate', (event) => {
        event.waitUntil(
            Promise.all([
                self.clients.claim(),
                self.registration.navigationPreload ? self.registration.navigationPreload.enable() : Promise.resolve(),
                caches.keys().then(keys => Promise.all(
                    keys.map(k => k !== CACHE_NAME ? caches.delete(k) : Promise.resolve())
                ))
            ])
        );
    });

    self.addEventListener('fetch', (event) => {
        const req = event.request;
        const url = new URL(req.url); 

        if (url.pathname.startsWith('/api/')) return;

        if (req.mode === 'navigate') {
            event.respondWith(
                (async () => {
                    try {
                        const preloadResp = await event.preloadResponse;
                        if (preloadResp && preloadResp.ok) return updateShellCache(preloadResp);
                        const networkResp = await Promise.race([fetch(req), timeout(NETWORK_TIMEOUT_MS)]);
                        if (networkResp && networkResp.ok) return updateShellCache(networkResp);
                    } catch (error) {
                        console.warn('[SW] Navigation network fallback:', error);
                    }
                    const cachedShell = await matchActiveCache(HTML_FALLBACK);
                    return cachedShell || new Response(null, { status: 503 });
                })()
            );
            return;
        }

        event.respondWith(
            matchActiveCache(req).then(cached => {
                if (cached) return cached;
                return fetch(req).then(networkResponse => {
                    if (!isCacheableAssetResponse(req, url, networkResponse)) return networkResponse;
                    const responseToCache = networkResponse.clone();
                    caches.open(CACHE_NAME)
                        .then(cache => cache.put(req, responseToCache))
                        .catch((e) => {
                            console.warn('[SW] Failed to cache runtime asset:', e);
                        });
                    return networkResponse;
                }).catch(() => new Response(null, { status: 408 }));
            })
        );
    });
}

// --- BACKGROUND SYNC ---

/**
 * BACKGROUND SYNC EVENT:
 * Disparado pelo navegador quando a conectividade é restabelecida para tags registradas.
 */
self.addEventListener('sync', (event) => {
    if (event.tag === 'sync-cloud-pending') {
        console.log('[SW] Conectividade recuperada. Solicitando sincronização às abas ativas...');
        event.waitUntil(
            self.clients.matchAll({ type: 'window' }).then(clients => {
                // Notifica todas as abas abertas para que tentem sincronizar agora
                clients.forEach(client => {
                    client.postMessage({ type: 'REQUEST_SYNC' });
                });
            })
        );
    }
});
