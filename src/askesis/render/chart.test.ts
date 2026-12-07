import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const indexHtmlRaw = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
const indexTsxRaw = fs.readFileSync(path.resolve(process.cwd(), 'index.tsx'), 'utf8');
const swJsRaw = fs.readFileSync(path.resolve(process.cwd(), 'sw.js'), 'utf8');

function mountAppShellFromIndexHtml() {
    const parser = new DOMParser();
    const sanitizedShell = indexHtmlRaw
        .replace(/<script\b[\s\S]*?<\/script>/gi, '')
        .replace(/<link\b[^>]*>/gi, '');
    const parsed = parser.parseFromString(sanitizedShell, 'text/html');
    const bodyNodes = Array.from(parsed.body.childNodes).map((node) => document.importNode(node, true));
    document.body.replaceChildren(...bodyNodes);
}

function clearChartTitleForFalsifiability(): HTMLElement {
    const titleEl = document.querySelector<HTMLElement>('#chart-container .chart-title');
    if (!titleEl) throw new Error('Expected #chart-container .chart-title in App Shell');
    titleEl.replaceChildren(document.createTextNode('corrupted'));
    titleEl.removeAttribute('data-rendered-html');
    return titleEl;
}

describe('Askesis offline brand title resilience (post-audit)', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        vi.resetModules();
        mountAppShellFromIndexHtml();

        if (typeof globalThis.IntersectionObserver === 'undefined') {
            vi.stubGlobal('IntersectionObserver', class {
                observe() { /* noop */ }
                disconnect() { /* noop */ }
            });
        }
        if (typeof globalThis.ResizeObserver === 'undefined') {
            vi.stubGlobal('ResizeObserver', class {
                observe() { /* noop */ }
                disconnect() { /* noop */ }
            });
        }
    });

    afterEach(() => {
        vi.doUnmock('../i18n');
        vi.stubGlobal('fetch', originalFetch);
        vi.restoreAllMocks();
    });

    it('AC-1: Fluxo real offline (initI18n + fetch falhando) reconstrói <strong>A</strong>skes<strong>I</strong>s em titleEl limpo', async () => {
        const titleEl = clearChartTitleForFalsifiability();
        expect(titleEl.textContent).toBe('corrupted');

        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch (offline)')));

        const { initI18n, updateUIText } = await import('../render');
        const { renderChart } = await import('./chart');
        const { t } = await import('../i18n');

        await initI18n();
        expect(t('appName')).toBe('appName');

        document.title = 'placeholder';
        updateUIText();
        renderChart();

        expect(document.title).toBe('AskesIs');
        expect(titleEl.textContent).toBe('AskesIs');
        const strongTexts = Array.from(titleEl.querySelectorAll('strong')).map((el) => el.textContent);
        expect(strongTexts).toEqual(['A', 'I']);
    });

    it('AC-2: resolveAppNameHtml e updateUIText bloqueiam entradas inválidas, sem <strong> e payloads sanitizados para vazio', async () => {
        let mockedAppName: unknown = '<strong>A</strong>skes<strong>I</strong>s';
        vi.doMock('../i18n', async () => {
            const actual = await vi.importActual<typeof import('../i18n')>('../i18n');
            return {
                ...actual,
                t: (key: string, options?: Record<string, string | number | undefined>) => {
                    if (key === 'appName') return mockedAppName as string;
                    return actual.t(key, options);
                },
            };
        });

        const { DEFAULT_APP_NAME_HTML, resolveAppNameHtml, renderChart } = await import('./chart');
        const { updateUIText } = await import('../render');

        const invalidInputs: unknown[] = [
            null,
            undefined,
            '',
            '   ',
            'appName',
            'Askesis',
            '<script>alert(1)</script>',
        ];

        for (const badInput of invalidInputs) {
            expect(resolveAppNameHtml(badInput)).toBe(DEFAULT_APP_NAME_HTML);

            const titleEl = clearChartTitleForFalsifiability();
            mockedAppName = badInput;
            document.title = 'placeholder';

            updateUIText();
            renderChart();

            expect(document.title).toBe('AskesIs');
            expect(titleEl.textContent).toBe('AskesIs');
            const strongTexts = Array.from(titleEl.querySelectorAll('strong')).map((el) => el.textContent);
            expect(strongTexts).toEqual(['A', 'I']);
        }
    });

    it('AC-3: App Shell index.html garante Critical CSS (fonte e cor verde) e data-rendered-html sem recriação redundante', async () => {
        const styleMatch = indexHtmlRaw.match(/<style>([\s\S]*?)<\/style>/i);
        expect(styleMatch).not.toBeNull();
        const criticalCss = styleMatch?.[1] ?? '';

        expect(criticalCss).toContain("font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;");
        expect(criticalCss).toMatch(/\.chart-title\s*\{[^}]*font-size:\s*18px;[^}]*font-weight:\s*700;/s);
        expect(criticalCss).toMatch(/\.chart-title\s+strong\s*\{[^}]*color:\s*#27ae60;/s);
        expect(indexHtmlRaw).toContain(
            '<h3 class="chart-title" data-rendered-html="<strong>A</strong>skes<strong>I</strong>s"><strong>A</strong>skes<strong>I</strong>s</h3>',
        );

        // Prova que renderChart() não recria nós DOM já hidratados quando data-rendered-html coincide
        const titleEl = document.querySelector<HTMLElement>('#chart-container .chart-title');
        const firstStrongBefore = titleEl?.querySelector('strong');
        expect(firstStrongBefore).not.toBeNull();

        const { renderChart } = await import('./chart');
        renderChart();

        expect(titleEl?.querySelector('strong')).toBe(firstStrongBefore);
    });

    it('AC-4: Fallback manual real de sw.js (workbox: undefined) versiona cache por bundle, serve assets offline e bloqueia envenenamento de shell', async () => {
        expect(swJsRaw).toContain('__WB_MANIFEST');
        expect(swJsRaw).toContain('precacheAndRoute');

        // Simula o sw.js produzido pelo build.js em produção (com hashes nos bundles)
        const prodSwCode = swJsRaw
            .replace("'/bundle.js'", "'/bundle-v2.js'")
            .replace("'/bundle.css'", "'/bundle-v2.css'");

        const cacheStore = new Map<string, Map<string, Response>>();
        cacheStore.set('askesis-fallback-v1', new Map([['/index.html', new Response('stale-v1', { status: 200 })]]));

        const normalizeKey = (reqOrUrl: string | Request, opts?: { ignoreSearch?: boolean }): string => {
            const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
            const parsed = new URL(raw, 'https://askesis.app');
            return opts?.ignoreSearch ? parsed.pathname : `${parsed.pathname}${parsed.search}`;
        };

        const makeCache = (name: string) => {
            if (!cacheStore.has(name)) cacheStore.set(name, new Map());
            const map = cacheStore.get(name)!;
            return {
                put: async (reqOrUrl: string | Request, response: Response) => {
                    map.set(normalizeKey(reqOrUrl), response);
                },
                match: async (reqOrUrl: string | Request, opts?: { ignoreSearch?: boolean }) => {
                    const key = normalizeKey(reqOrUrl, opts);
                    return map.get(key);
                },
            };
        };

        const mockCaches = {
            open: async (name: string) => makeCache(name),
            keys: async () => Array.from(cacheStore.keys()),
            delete: async (name: string) => cacheStore.delete(name),
            match: async (reqOrUrl: string | Request, opts?: { ignoreSearch?: boolean }) => {
                const key = normalizeKey(reqOrUrl, opts);
                for (const map of cacheStore.values()) {
                    const hit = map.get(key);
                    if (hit) return hit;
                }
                return undefined;
            },
        };

        const validV2Html = '<!doctype html><html><link rel="stylesheet" href="bundle-v2.css"><script src="bundle-v2.js"></script></html>';
        let fetchMode: 'install' | 'future-deploy' | 'http-500' | 'offline' = 'install';

        const mockFetch = async (input: string | Request): Promise<Response> => {
            if (fetchMode === 'offline') {
                throw new TypeError('NetworkError: offline');
            }
            if (fetchMode === 'future-deploy') {
                return new Response(
                    '<!doctype html><html><link rel="stylesheet" href="bundle-v3.css"><script src="bundle-v3.js"></script></html>',
                    { status: 200, headers: { 'Content-Type': 'text/html' } },
                );
            }
            if (fetchMode === 'http-500') {
                return new Response('Internal Server Error', { status: 500 });
            }
            const key = normalizeKey(input);
            if (key === '/' || key === '/index.html') {
                return new Response(validV2Html, { status: 200, headers: { 'Content-Type': 'text/html' } });
            }
            if (key === '/bundle-v2.css') {
                return new Response('.chart-title strong{color:#27ae60}', { status: 200, headers: { 'Content-Type': 'text/css' } });
            }
            if (key === '/locales/pt.json') {
                return new Response(JSON.stringify({ appName: '<strong>A</strong>skes<strong>I</strong>s' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response('ok', { status: 200 });
        };

        const listeners = new Map<string, (ev: Record<string, unknown>) => void>();
        const swGlobal: Record<string, unknown> = {
            location: { search: '', origin: 'https://askesis.app' },
            importScripts: () => { throw new Error('workbox-sw.js unavailable in production'); },
            addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => { listeners.set(type, fn); },
            skipWaiting: () => { /* noop */ },
            clients: { claim: async () => { /* noop */ }, matchAll: async () => [] },
            registration: { navigationPreload: { enable: async () => { /* noop */ } } },
            caches: mockCaches,
            fetch: mockFetch,
            URL,
            Response,
            Promise,
            setTimeout,
            console: { warn: () => { /* noop */ }, log: () => { /* noop */ } },
        };
        swGlobal.self = swGlobal;

        vm.runInNewContext(prodSwCode, swGlobal);

        // 1. install pré-cacheia shell + bundles hasheados + locales
        let installPromise: Promise<unknown> = Promise.resolve();
        listeners.get('install')?.({ waitUntil: (p: Promise<unknown>) => { installPromise = p; } });
        await installPromise;

        // 2. activate purga cache legado 'askesis-fallback-v1' e preserva novo cache versionado
        let activatePromise: Promise<unknown> = Promise.resolve();
        listeners.get('activate')?.({ waitUntil: (p: Promise<unknown>) => { activatePromise = p; } });
        await activatePromise;

        expect(cacheStore.has('askesis-fallback-v1')).toBe(false);
        const activeCacheNames = Array.from(cacheStore.keys());
        expect(activeCacheNames).toEqual(['askesis-fallback-bundle-v2.js_bundle-v2.css']);

        const dispatchFetch = async (request: { url: string; mode?: string }): Promise<Response> => {
            let responsePromise: Promise<Response> | null = null;
            listeners.get('fetch')?.({
                request,
                preloadResponse: Promise.resolve(undefined),
                respondWith: (p: Promise<Response>) => { responsePromise = p; },
            });
            expect(responsePromise).not.toBeNull();
            return await responsePromise!;
        };

        // 3. Navegação recebendo HTML de deploy futuro (bundle-v3) NÃO envenena /index.html em cache
        fetchMode = 'future-deploy';
        await dispatchFetch({ url: 'https://askesis.app/', mode: 'navigate' });
        await new Promise((r) => setTimeout(r, 10));

        // 4. Navegação recebendo HTTP 500 cai no /index.html cacheado (200) com bundle-v2
        fetchMode = 'http-500';
        const respOn500 = await dispatchFetch({ url: 'https://askesis.app/', mode: 'navigate' });
        expect(respOn500.status).toBe(200);
        expect(await respOn500.clone().text()).toContain('bundle-v2.css');

        // 5. Modo totalmente offline: shell, bundle-v2.css (mesmo com query ?v=1) e locales/pt.json retornam 200 do cache
        fetchMode = 'offline';
        const offlineShell = await dispatchFetch({ url: 'https://askesis.app/', mode: 'navigate' });
        expect(offlineShell.status).toBe(200);
        expect(await offlineShell.clone().text()).toContain('bundle-v2.css');

        const offlineCss = await dispatchFetch({ url: 'https://askesis.app/bundle-v2.css?v=1' });
        expect(offlineCss.status).toBe(200);
        expect(await offlineCss.clone().text()).toContain('#27ae60');

        const offlineLocale = await dispatchFetch({ url: 'https://askesis.app/locales/pt.json' });
        expect(offlineLocale.status).toBe(200);
        expect(await offlineLocale.clone().text()).toContain('<strong>A</strong>skes<strong>I</strong>s');
    });

    it('AC-5: Boot em index.tsx aguarda initI18n() antes de chamar updateUIText()', () => {
        expect(indexTsxRaw).not.toMatch(/Promise\.all\(\s*\[\s*initI18n\(\)\s*,\s*updateUIText\(\)\s*\]\s*\)/);
        expect(indexTsxRaw).toMatch(/await\s+initI18n\(\)\s*;\s*\r?\n\s*updateUIText\(\)\s*;/);
    });

    interface MockBasicResponse {
        status: number;
        ok: boolean;
        type: string;
        headers: Headers;
        text: () => Promise<string>;
        clone: () => MockBasicResponse;
    }

    const makeBasicResponse = (body: string, contentType: string, status = 200): MockBasicResponse => ({
        status,
        ok: status >= 200 && status < 300,
        type: 'basic',
        headers: new Headers(contentType ? { 'Content-Type': contentType } : {}),
        text: async () => body,
        clone: () => makeBasicResponse(body, contentType, status),
    });

    const createFallbackSwEnv = (
        fetchImpl: (input: string | { url: string }) => Promise<MockBasicResponse>,
        options: { legacyEntries?: Map<string, MockBasicResponse>; failCacheOpen?: () => boolean } = {},
    ) => {
        const prodSwCode = swJsRaw
            .replace("'/bundle.js'", "'/bundle-v2.js'")
            .replace("'/bundle.css'", "'/bundle-v2.css'");

        const cacheStore = new Map<string, Map<string, MockBasicResponse>>();
        if (options.legacyEntries) {
            cacheStore.set('askesis-fallback-v1', options.legacyEntries);
        }

        const normalizeKey = (reqOrUrl: string | { url: string }, opts?: { ignoreSearch?: boolean }): string => {
            const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
            const parsed = new URL(raw, 'https://askesis.app');
            return opts?.ignoreSearch ? parsed.pathname : `${parsed.pathname}${parsed.search}`;
        };

        const mockCaches = {
            open: async (name: string) => {
                if (options.failCacheOpen?.()) throw new Error('CacheStorage unavailable');
                if (!cacheStore.has(name)) cacheStore.set(name, new Map());
                const map = cacheStore.get(name)!;
                return {
                    put: async (reqOrUrl: string | { url: string }, response: MockBasicResponse) => {
                        map.set(normalizeKey(reqOrUrl), response);
                    },
                    match: async (reqOrUrl: string | { url: string }, opts?: { ignoreSearch?: boolean }) => {
                        return map.get(normalizeKey(reqOrUrl, opts));
                    },
                };
            },
            keys: async () => Array.from(cacheStore.keys()),
            delete: async (name: string) => cacheStore.delete(name),
            match: async (reqOrUrl: string | { url: string }, opts?: { ignoreSearch?: boolean }) => {
                const key = normalizeKey(reqOrUrl, opts);
                for (const map of cacheStore.values()) {
                    const hit = map.get(key);
                    if (hit) return hit;
                }
                return undefined;
            },
        };

        const listeners = new Map<string, (ev: Record<string, unknown>) => void>();
        const swGlobal: Record<string, unknown> = {
            location: { search: '', origin: 'https://askesis.app' },
            importScripts: () => { throw new Error('workbox-sw.js unavailable in production'); },
            addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => { listeners.set(type, fn); },
            skipWaiting: () => { /* noop */ },
            clients: { claim: async () => { /* noop */ }, matchAll: async () => [] },
            registration: { navigationPreload: { enable: async () => { /* noop */ } } },
            caches: mockCaches,
            fetch: fetchImpl,
            URL,
            Response,
            Promise,
            setTimeout,
            console: { warn: () => { /* noop */ }, log: () => { /* noop */ } },
        };
        swGlobal.self = swGlobal;

        vm.runInNewContext(prodSwCode, swGlobal);

        const runInstall = async () => {
            let installPromise: Promise<unknown> = Promise.resolve();
            listeners.get('install')?.({ waitUntil: (p: Promise<unknown>) => { installPromise = p; } });
            await installPromise;
        };

        const dispatchFetch = async (request: { url: string; mode?: string; destination?: string }): Promise<MockBasicResponse | Response> => {
            let responsePromise: Promise<MockBasicResponse | Response> | null = null;
            listeners.get('fetch')?.({
                request,
                preloadResponse: Promise.resolve(undefined),
                respondWith: (p: Promise<MockBasicResponse | Response>) => { responsePromise = p; },
            });
            expect(responsePromise).not.toBeNull();
            return await responsePromise!;
        };

        return {
            cacheStore,
            activeCacheName: 'askesis-fallback-bundle-v2.js_bundle-v2.css',
            runInstall,
            dispatchFetch,
        };
    };

    it('AC-6: Bloqueio de envenenamento por SPA fallback (200 text/html) no cache runtime e no install', async () => {
        let offline = false;
        const env = createFallbackSwEnv(async (input) => {
            if (offline) throw new TypeError('NetworkError: offline');
            const pathname = new URL(typeof input === 'string' ? input : input.url, 'https://askesis.app').pathname;
            if (pathname === '/' || pathname === '/index.html') {
                return makeBasicResponse('<html>bundle-v2.js bundle-v2.css</html>', 'text/html; charset=utf-8');
            }
            if (pathname === '/bundle-extra.css' || pathname === '/locales/fr.json') {
                return makeBasicResponse('<!doctype html><html>SPA fallback</html>', 'text/html; charset=utf-8');
            }
            if (pathname === '/wrong-mime.css') {
                return makeBasicResponse('not css', 'text/plain');
            }
            if (pathname === '/missing-ct.js') {
                return makeBasicResponse('console.log(1)', '');
            }
            if (pathname.endsWith('.css')) return makeBasicResponse('.ok{}', 'text/css');
            if (pathname.endsWith('.js')) return makeBasicResponse('void 0;', 'application/javascript');
            if (pathname.endsWith('.json')) return makeBasicResponse('{}', 'application/json');
            if (pathname.endsWith('.svg')) return makeBasicResponse('<svg/>', 'image/svg+xml');
            return makeBasicResponse('ok', 'application/octet-stream');
        });

        await env.runInstall();

        // Requisições runtime com SPA fallback HTML ou MIME incompatível/ausente não podem ser cacheadas
        await env.dispatchFetch({ url: 'https://askesis.app/bundle-extra.css', destination: 'style' });
        await env.dispatchFetch({ url: 'https://askesis.app/locales/fr.json' });
        await env.dispatchFetch({ url: 'https://askesis.app/wrong-mime.css', destination: 'style' });
        await env.dispatchFetch({ url: 'https://askesis.app/missing-ct.js', destination: 'script' });
        await new Promise((r) => setTimeout(r, 10));

        const activeMap = env.cacheStore.get(env.activeCacheName);
        expect(activeMap?.has('/bundle-extra.css')).toBe(false);
        expect(activeMap?.has('/locales/fr.json')).toBe(false);
        expect(activeMap?.has('/wrong-mime.css')).toBe(false);
        expect(activeMap?.has('/missing-ct.js')).toBe(false);

        offline = true;
        expect((await env.dispatchFetch({ url: 'https://askesis.app/bundle-extra.css', destination: 'style' })).status).toBe(408);
        expect((await env.dispatchFetch({ url: 'https://askesis.app/locales/fr.json' })).status).toBe(408);
        expect((await env.dispatchFetch({ url: 'https://askesis.app/wrong-mime.css', destination: 'style' })).status).toBe(408);
        expect((await env.dispatchFetch({ url: 'https://askesis.app/missing-ct.js', destination: 'script' })).status).toBe(408);

        // No install, receber 200 text/html para /bundle-v2.css deve rejeitar a instalação
        const poisonedInstallEnv = createFallbackSwEnv(async (input) => {
            const pathname = new URL(typeof input === 'string' ? input : input.url, 'https://askesis.app').pathname;
            if (pathname === '/bundle-v2.css') {
                return makeBasicResponse('<!doctype html><html>SPA fallback</html>', 'text/html; charset=utf-8');
            }
            return makeBasicResponse('ok', pathname === '/' || pathname === '/index.html' ? 'text/html' : 'application/octet-stream');
        });
        await expect(poisonedInstallEnv.runInstall()).rejects.toThrow(/Unexpected HTML response/i);
    });

    it('AC-7: Cache runtime preserva e serve offline assets válidos com Content-Type compatível', async () => {
        let offline = false;
        const env = createFallbackSwEnv(async (input) => {
            if (offline) throw new TypeError('NetworkError: offline');
            const pathname = new URL(typeof input === 'string' ? input : input.url, 'https://askesis.app').pathname;
            if (pathname === '/extra.css') return makeBasicResponse('.extra{color:#27ae60}', 'text/css; charset=utf-8');
            if (pathname === '/extra.js') return makeBasicResponse('export const ok = 1;', 'application/javascript');
            if (pathname === '/locales/de.json') return makeBasicResponse('{"appName":"<strong>A</strong>skes<strong>I</strong>s"}', 'application/json');
            if (pathname === '/icons/extra.svg') return makeBasicResponse('<svg id="extra"/>', 'image/svg+xml');
            if (pathname === '/' || pathname === '/index.html') return makeBasicResponse('<html>bundle-v2.js bundle-v2.css</html>', 'text/html');
            return makeBasicResponse('ok', 'application/octet-stream');
        });

        await env.runInstall();

        await env.dispatchFetch({ url: 'https://askesis.app/extra.css', destination: 'style' });
        await env.dispatchFetch({ url: 'https://askesis.app/extra.js', destination: 'script' });
        await env.dispatchFetch({ url: 'https://askesis.app/locales/de.json' });
        await env.dispatchFetch({ url: 'https://askesis.app/icons/extra.svg', destination: 'image' });
        await new Promise((r) => setTimeout(r, 10));

        offline = true;
        const cssResp = await env.dispatchFetch({ url: 'https://askesis.app/extra.css?v=2', destination: 'style' });
        expect(cssResp.status).toBe(200);
        expect(await cssResp.clone().text()).toContain('#27ae60');

        const jsResp = await env.dispatchFetch({ url: 'https://askesis.app/extra.js?v=2', destination: 'script' });
        expect(jsResp.status).toBe(200);
        expect(await jsResp.clone().text()).toContain('export const ok = 1;');

        const jsonResp = await env.dispatchFetch({ url: 'https://askesis.app/locales/de.json?v=2' });
        expect(jsonResp.status).toBe(200);
        expect(await jsonResp.clone().text()).toContain('<strong>A</strong>skes<strong>I</strong>s');

        const svgResp = await env.dispatchFetch({ url: 'https://askesis.app/icons/extra.svg?v=2', destination: 'image' });
        expect(svgResp.status).toBe(200);
        expect(await svgResp.clone().text()).toContain('<svg id="extra"/>');
    });

    it('AC-8: Isolamento estrito em CACHE_NAME antes do purge em activate e degradação segura se o cache falhar', async () => {
        let offline = false;
        let cacheBroken = false;
        const legacyEntries = new Map<string, MockBasicResponse>([
            ['/index.html', makeBasicResponse('<html>legacy-v1-shell</html>', 'text/html')],
            ['/bundle-v2.css', makeBasicResponse('.legacy-v1-css{}', 'text/css')],
            ['/locales/pt.json', makeBasicResponse('{"appName":"legacy"}', 'application/json')],
        ]);

        const env = createFallbackSwEnv(
            async (input) => {
                if (offline) throw new TypeError('NetworkError: offline');
                const pathname = new URL(typeof input === 'string' ? input : input.url, 'https://askesis.app').pathname;
                if (pathname === '/' || pathname === '/index.html') {
                    return makeBasicResponse('<html>fresh-bundle-v2.js fresh-bundle-v2.css</html>', 'text/html');
                }
                if (pathname === '/bundle-v2.css') {
                    return makeBasicResponse('.fresh-v2{color:#27ae60}', 'text/css');
                }
                if (pathname === '/locales/pt.json') {
                    return makeBasicResponse('{"appName":"<strong>A</strong>skes<strong>I</strong>s"}', 'application/json');
                }
                return makeBasicResponse('ok', 'application/octet-stream');
            },
            { legacyEntries, failCacheOpen: () => cacheBroken },
        );

        await env.runInstall();
        // Intencionalmente NÃO dispara activate: o cache legado permanece primeiro em cacheStore
        expect(env.cacheStore.has('askesis-fallback-v1')).toBe(true);

        offline = true;
        const shellResp = await env.dispatchFetch({ url: 'https://askesis.app/', mode: 'navigate' });
        expect(shellResp.status).toBe(200);
        expect(await shellResp.clone().text()).toContain('fresh-bundle-v2.css');
        expect(await shellResp.clone().text()).not.toContain('legacy-v1');

        const cssResp = await env.dispatchFetch({ url: 'https://askesis.app/bundle-v2.css', destination: 'style' });
        expect(cssResp.status).toBe(200);
        expect(await cssResp.clone().text()).toContain('.fresh-v2');

        const localeResp = await env.dispatchFetch({ url: 'https://askesis.app/locales/pt.json' });
        expect(localeResp.status).toBe(200);
        expect(await localeResp.clone().text()).toContain('<strong>A</strong>skes<strong>I</strong>s');

        // Falha em caches.open degrada de forma segura para 503 sem exceção não tratada
        cacheBroken = true;
        const brokenShellResp = await env.dispatchFetch({ url: 'https://askesis.app/', mode: 'navigate' });
        expect(brokenShellResp.status).toBe(503);
    });
});
