import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createAdminToken } from '../api/_auth.js';
import r2UploadHandler from '../api/r2-upload.js';
import r2ImageHandler from '../api/r2-image.js';
import r2DeleteHandler from '../api/r2-delete.js';
import { onRequest as fnR2UploadHandler } from '../functions/api/r2-upload.js';
import { onRequest as fnR2ImageHandler } from '../functions/api/r2-image.js';
import { onRequest as fnR2DeleteHandler } from '../functions/api/r2-delete.js';
import { createAdminToken as fnCreateAdminToken } from '../functions/api/_auth.js';
import { computeCornerUnsettledAndLedger } from '../api/_corners.js';
import { computeCornerUnsettledAndLedger as cfComputeCornerUnsettledAndLedger } from '../functions/api/_corners.js';
import nodeAdminStoreHandler from '../api/admin-store.js';
import { onRequest as cfAdminStoreHandler } from '../functions/api/admin-store.js';
import { cloudflareR2Service } from '../cloudflareR2Service.js';
import { dataService, sanitizeDishImageUrl } from '../dataService.js';

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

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

test('Phase 9.1: R2 Dual-API & client service permit corners/ folder while blocking traversal and backups', async () => {
  const token = createAdminToken();

  // api/r2-image.js allows corners/ key past 400 validation
  const { req: imgReq, res: imgRes } = createMockReqRes({
    method: 'GET',
    query: { key: 'corners/corner_12345.png' }
  });
  await r2ImageHandler(imgReq, imgRes);
  assert.notStrictEqual(imgRes.statusCode, 400);

  // api/r2-delete.js allows corners/ key past 400 validation, rejects private_backups/
  const { req: delOkReq, res: delOkRes } = createMockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: { key: 'corners/main_corner_999.jpg' }
  });
  await r2DeleteHandler(delOkReq, delOkRes);
  assert.notStrictEqual(delOkRes.statusCode, 400);

  const { req: delBadReq, res: delBadRes } = createMockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: { key: '../corners/evil.jpg' }
  });
  await r2DeleteHandler(delBadReq, delBadRes);
  assert.strictEqual(delBadRes.statusCode, 400);

  // api/r2-upload.js parses folder=corners without 400 error
  const { req: upReq, res: upRes } = createMockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: { fileName: 'corner_sample.webp', folder: 'corners', contentType: 'image/webp', base64Data: 'AA==' }
  });
  await r2UploadHandler(upReq, upRes);
  assert.notStrictEqual(upRes.statusCode, 400);

  // Pages Functions parity (functions/api/r2-image.js, r2-delete.js, r2-upload.js)
  const fnEnv = {
    ADMIN_PIN: '8899',
    OWNER_PIN: '9900',
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!'
  };
  const fnToken = fnCreateAdminToken(3600000, 'admin', fnEnv);

  const fnImgRes = await fnR2ImageHandler({
    request: new Request('https://saveraparadise.com/api/r2-image?key=corners%2Fcorner_test.webp'),
    env: fnEnv
  });
  assert.notStrictEqual(fnImgRes.status, 400);

  const fnDelOkRes = await fnR2DeleteHandler({
    request: new Request('https://saveraparadise.com/api/r2-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fnToken}` },
      body: JSON.stringify({ key: 'corners/main_corner_test.webp' })
    }),
    env: fnEnv
  });
  assert.notStrictEqual(fnDelOkRes.status, 400);

  const fnDelBadRes = await fnR2DeleteHandler({
    request: new Request('https://saveraparadise.com/api/r2-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fnToken}` },
      body: JSON.stringify({ key: 'private_backups/db.sql' })
    }),
    env: fnEnv
  });
  assert.strictEqual(fnDelBadRes.status, 400);

  const fnUpRes = await fnR2UploadHandler({
    request: new Request('https://saveraparadise.com/api/r2-upload?folder=corners&fileName=corner_sample.jpg', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${fnToken}` },
      body: new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
    }),
    env: fnEnv
  });
  assert.notStrictEqual(fnUpRes.status, 400);
  assert.notStrictEqual(fnUpRes.status, 401);

  // cloudflareR2Service.js uses corners/ prefix with corner_
  const r2SvcSource = readProjectFile('cloudflareR2Service.js');
  assert.match(r2SvcSource, /folder === 'corners'/);
  assert.match(r2SvcSource, /filePrefix = isCorner \? 'corner_'/);
  assert.equal(typeof cloudflareR2Service.uploadImage, 'function');
});

test('Phase 9.2: dataService sanitizes corner R2 images & Admin Store exposes mainCornerImage in both API trees', () => {
  const convertedKey = dataService.sanitizeCornerImageUrl('corners/main_corner_123.png');
  assert.equal(convertedKey, '/api/r2-image?key=corners%2Fmain_corner_123.png');

  const expiredR2Url = 'https://acc.r2.cloudflarestorage.com/savera-paradise-dishes/corners/corner_99.jpg?X-Amz-Expires=604800';
  assert.equal(dataService.sanitizeCornerImageUrl(expiredR2Url), '/api/r2-image?key=corners%2Fcorner_99.jpg');
  assert.equal(sanitizeDishImageUrl('corners/corner_abc.jpg'), '/api/r2-image?key=corners%2Fcorner_abc.jpg');

  // getMainCornerImage defaults cleanly and honors uploaded R2 setting
  assert.equal(typeof dataService.getMainCornerImage, 'function');
  const defaultMain = dataService.getMainCornerImage();
  assert.ok(defaultMain === '/savera-logo.png' || defaultMain.startsWith('/api/r2-image'));

  const apiStoreSrc = readProjectFile('api/admin-store.js');
  const fnStoreSrc = readProjectFile('functions/api/admin-store.js');
  assert.match(apiStoreSrc, /mainCornerImage/);
  assert.match(fnStoreSrc, /mainCornerImage/);
  assert.match(apiStoreSrc, /public_corners/);
  assert.match(fnStoreSrc, /public_corners/);
});

test('Phase 9.3: Admin Portal provides R2 image uploads (Main + Corner) and customer-identical GMaps + autocomplete picker', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminCss = readProjectFile('admin.css');
  const adminJs = readProjectFile('admin.js');

  // Savera Main Cover Image R2 uploader in #view-corners
  assert.match(adminHtml, /id="admin-main-corner-img-card"/);
  assert.match(adminHtml, /id="admin-main-corner-file-upload"/);
  assert.match(adminHtml, /id="btn-reset-main-corner-img"/);

  // Corner Add/Edit Modal R2 uploader (replaces manual URL box + emoji avatar)
  assert.match(adminHtml, /id="corner-file-upload"/);
  assert.match(adminHtml, /id="corner-image-preview"/);
  assert.match(adminHtml, /id="btn-clear-corner-img"/);
  assert.match(adminJs, /main_corner_\$\{file\.name/);
  assert.match(adminJs, /uploadImage\(dataUrl,\s*safeName,\s*'corners'\)/);
  assert.match(adminJs, /uploadImage\(dataUrl,\s*safeFileName,\s*'corners'\)/);
  assert.match(adminJs, /sanitizeCornerImageUrl/);

  // Customer-identical Google Maps Street/Satellite + Ola Maps & Photon Autocomplete + GPS button
  assert.match(adminHtml, /id="btn-corner-layer-street"/);
  assert.match(adminHtml, /id="btn-corner-layer-sat"/);
  assert.match(adminHtml, /id="btn-corner-detect-gps"/);
  assert.match(adminHtml, /id="btn-corner-map-anchor"/);
  assert.match(adminHtml, /id="corner-map-search-results"/);
  assert.match(adminHtml, /id="corner-map-live-address-preview"/);
  assert.match(adminCss, /\.corner-gmaps-viewport/);
  assert.match(adminJs, /\{s\}\.google\.com\/vt\/lyrs=m&x=\{x\}&y=\{y\}&z=\{z\}/);
  assert.match(adminJs, /\{s\}\.google\.com\/vt\/lyrs=y&x=\{x\}&y=\{y\}&z=\{z\}/);
  assert.match(adminJs, /\/api\/ola-maps\?action=autocomplete/);
  assert.match(adminJs, /photon\.komoot\.io/);
  assert.match(adminJs, /reverseGeocodeCornerCoords/);
});

test('Phase 9.4: Customer Storefront & /corner Header render R2 circular photos (no emojis) & Home separates Outside Corners', () => {
  const indexHtml = readProjectFile('index.html');
  const styleCss = readProjectFile('style.css');
  const mainJs = readProjectFile('main.js');
  const cornerJs = readProjectFile('corner.js');
  const cornerCss = readProjectFile('corner.css');

  assert.match(indexHtml, /id="corners-storefront-bar"/);
  assert.match(indexHtml, /id="active-corner-banner"/);
  assert.doesNotMatch(indexHtml, /id="mobile-nav-corners"[^>]*>🏪/);

  // Main.js defaults to 'home', parks storefront Corners pre-launch, and keeps circular R2 photo code ready for launch
  assert.match(mainJs, /const STOREFRONT_CORNERS_PARKED = true/);
  assert.match(mainJs, /let activeStorefrontCornerFilter = 'home'/);
  assert.match(mainJs, /STOREFRONT_CORNERS_PARKED && cardCornerId/);
  assert.match(mainJs, /STOREFRONT_CORNERS_PARKED && catCornerId/);
  // Regression guard: isHomeOrAllView must be declared outside cards.forEach() before updateViewMoreUI() uses it
  assert.match(mainJs, /function filterDishes[\s\S]*?const isHomeOrAllView =[\s\S]*?cards\.forEach[\s\S]*?updateViewMoreUI\(isHomeOrAllView \?/);
  assert.match(mainJs, /class="corner-circle-item/);
  assert.match(mainJs, /class="corner-circle-img"/);
  assert.match(mainJs, /data-corner-filter="home"/);
  assert.match(mainJs, /data-corner-filter="all"/);
  assert.match(mainJs, /dataService\.getMainCornerImage/);
  assert.match(mainJs, /dataService\.sanitizeCornerImageUrl/);
  assert.match(mainJs, /function renderActiveCornerBanner/);
  assert.match(mainJs, /cornerObj\.cornerType === 'personal'|cardCorner\.cornerType === 'personal'/);
  assert.match(mainJs, /recipe-card-corner-avatar/);
  assert.doesNotMatch(mainJs, /cornerChip\.textContent\s*=\s*`\$\{cornerObj\.emoji/);

  // Style.css supports circular corner bar & active outlet banner
  assert.match(styleCss, /\.corner-circle-wrap/);
  assert.match(styleCss, /\.corner-status-pill/);
  assert.match(styleCss, /\.active-corner-banner/);
  assert.match(styleCss, /\.recipe-card-corner-avatar/);

  // Corner portal header also uses Corner R2 image when uploaded
  assert.match(cornerJs, /sanitizeCornerImageUrl/);
  assert.match(cornerJs, /class="corner-brand-img"/);
  assert.match(cornerCss, /\.corner-brand-img/);
});

test('Phase 9.5: Daily Software Fee multiplies by active unsettled days, avoids same-day double charge & deducts strictly from Corner payout (not commission)', async () => {
  const day1Ms = Date.parse('2026-11-28T10:00:00+05:30');
  const day2Ms = Date.parse('2026-11-29T11:00:00+05:30');
  const day2LaterMs = Date.parse('2026-11-29T18:00:00+05:30');

  const corners = [
    {
      id: 'rolls-corner',
      name: 'Rolls Corner',
      corner_type: 'outside',
      default_software_fee: 50,
      is_enabled_by_kitchen: true
    }
  ];
  const orders = [
    {
      id: '#D1',
      status: 'delivered',
      created_at: day1Ms,
      items: [{ id: 'd1', name: 'Paneer Roll', cornerId: 'rolls-corner', cornerType: 'outside', cornerPrice: 100, ownerMarkup: 25, price: 125, quantity: 2, total: 250 }],
      address_details: {
        cornerAccounting: { 'rolls-corner': { cornerBaseTotal: 200, ownerMarkupTotal: 50, cornerDeduction: 0, ownerDeduction: 0 } }
      },
      settled_corners: {}
    },
    {
      id: '#D2A',
      status: 'delivered',
      created_at: day2Ms,
      items: [{ id: 'd1', name: 'Paneer Roll', cornerId: 'rolls-corner', cornerType: 'outside', cornerPrice: 100, ownerMarkup: 25, price: 125, quantity: 1, total: 125 }],
      address_details: {
        cornerAccounting: { 'rolls-corner': { cornerBaseTotal: 100, ownerMarkupTotal: 25, cornerDeduction: 0, ownerDeduction: 0 } }
      },
      settled_corners: {}
    },
    {
      id: '#D2B',
      status: 'delivered',
      created_at: day2LaterMs,
      items: [{ id: 'd1', name: 'Paneer Roll', cornerId: 'rolls-corner', cornerType: 'outside', cornerPrice: 100, ownerMarkup: 25, price: 125, quantity: 1, total: 125 }],
      address_details: {
        cornerAccounting: { 'rolls-corner': { cornerBaseTotal: 100, ownerMarkupTotal: 25, cornerDeduction: 0, ownerDeduction: 0 } }
      },
      settled_corners: {}
    }
  ];

  // Two distinct operational days across 3 unsettled orders -> 2 * ₹50 = ₹100 deducted from Corner share (₹400 -> ₹300), Commission ₹100 untouched!
  for (const calcFn of [computeCornerUnsettledAndLedger, cfComputeCornerUnsettledAndLedger]) {
    const ledger = calcFn(orders, corners, [], []);
    const st = ledger.corners[0];
    assert.equal(st.unsettledOrderCount, 3);
    assert.equal(st.unsettledDayCount, 2);
    assert.equal(st.chargeableSoftwareFeeDayCount, 2);
    assert.equal(st.dailySoftwareFeeRate, 50);
    assert.equal(st.calculatedDailySoftwareFee, 100);
    assert.equal(st.unsettledNetCornerShare, 400);
    assert.equal(st.unsettledNetPayable, 300);
    assert.equal(st.unsettledOwnerMarkup, 100);
    assert.equal(ledger.mainKitchenSummary.totalOwnerMarkupAllTime, 100);
  }

  // mark_corner_paid with omitted softwareFee auto-applies ₹100 (2 days * ₹50/day) from Corner share (₹400 -> net_paid ₹300)
  const ownerToken = createAdminToken(undefined, 'owner');
  const { req: payReq, res: payRes } = createMockReqRes({
    method: 'POST',
    headers: { authorization: `Bearer ${ownerToken}` },
    body: {
      action: 'mark_corner_paid',
      cornerId: 'rolls-corner',
      simulateOrders: orders,
      simulateCorners: corners,
      simulatePricing: [],
      simulatePayouts: []
    }
  });
  await nodeAdminStoreHandler(payReq, payRes);
  assert.equal(payRes.statusCode, 200);
  assert.equal(payRes.data.payout.net_corner_share, 400);
  assert.equal(payRes.data.payout.software_fee, 100);
  assert.equal(payRes.data.payout.net_paid, 300);

  // Same-day second settlement: if Day 2 (#D2A) already paid a daily fee, #D2B on Day 2 owes ₹0 additional daily fee
  const sameDayOrders = [
    { ...orders[1], settled_corners: { 'rolls-corner': 'cpay_1' } },
    orders[2]
  ];
  const sameDayPayouts = [
    { id: 'cpay_1', corner_id: 'rolls-corner', period_end: day2Ms, software_fee: 50, net_paid: 50, paid_at: new Date(day2Ms).toISOString() }
  ];
  const fnOwnerToken = fnCreateAdminToken(3600000, 'owner', { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' });
  const cfPayRes = await cfAdminStoreHandler({
    request: new Request('https://saveraparadise.foodbliz.in/api/admin-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fnOwnerToken}` },
      body: JSON.stringify({
        action: 'mark_corner_paid',
        cornerId: 'rolls-corner',
        simulateOrders: sameDayOrders,
        simulateCorners: corners,
        simulatePricing: [],
        simulatePayouts: sameDayPayouts
      })
    }),
    env: { NODE_ENV: 'test', SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' }
  });
  assert.equal(cfPayRes.status, 200);
  const cfPayJson = await cfPayRes.json();
  assert.equal(cfPayJson.payout.software_fee, 0);
  assert.equal(cfPayJson.payout.net_paid, 100);

  // Admin & Owner UI explicitly reflect daily fee deducted from Corner share & commission kept intact
  const adminHtml = readProjectFile('admin.html');
  const ownerHtml = readProjectFile('owner.html');
  const ownerJs = readProjectFile('owner.js');
  assert.match(adminHtml, /Daily Software Fee \(₹ \/ Day\)/);
  assert.match(adminHtml, /never from Owner commission/);
  assert.match(ownerHtml, /daily fee never cuts commission/);
  assert.match(ownerJs, /Daily Software Fee \(₹\$\{dailyRate\}\/day/);
  assert.match(ownerJs, /Owner Commission \/ Cut Kept \(Untouched\)/);
  assert.match(ownerJs, /calculatedDailySoftwareFee/);
});
