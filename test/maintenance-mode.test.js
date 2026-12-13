import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAINTENANCE_WINDOW as NODE_MAINT_WINDOW,
  getMaintenanceState as getNodeMaintenanceState
} from '../api/_maintenance.js';
import {
  MAINTENANCE_WINDOW as CF_MAINT_WINDOW,
  getMaintenanceState as getCfMaintenanceState
} from '../functions/api/_maintenance.js';
import nodeCheckoutHandler from '../api/checkout.js';
import { onRequest as cfCheckoutHandler } from '../functions/api/checkout.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import nodeCashfreeCreateHandler from '../api/cashfree-create-order.js';
import { onRequest as cfCashfreeCreateHandler } from '../functions/api/cashfree-create-order.js';
import { signPayload, createAdminToken } from '../api/_auth.js';
import { signPayload as signCfPayload } from '../functions/api/_auth.js';
import { dataService } from '../dataService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');

function createMockReqRes({ method = 'POST', url = '/api/checkout', headers = {}, body = null } = {}) {
  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};
  const req = { method, url, headers: { 'content-type': 'application/json', ...headers }, body };
  const res = {
    status(code) { statusCode = code; return this; },
    setHeader(key, val) { responseHeaders[key] = val; return this; },
    json(data) { responseData = data; return this; },
    end() { return this; },
    get statusCode() { return statusCode; },
    get data() { return responseData; }
  };
  return { req, res };
}

