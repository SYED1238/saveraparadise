import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAdminToken, verifyAdminToken, verifyAdminPin } from '../api/_auth.js';
import adminAuthHandler from '../api/admin-auth.js';
import r2UploadHandler from '../api/r2-upload.js';
import r2DeleteHandler from '../api/r2-delete.js';
import r2ListHandler from '../api/r2-list.js';
import r2ImageHandler from '../api/r2-image.js';
import r2VideoHandler from '../api/r2-video.js';
import r2AudioHandler from '../api/r2-audio.js';
import { sanitizeDishImageUrl } from '../dataService.js';
import { cloudflareR2Service } from '../cloudflareR2Service.js';

// Helper to mock minimal Serverless req / res
function createMockReqRes({ method = 'GET', url = '/', headers = {}, body = null, query = {} } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const req = {
    method,
    url,
    headers: { ...headers },
    body,
    query,
    [Symbol.asyncIterator]: async function* () {
      if (body) {
        yield Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      }
    }
  };

  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    setHeader(key, val) {
      responseHeaders[key] = val;
      return this;
    },
    json(data) {
      responseData = data;
      return this;
    },
    end(str) {
      if (str) {
        try {
          responseData = JSON.parse(str);
        } catch {
          responseData = str;
        }
      }
      return this;
    },
    pipe() {
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get data() {
      return responseData;
    },
    get headers() {
      return responseHeaders;
    }
  };

  return { req, res };
}

test('STAGE 1: Server Authentication Helper (_auth.js)', async (t) => {
  await t.test('verifyAdminPin validates correct and incorrect PINs', () => {
    assert.strictEqual(verifyAdminPin('8899'), true, 'Default admin PIN must succeed');
    assert.strictEqual(verifyAdminPin('0000'), false, 'Incorrect PIN must fail');
    assert.strictEqual(verifyAdminPin(''), false, 'Empty PIN must fail');
    assert.strictEqual(verifyAdminPin('88990'), false, '5-digit PIN must fail');
    assert.strictEqual(verifyAdminPin('abcd'), false, 'Alpha PIN must fail');
  });

  await t.test('createAdminToken generates cryptographically signed token', () => {
    const token = createAdminToken();
    assert.ok(token && typeof token === 'string', 'Token must be a string');
    const parts = token.split('.');
    assert.strictEqual(parts.length, 2, 'Token must have payload and signature parts');
  });

  await t.test('verifyAdminToken validates legitimate tokens', () => {
    const token = createAdminToken();
    const mockReq = { headers: { authorization: `Bearer ${token}` } };
    const result = verifyAdminToken(mockReq);
    assert.strictEqual(result.valid, true, 'Valid token must be accepted');
    assert.strictEqual(result.payload.role, 'admin');
  });

  await t.test('verifyAdminToken rejects missing or malformed tokens', () => {
    assert.strictEqual(verifyAdminToken({ headers: {} }).valid, false);
    assert.strictEqual(verifyAdminToken({ headers: { authorization: '' } }).valid, false);
    assert.strictEqual(verifyAdminToken({ headers: { authorization: 'Bearer malformed' } }).valid, false);
  });

  await t.test('verifyAdminToken detects tampered signatures', () => {
    const token = createAdminToken();
    const [payload, sig] = token.split('.');
    const tamperedToken = `${payload}.${sig[0] === 'a' ? 'b' : 'a'}${sig.slice(1)}`;
    const result = verifyAdminToken({ headers: { authorization: `Bearer ${tamperedToken}` } });
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.error, 'Invalid token signature');
  });

  await t.test('verifyAdminToken rejects expired tokens', () => {
    // Generate token expired 10 seconds ago
    const expiredToken = createAdminToken(-10000);
    const result = verifyAdminToken({ headers: { authorization: `Bearer ${expiredToken}` } });
    assert.strictEqual(result.valid, false);
    assert.strictEqual(result.error, 'Session token has expired');
  });
});

