import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT_DIR = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

describe('Play Store TWA & Browser Stale-Asset Brick Prevention', () => {
  it('1. wrangler.toml routes /assets/* through worker_first so missing hashed chunks never return 200 text/html', () => {
    const wranglerToml = readProjectFile('wrangler.toml');
    assert.match(wranglerToml, /run_worker_first\s*=\s*\[[^\]]*"\/assets\/\*"/);
  });

  it('2. worker.js converts Cloudflare SPA text/html fallback on /assets/* into HTTP 404 while passing valid JS/CSS chunks', async () => {
    const workerModule = (await import('../worker.js')).default;

    // Case A: Stale /assets/main-OLDHASH.js hits SPA fallback (200 text/html) -> must become 404
    const staleAssetReq = new Request('https://saveraparadise.foodbliz.in/assets/main-OLDHASH123.js', { method: 'GET' });
    const staleRes = await workerModule.fetch(staleAssetReq, {
      ASSETS: {
        fetch: async () => new Response('<!DOCTYPE html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        })
      }
    });
    assert.equal(staleRes.status, 404);
    assert.equal(staleRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(staleRes.headers.get('cache-control'), 'no-store');

    // Case B: Valid /assets/main-CURRENT.js -> passes through with 200 text/javascript
    const validAssetReq = new Request('https://saveraparadise.foodbliz.in/assets/main-CURRENT.js', { method: 'GET' });
    const validRes = await workerModule.fetch(validAssetReq, {
      ASSETS: {
        fetch: async () => new Response('export const booted = true;', {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
        })
      }
    });
    assert.equal(validRes.status, 200);
    assert.equal(await validRes.text(), 'export const booted = true;');
  });

  it('3. public/sw.js bumps cache past v31, rejects text/html for /assets/*.js, and purges stale HTML shells', async () => {
    const swCode = readProjectFile('public/sw.js');
    const cacheMatch = swCode.match(/const CACHE_NAME\s*=\s*['"]crispy-pwa-v(\d+)['"]/);
    assert.ok(cacheMatch && Number(cacheMatch[1]) >= 32, 'CACHE_NAME must be >= crispy-pwa-v32 to evict stale v31 caches');

    // Execute sw.js in an isolated sandbox to verify runtime fetch behavior
    const listeners = {};
    const deletedKeys = [];
    const putKeys = [];
    const cacheStore = new Map([['/index.html', new Response('<html>stale</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })]]);

    const mockCache = {
      async put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        putKeys.push(key);
        cacheStore.set(key, res);
      },
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        return cacheStore.get(key) || null;
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        deletedKeys.push(key);
        return cacheStore.delete(key);
      },
      async addAll() {}
    };

    const sandbox = {
      URL,
      Request,
      Response,
      Headers,
      console,
      Promise,
      Set,
      Map,
      clients: { matchAll: async () => [], openWindow: async () => {} },
      caches: {
        open: async () => mockCache,
        match: async (req) => mockCache.match(req),
        keys: async () => ['crispy-pwa-v32'],
        delete: async () => true
      },
      fetch: async () => new Response('<!DOCTYPE html><html>fallback</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      }),
      self: null
    };
    sandbox.self = {
      location: { origin: 'https://saveraparadise.foodbliz.in', hostname: 'saveraparadise.foodbliz.in' },
      registration: { showNotification: async () => {} },
      skipWaiting: () => {},
      clients: { claim: async () => {} },
      addEventListener(type, fn) {
        listeners[type] = fn;
      }
    };

    vm.runInNewContext(swCode, sandbox);
    assert.equal(typeof listeners.fetch, 'function');

    let respondedPromise = null;
    listeners.fetch({
      request: new Request('https://saveraparadise.foodbliz.in/assets/main-STALE123.js', { method: 'GET' }),
      respondWith(p) {
        respondedPromise = p;
      }
    });

    assert.ok(respondedPromise, 'SW fetch listener must respond to /assets/*.js');
    const swRes = await respondedPromise;
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(swRes.status, 404, 'SW must convert HTML fallback on /assets/*.js into 404');
    assert.equal(putKeys.some(k => k.includes('main-STALE123.js')), false, 'SW must NEVER cache text/html under /assets/*.js');
    assert.ok(deletedKeys.includes('/index.html'), 'SW must purge cached /index.html when /assets/*.js mismatches');
  });

  it('4. index.html inline boot watchdog detects module failure and main.js signals __saveraAppBooted safely', () => {
    const indexHtml = readProjectFile('index.html');
    const mainJs = readProjectFile('main.js');

    assert.match(indexHtml, /savera_boot_recovery_state/);
    assert.match(indexHtml, /window\.__saveraAppBooted/);
    assert.match(indexHtml, /savera-boot-fallback/);
    assert.match(indexHtml, /asset-load-error/);
    assert.match(indexHtml, /module-mime-error/);

    assert.match(mainJs, /window\.__saveraAppBooted\s*=\s*true/);
    assert.match(mainJs, /cleanParams\.has\('_fresh'\)/);
    assert.match(mainJs, /try\s*\{\s*renderCart\(\);\s*\}\s*catch/);
  });

  it('5. vite.config.js sets ES2019/Chrome70 compatibility target and all portal HTML/JS pairs wire inline boot recovery', async () => {
    const viteConfig = readProjectFile('vite.config.js');
    assert.match(viteConfig, /target:\s*\[\s*['"]es2019['"]\s*,\s*['"]chrome70['"]\s*\]/);
    assert.match(viteConfig, /cssTarget:\s*['"]chrome70['"]/);

    const { markPortalAppBooted } = await import('../securityUtils.js');
    assert.equal(typeof markPortalAppBooted, 'function');

    for (const [htmlFile, jsFile] of [
      ['admin.html', 'admin.js'],
      ['delivery.html', 'delivery.js'],
      ['owner.html', 'owner.js'],
      ['corner.html', 'corner.js']
    ]) {
      const html = readProjectFile(htmlFile);
      const js = readProjectFile(jsFile);
      assert.match(html, /savera_boot_recovery_state/, `${htmlFile} must track boot recovery state`);
      assert.match(html, /window\.__saveraAppBooted/, `${htmlFile} must check __saveraAppBooted`);
      assert.match(html, /savera-boot-fallback-banner/, `${htmlFile} must provide visible Retry fallback banner`);
      assert.match(html, /asset-load-error/, `${htmlFile} must detect asset load failures`);
      assert.match(html, /module-mime-error/, `${htmlFile} must detect module MIME/syntax failures`);
      assert.match(js, /markPortalAppBooted\(\)/, `${jsFile} must call markPortalAppBooted() on boot`);
    }
  });

  it('6. All 5 HTML portals load external CDN stylesheets non-blocking, polyfill ES2019 runtime globals, and wait 22s before boot timeout', () => {
    const swCode = readProjectFile('public/sw.js');
    const cacheMatch = swCode.match(/const CACHE_NAME\s*=\s*['"]crispy-pwa-v(\d+)['"]/);
    assert.ok(cacheMatch && Number(cacheMatch[1]) >= 34, 'sw.js CACHE_NAME must be bumped to >= v34');

    for (const htmlFile of ['index.html', 'admin.html', 'delivery.html', 'owner.html', 'corner.html']) {
      const html = readProjectFile(htmlFile);
      assert.match(
        html,
        /<link[^>]+fonts\.googleapis\.com\/css2[^>]+media="print"[^>]+onload="this\.media='all'"/,
        `${htmlFile} must load Google Fonts CSS non-blocking`
      );
      assert.match(
        html,
        /<link[^>]+cdnjs\.cloudflare\.com\/ajax\/libs\/font-awesome\/6\.5\.1\/css\/all\.min\.css[^>]+media="print"[^>]+onload="this\.media='all'"/,
        `${htmlFile} must load FontAwesome CSS non-blocking`
      );
      assert.match(html, /window\.globalThis\s*=\s*window/, `${htmlFile} must polyfill globalThis for Chrome <71 WebViews`);
      assert.match(html, /Object\.fromEntries\s*=\s*function/, `${htmlFile} must polyfill Object.fromEntries for Chrome <73 WebViews`);
      assert.match(html, /Promise\.allSettled\s*=\s*function/, `${htmlFile} must polyfill Promise.allSettled for Chrome <76 WebViews`);
      assert.match(html, /boot-timeout[\s\S]{0,80}22000/, `${htmlFile} must give slow kitchen networks 22s before boot-timeout`);
      assert.doesNotMatch(html, /Promise\.all\(jobs\)\.finally\(/, `${htmlFile} inline recovery must avoid .finally() for older WebViews`);
    }
  });
});