describe('MAINTENANCE WINDOW & AUTO-EXPIRY SUITE (TILL 12:30 PM IST)', () => {
  it('1. Shared maintenance helpers evaluate 10:30 AM - 12:30 PM IST Dec 13, 2026 accurately and match across api/ and functions/api/', () => {
    assert.deepEqual(NODE_MAINT_WINDOW, CF_MAINT_WINDOW);
    assert.equal(NODE_MAINT_WINDOW.untilIso, '2026-12-13T12:30:00+05:30');
    assert.equal(NODE_MAINT_WINDOW.startMs, Date.parse('2026-12-13T10:30:00+05:30'));
    assert.equal(NODE_MAINT_WINDOW.untilMs, Date.parse('2026-12-13T12:30:00+05:30'));

    const beforeStart = new Date('2026-12-13T10:29:59+05:30');
    const atStart = new Date('2026-12-13T10:30:00+05:30');
    const midWindow = new Date('2026-12-13T11:15:30+05:30');
    const oneSecLeft = new Date('2026-12-13T12:29:59+05:30');
    const atEnd = new Date('2026-12-13T12:30:00+05:30');
    const afterEnd = new Date('2026-12-13T14:00:00+05:30');

    assert.equal(getNodeMaintenanceState(beforeStart).active, false);
    assert.equal(getCfMaintenanceState(beforeStart).active, false);

    const startState = getNodeMaintenanceState(atStart);
    assert.equal(startState.active, true);
    assert.equal(startState.clockStr, '02:00:00');
    assert.equal(getCfMaintenanceState(atStart).active, true);

    const midState = getNodeMaintenanceState(midWindow);
    assert.equal(midState.active, true);
    assert.equal(midState.clockStr, '01:14:30');
    assert.equal(midState.humanStr, '1h 14m 30s');
    assert.equal(getCfMaintenanceState(midWindow).clockStr, '01:14:30');

    const lastSecState = getNodeMaintenanceState(oneSecLeft);
    assert.equal(lastSecState.active, true);
    assert.equal(lastSecState.remainingSeconds, 1);
    assert.equal(lastSecState.clockStr, '00:01');

    assert.equal(getNodeMaintenanceState(atEnd).active, false);
    assert.equal(getCfMaintenanceState(atEnd).active, false);
    assert.equal(getNodeMaintenanceState(afterEnd).active, false);
    assert.equal(getCfMaintenanceState(afterEnd).active, false);
  });

  it('2. dataService.isStoreOpen and dataService.isUnderMaintenance block during maintenance and auto-reopen at 12:30 PM IST', () => {
    const prevSettings = dataService.getSettings();
    try {
      dataService.saveSettings({
        ...prevSettings,
        storeOpen: true,
        openTime: '10:00 AM',
        closeTime: '11:30 PM'
      });

      const duringMaint = new Date('2026-12-13T11:00:00+05:30');
      const atReopen = new Date('2026-12-13T12:30:00+05:30');

      assert.equal(dataService.isUnderMaintenance(duringMaint), true);
      assert.equal(dataService.isStoreOpen(duringMaint), false);

      assert.equal(dataService.isUnderMaintenance(atReopen), false);
      assert.equal(dataService.isStoreOpen(atReopen), true);
    } finally {
      dataService.saveSettings(prevSettings);
    }
  });

  it('3. Dual-API /api/checkout blocks orders during maintenance and permits checkout at 12:30 PM IST', async () => {
    const duringMs = Date.parse('2026-12-13T11:10:00+05:30');
    const reopenMs = Date.parse('2026-12-13T12:30:00+05:30');
    const basePayload = {
      items: [{ id: '1', name: 'Chicken Biryani', price: 250, quantity: 1 }],
      catalogDishes: [{ id: '1', name: 'Chicken Biryani', price: 250, inStock: true }],
      __testEnforceMaintenance: true
    };

    // Blocked at 11:10 AM IST (Node + CF)
    const nodeBlocked = createMockReqRes({ body: { ...basePayload, __testNowMs: duringMs } });
    await nodeCheckoutHandler(nodeBlocked.req, nodeBlocked.res);
    assert.equal(nodeBlocked.res.statusCode, 400);
    assert.equal(nodeBlocked.res.data.maintenanceMode, true);
    assert.match(nodeBlocked.res.data.message, /under maintenance/i);
    assert.match(nodeBlocked.res.data.message, /12:30 PM/i);

    const cfBlockedRes = await cfCheckoutHandler({
      request: new Request('https://saveraparadise.com/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...basePayload, __testNowMs: duringMs })
      }),
      env: {}
    });
    assert.equal(cfBlockedRes.status, 400);
    const cfBlockedJson = await cfBlockedRes.json();
    assert.equal(cfBlockedJson.maintenanceMode, true);
    assert.match(cfBlockedJson.message, /12:30 PM/i);

    // Allowed at 12:30 PM IST (Node + CF)
    const nodeOpen = createMockReqRes({ body: { ...basePayload, __testNowMs: reopenMs } });
    await nodeCheckoutHandler(nodeOpen.req, nodeOpen.res);
    assert.equal(nodeOpen.res.statusCode, 200);
    assert.equal(nodeOpen.res.data.verified, true);

    const cfOpenRes = await cfCheckoutHandler({
      request: new Request('https://saveraparadise.com/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...basePayload, __testNowMs: reopenMs })
      }),
      env: {}
    });
    assert.equal(cfOpenRes.status, 200);
    const cfOpenJson = await cfOpenRes.json();
    assert.equal(cfOpenJson.verified, true);
  });

  it('4. Dual-API /api/order-action create_order and /api/cashfree-create-order block customer orders during maintenance', async () => {
    const duringMs = Date.parse('2026-12-13T11:20:00+05:30');
    const reopenMs = Date.parse('2026-12-13T12:30:00+05:30');
    const mockEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };

    const nodeToken = signPayload({
      numericTotal: 250,
      total: '₹250',
      items: [{ id: '1', name: 'Chicken Biryani', price: 250, quantity: 1 }],
      verifiedAt: Date.now()
    });
    const cfToken = signCfPayload({
      numericTotal: 250,
      total: '₹250',
      items: [{ id: '1', name: 'Chicken Biryani', price: 250, quantity: 1 }],
      verifiedAt: Date.now()
    }, mockEnv);

    // Node create_order blocked during maintenance
    const nodeOrdBlocked = createMockReqRes({
      url: '/api/order-action',
      body: {
        action: 'create_order',
        checkoutToken: nodeToken,
        order: { id: '#QB-MAINT-1', items: [{ name: 'Chicken Biryani', price: 250, quantity: 1 }], total: '₹250' },
        __testEnforceMaintenance: true,
        __testNowMs: duringMs
      }
    });
    await nodeOrderActionHandler(nodeOrdBlocked.req, nodeOrdBlocked.res);
    assert.equal(nodeOrdBlocked.res.statusCode, 400);
    assert.equal(nodeOrdBlocked.res.data.maintenanceMode, true);

    // CF create_order blocked during maintenance
    const cfOrdBlocked = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_order',
          checkoutToken: cfToken,
          order: { id: '#QB-MAINT-2', items: [{ name: 'Chicken Biryani', price: 250, quantity: 1 }], total: '₹250' },
          __testEnforceMaintenance: true,
          __testNowMs: duringMs
        })
      }),
      env: mockEnv
    });
    assert.equal(cfOrdBlocked.status, 400);
    assert.equal((await cfOrdBlocked.json()).maintenanceMode, true);

    // Staff create_order remains allowed even during maintenance
    const adminToken = createAdminToken(3600000, 'admin');
    const staffOrd = createMockReqRes({
      url: '/api/order-action',
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'create_order',
        order: { id: '#QB-STAFF-MAINT-1', items: [{ name: 'Chicken Biryani', price: 250, quantity: 1 }], total: '₹250' },
        __testEnforceMaintenance: true,
        __testNowMs: duringMs
      }
    });
    await nodeOrderActionHandler(staffOrd.req, staffOrd.res);
    assert.equal(staffOrd.res.statusCode, 200);

    // Cashfree PG order creation blocked during maintenance and allowed at 12:30 PM IST
    const nodePgBlocked = createMockReqRes({
      url: '/api/cashfree-create-order',
      body: {
        orderId: 'QB-PG-1',
        checkoutToken: nodeToken,
        customerPhone: '9876543210',
        __testEnforceMaintenance: true,
        __testNowMs: duringMs
      }
    });
    await nodeCashfreeCreateHandler(nodePgBlocked.req, nodePgBlocked.res);
    assert.equal(nodePgBlocked.res.statusCode, 400);
    assert.equal(nodePgBlocked.res.data.maintenanceMode, true);

    const cfPgBlocked = await cfCashfreeCreateHandler({
      request: new Request('https://saveraparadise.com/api/cashfree-create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'QB-PG-2',
          checkoutToken: cfToken,
          customerPhone: '9876543210',
          __testEnforceMaintenance: true,
          __testNowMs: duringMs
        })
      }),
      env: mockEnv
    });
    assert.equal(cfPgBlocked.status, 400);
    assert.equal((await cfPgBlocked.json()).maintenanceMode, true);

    const cfPgReopen = await cfCashfreeCreateHandler({
      request: new Request('https://saveraparadise.com/api/cashfree-create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'QB-PG-3',
          checkoutToken: cfToken,
          customerPhone: '9876543210',
          __testEnforceMaintenance: true,
          __testNowMs: reopenMs
        })
      }),
      env: mockEnv
    });
    assert.equal(cfPgReopen.status, 200);
  });

  it('5. Home page HTML, CSS, and main.js wire maintenance banner, hero showcase, menu strip, and checkout guards', () => {
    const indexHtml = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
    const styleCss = fs.readFileSync(path.join(appRoot, 'style.css'), 'utf8');
    const mainJs = fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8');

    assert.match(indexHtml, /id="store-maintenance-banner"/);
    assert.match(indexHtml, /We are under maintenance/i);
    assert.match(indexHtml, /do not order till 12:30 PM/i);
    assert.match(indexHtml, /savera-maintenance-active/);
    assert.match(indexHtml, /Date\.UTC\(2026,\s*11,\s*13,\s*7,\s*0,\s*0\)/);

    assert.match(styleCss, /\.store-maintenance-banner\s*\{/);
    assert.match(styleCss, /html\.savera-maintenance-active\s+\.store-maintenance-banner\s*\{/);

    assert.match(mainJs, /storeMaintenanceBanner/);
    assert.match(mainJs, /closedMode:\s*'maintenance'/);
    assert.match(mainJs, /isUnderMaintenance/);
    assert.match(mainJs, /Do Not Order Till/);
  });
});