test('STAGE 1: Serverless Admin Auth Endpoint (admin-auth.js)', async (t) => {
  await t.test('Rejects non-POST requests with 405 Method Not Allowed', async () => {
    const { req, res } = createMockReqRes({ method: 'GET' });
    await adminAuthHandler(req, res);
    assert.strictEqual(res.statusCode, 405);
  });

  await t.test('Rejects incorrect PIN with 401 Unauthorized', async () => {
    const { req, res } = createMockReqRes({ method: 'POST', body: { pin: '1234' } });
    await adminAuthHandler(req, res);
    assert.strictEqual(res.statusCode, 401);
    assert.ok(res.data.error.includes('Invalid manager passcode'));
  });

  await t.test('Issues signed bearer token on valid PIN with 200 OK', async () => {
    const { req, res } = createMockReqRes({ method: 'POST', body: { pin: '8899' } });
    await adminAuthHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.success, true);
    assert.ok(res.data.token && typeof res.data.token === 'string');

    // Confirm issued token passes verifyAdminToken
    const verifyResult = verifyAdminToken({ headers: { authorization: `Bearer ${res.data.token}` } });
    assert.strictEqual(verifyResult.valid, true);
  });

  await t.test('POST /api/admin-auth refreshes token for owner role', async () => {
    const ownerToken = createAdminToken(undefined, 'owner');
    const { req, res } = createMockReqRes({
      method: 'POST',
      body: { action: 'refresh', token: ownerToken }
    });
    await adminAuthHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.role, 'owner');
    assert.ok(res.data.token && typeof res.data.token === 'string');
  });
});

test('STAGE 1: Storage Endpoint Authorization Guards', async (t) => {
  await t.test('POST /api/r2-upload rejects unauthenticated requests with 401', async () => {
    const { req, res } = createMockReqRes({ method: 'POST' });
    await r2UploadHandler(req, res);
    assert.strictEqual(res.statusCode, 401);
  });

  await t.test('POST /api/r2-upload rejects forged tokens with 401', async () => {
    const { req, res } = createMockReqRes({
      method: 'POST',
      headers: { authorization: 'Bearer fake.signature' }
    });
    await r2UploadHandler(req, res);
    assert.strictEqual(res.statusCode, 401);
  });

  await t.test('POST /api/r2-delete rejects unauthenticated requests with 401', async () => {
    const { req, res } = createMockReqRes({ method: 'POST', body: { key: 'dishes/sample.jpg' } });
    await r2DeleteHandler(req, res);
    assert.strictEqual(res.statusCode, 401);
  });

  await t.test('GET /api/r2-list rejects unauthenticated requests with 401', async () => {
    const { req, res } = createMockReqRes({ method: 'GET' });
    await r2ListHandler(req, res);
    assert.strictEqual(res.statusCode, 401);
    assert.ok(res.data.error.includes('authorization') || res.data.error.includes('Admin session required'));
  });

  await t.test('GET /api/r2-list accepts authenticated requests with custom prefix (e.g. categories/)', async () => {
    const token = createAdminToken();
    const { req, res } = createMockReqRes({
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      query: { prefix: 'categories/' }
    });
    await r2ListHandler(req, res);
    // Reaches R2 credentials check in test environment
    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.data.files, []);
  });

  await t.test('POST /api/r2-delete rejects invalid key paths (directory traversal)', async () => {
    const token = createAdminToken();
    const { req, res } = createMockReqRes({
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { key: '../dishes/test.jpg' }
    });
    await r2DeleteHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
  });
});

test('STAGE 1: Public Image Delivery & Path Traversal Guards (r2-image.js)', async (t) => {
  await t.test('GET /api/r2-image rejects missing key with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: {} });
    await r2ImageHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await t.test('GET /api/r2-image rejects directory traversal with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'dishes/../../etc/passwd' } });
    await r2ImageHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await t.test('GET /api/r2-image rejects keys outside dishes/ and categories/ with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'private_backups/dump.sql' } });
    await r2ImageHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes('Invalid image key'));
  });

  await t.test('GET /api/r2-image accepts valid dishes/ and categories/ key paths', async () => {
    // With missing credentials, valid keys pass path validation and reach 503 credentials check
    const { req: req1, res: res1 } = createMockReqRes({ method: 'GET', query: { key: 'dishes/sample.jpg' } });
    await r2ImageHandler(req1, res1);
    assert.notStrictEqual(res1.statusCode, 400);

    const { req: req2, res: res2 } = createMockReqRes({ method: 'GET', query: { key: 'categories/category_123.jpg' } });
    await r2ImageHandler(req2, res2);
    assert.notStrictEqual(res2.statusCode, 400);

    const { req: req3, res: res3 } = createMockReqRes({ method: 'GET', query: { key: 'dishes/crispy_chicken_(1).jpg' } });
    await r2ImageHandler(req3, res3);
    assert.notStrictEqual(res3.statusCode, 400);

    const { req: req4, res: res4 } = createMockReqRes({ method: 'GET', query: { key: 'profile/female/3D_Female_Avatar.png' } });
    await r2ImageHandler(req4, res4);
    assert.notStrictEqual(res4.statusCode, 400);

    const { req: req5, res: res5 } = createMockReqRes({ method: 'GET', query: { key: 'profile/male/3D_Male_Avatar.png' } });
    await r2ImageHandler(req5, res5);
    assert.notStrictEqual(res5.statusCode, 400);

    const { req: req6, res: res6 } = createMockReqRes({ method: 'GET', query: { key: 'homepage/d8431d41-207c-42a7-9404-bf003de5d8f8.webp' } });
    await r2ImageHandler(req6, res6);
    assert.notStrictEqual(res6.statusCode, 400);

    const { req: req7, res: res7 } = createMockReqRes({ method: 'GET', query: { key: 'homepage/34c6514b-d98d-4f05-8f42-baf71d9c49c4.webp' } });
    await r2ImageHandler(req7, res7);
    assert.notStrictEqual(res7.statusCode, 400);

    const { req: req8, res: res8 } = createMockReqRes({ method: 'GET', query: { key: '34c6514b-d98d-4f05-8f42-baf71d9c49c4.webp' } });
    await r2ImageHandler(req8, res8);
    assert.notStrictEqual(res8.statusCode, 400);

    const { req: reqUnlisted, res: resUnlisted } = createMockReqRes({ method: 'GET', query: { key: 'unlisted_root_file.webp' } });
    await r2ImageHandler(reqUnlisted, resUnlisted);
    assert.strictEqual(resUnlisted.statusCode, 400);
  });
});

test('STAGE 1: Live Tracker Video Streaming Endpoint (r2-video.js)', async (t) => {
  await t.test('Rejects non-GET/HEAD methods with 405 Method Not Allowed', async () => {
    const { req, res } = createMockReqRes({ method: 'POST' });
    await r2VideoHandler(req, res);
    assert.strictEqual(res.statusCode, 405);
  });

  await t.test('Rejects path traversal attempts with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: '../etc/passwd' } });
    await r2VideoHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes('path traversal') || res.data.error.includes('Invalid video key'));
  });

  await t.test('Rejects non-video extensions with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'dishes/sample.jpg' } });
    await r2VideoHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes('.mp4 and .webm') || res.data.error.includes('Invalid video key'));
  });

  await t.test('Rejects illegal characters in video path with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'videos/<script>.mp4' } });
    await r2VideoHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await t.test('Rejects unauthorized bucket paths outside videos/ or default with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'secrets/private_video.mp4' } });
    await r2VideoHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await t.test('Accepts default tracking preparation video without query param', async () => {
    // Default video must pass path validation (won't return 400; may proceed to 503 or stream)
    const { req, res } = createMockReqRes({ method: 'GET', query: {} });
    await r2VideoHandler(req, res);
    assert.notStrictEqual(res.statusCode, 400, 'Default video Untitled design (16).mp4 must NOT fail validation');
  });

  await t.test('Accepts videos in videos/ subfolder', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'videos/prep_kitchen.mp4' } });
    await r2VideoHandler(req, res);
    assert.notStrictEqual(res.statusCode, 400, 'videos/ folder paths must pass validation');
  });
});

test('STAGE 1B: Kitchen Alarm Audio Streaming Endpoint (r2-audio.js)', async (t) => {
  await t.test('Rejects non-GET/HEAD methods with 405 Method Not Allowed', async () => {
    const { req, res } = createMockReqRes({ method: 'POST' });
    await r2AudioHandler(req, res);
    assert.strictEqual(res.statusCode, 405);
  });

  await t.test('Rejects path traversal attempts with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: '../secret.mp3' } });
    await r2AudioHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes('path traversal') || res.data.error.includes('Invalid audio key'));
  });

  await t.test('Rejects non-audio extensions with 400', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'dishes/sample.exe' } });
    await r2AudioHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes('only audio files') || res.data.error.includes('Invalid audio key'));
  });

  await t.test('Accepts default Funk Criminal audio track without query param', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: {} });
    await r2AudioHandler(req, res);
    assert.notStrictEqual(res.statusCode, 400, 'Default kitchen alarm track must NOT fail validation');
  });

  await t.test('Accepts audio tracks in audio/ subfolder', async () => {
    const { req, res } = createMockReqRes({ method: 'GET', query: { key: 'audio/chime.mp3' } });
    await r2AudioHandler(req, res);
    assert.notStrictEqual(res.statusCode, 400, 'audio/ folder paths must pass validation');
  });
});

test('STAGE 2: Permanent R2 Image Proxy & 7-Day Expiry Prevention Suite', async (t) => {
  await t.test('sanitizeDishImageUrl converts expired presigned URLs with X-Amz-Expires to permanent proxy URLs', () => {
    const expiredPresignedUrl = 'https://ac8ec178ff831995f9cc03213674c306.r2.cloudflarestorage.com/smmtaj/dishes/malai_tikka.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261025T120000Z&X-Amz-Expires=604800&X-Amz-Signature=abcdef123456';
    const cleanUrl = sanitizeDishImageUrl(expiredPresignedUrl);
    assert.strictEqual(cleanUrl, '/api/r2-image?key=dishes/malai_tikka.jpg');
    assert.ok(!cleanUrl.includes('X-Amz-Expires'), 'URL must not contain expiration parameters');
    assert.ok(!cleanUrl.includes('X-Amz-Signature'), 'URL must not contain presigned signatures');
  });

  await t.test('sanitizeDishImageUrl converts relative dishes/ key to permanent proxy URLs', () => {
    const key = 'dishes/chicken_kassa.jpg';
    assert.strictEqual(sanitizeDishImageUrl(key), '/api/r2-image?key=dishes/chicken_kassa.jpg');
  });

  await t.test('sanitizeDishImageUrl preserves already-proxied URLs without modification', () => {
    const proxyUrl = '/api/r2-image?key=dishes/chicken_noodles.jpg';
    assert.strictEqual(sanitizeDishImageUrl(proxyUrl), proxyUrl);
  });

  await t.test('sanitizeDishImageUrl preserves external third-party URLs (e.g. Unsplash)', () => {
    const unsplashUrl = 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=500&auto=format&fit=crop&q=80';
    assert.strictEqual(sanitizeDishImageUrl(unsplashUrl), unsplashUrl);
  });

  await t.test('cloudflareR2Service.generatePresignedGetUrl generates permanent proxy URL when public domain is empty', async () => {
    const origDomain = cloudflareR2Service.publicDomain;
    cloudflareR2Service.publicDomain = '';
    const generated = await cloudflareR2Service.generatePresignedGetUrl('dishes/tandoori_platter.jpg');
    assert.strictEqual(generated, '/api/r2-image?key=dishes%2Ftandoori_platter.jpg');
    assert.ok(!generated.includes('X-Amz-Expires'));
    cloudflareR2Service.publicDomain = origDomain;
  });

  await t.test('POST /api/r2-upload rejects request without R2 credentials with 503 instead of generating broken URLs', async () => {
    const token = createAdminToken();
    const { req, res } = createMockReqRes({
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-filename': 'test_dish.jpg'
      },
      body: Buffer.from('fake-image-bytes')
    });
    await r2UploadHandler(req, res);
    assert.strictEqual(res.statusCode, 503);
    assert.ok(res.data.error.includes('credentials') || res.data.error.includes('Storage credentials not configured'));
  });
});

test('STAGE 3: Client R2 Upload Error Surfacing, Magic-Byte MIME Normalization & Auth Expiry Suite', async (t) => {
  await t.test('uploadImage dispatches quickbite:auth-expired and returns authExpired: true when session is missing/unrefreshable', async () => {
    const origWindow = globalThis.window;
    const origSessionStorage = globalThis.sessionStorage;
    const origFetch = globalThis.fetch;
    const origCustomEvent = globalThis.CustomEvent;

    const dispatchedEvents = [];
    const store = new Map([
      ['quickbite_admin_session_auth', 'qb_sess_0123456789abcdef0123456789abcdef'],
      ['quickbite_admin_token', 'expired.token']
    ]);

    globalThis.CustomEvent = class MockCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    };
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    globalThis.window = {
      dispatchEvent: (ev) => {
        dispatchedEvents.push(ev);
        return true;
      }
    };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/admin-auth')) {
        return new Response(JSON.stringify({ error: 'Invalid or expired session. Please re-authenticate.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ error: 'Session token has expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const result = await cloudflareR2Service.uploadImage(pngDataUrl, 'lassi.png', 'dishes');
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.status, 401);
      assert.strictEqual(result.authExpired, true);
      assert.match(result.error, /session expired/i);
      assert.ok(dispatchedEvents.some(e => e.type === 'quickbite:auth-expired' && e.detail?.action === 'r2_upload'));
    } finally {
      globalThis.window = origWindow;
      globalThis.sessionStorage = origSessionStorage;
      globalThis.fetch = origFetch;
      globalThis.CustomEvent = origCustomEvent;
    }
  });

  await t.test('uploadImage normalizes image/jpg and detects actual magic-byte MIME for mismatched files, while surfacing server errors', async () => {
    const origWindow = globalThis.window;
    const origSessionStorage = globalThis.sessionStorage;
    const origFetch = globalThis.fetch;

    const validExp = Date.now() + 60 * 60 * 1000;
    const payloadB64 = Buffer.from(JSON.stringify({ role: 'admin', exp: validExp })).toString('base64url');
    const mockToken = `${payloadB64}.fakesig`;
    const store = new Map([
      ['quickbite_admin_session_auth', 'qb_sess_0123456789abcdef0123456789abcdef'],
      ['quickbite_admin_token', mockToken]
    ]);
    let seenContentType = '';

    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    globalThis.window = { dispatchEvent: () => true };

    try {
      // 1. WebP bytes with image/jpg data URI header should send Content-Type: image/webp
      const webpBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');
      const disguisedDataUrl = `data:image/jpg;base64,${webpBytes.toString('base64')}`;
      globalThis.fetch = async (url, opts) => {
        seenContentType = opts?.headers?.['Content-Type'] || '';
        return new Response(JSON.stringify({ success: true, key: 'dishes/test.webp', url: '/api/r2-image?key=dishes/test.webp' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };

      const okRes = await cloudflareR2Service.uploadImage(disguisedDataUrl, 'renamed.jpg', 'dishes');
      assert.strictEqual(okRes.success, true);
      assert.strictEqual(seenContentType, 'image/webp');

      // 2. Non-base64 data URI returns structured 415 without throwing
      const badDataRes = await cloudflareR2Service.uploadImage('data:image/svg+xml;utf8,<svg></svg>', 'icon.svg', 'dishes');
      assert.strictEqual(badDataRes.success, false);
      assert.strictEqual(badDataRes.status, 415);
      assert.match(badDataRes.error, /Unsupported or unreadable image/i);

      // 3. Server 415 error message propagates cleanly
      globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Unsupported image format. Use JPEG, PNG, WEBP, or GIF.' }), {
        status: 415,
        headers: { 'Content-Type': 'application/json' }
      });
      const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const errRes = await cloudflareR2Service.uploadImage(pngDataUrl, 'test.png', 'dishes');
      assert.strictEqual(errRes.success, false);
      assert.strictEqual(errRes.status, 415);
      assert.strictEqual(errRes.error, 'Unsupported image format. Use JPEG, PNG, WEBP, or GIF.');
    } finally {
      globalThis.window = origWindow;
      globalThis.sessionStorage = origSessionStorage;
      globalThis.fetch = origFetch;
    }
  });

  await t.test('admin.js surfaces real upload failure reason without overwriting auth-expired lock prompt', () => {
    const adminJs = fs.readFileSync(path.resolve(process.cwd(), 'admin.js'), 'utf8');
    const uploadStart = adminJs.indexOf('async function processDishUploadFiles(');
    const uploadEnd = adminJs.indexOf('function isAllowedRasterImageType(', uploadStart);
    assert.ok(uploadStart !== -1 && uploadEnd > uploadStart, 'processDishUploadFiles must exist in admin.js');
    const block = adminJs.slice(uploadStart, uploadEnd);

    assert.match(block, /lastUploadErrorMsg\s*=\s*r2Res\?\.error/, 'Must capture server upload error message');
    assert.match(block, /lastUploadAuthExpired\s*=\s*Boolean\(r2Res\?\.authExpired/, 'Must track authExpired state');
    assert.match(block, /if\s*\(!lastUploadAuthExpired\)\s*\{\s*showToast\(`⚠️ \$\{lastUploadErrorMsg/, 'Must surface actual error message unless authExpired prompt already triggered');
  });
});
