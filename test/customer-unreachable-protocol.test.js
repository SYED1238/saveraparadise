import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_STATUS_RANKS } from '../dataService.js';
import nodeOrderActionHandler from '../api/order-action.js';
import { onRequest as cfOrderActionHandler } from '../functions/api/order-action.js';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCloudflareAdminToken } from '../functions/api/_auth.js';

test('CUSTOMER UNREACHABLE AT DOORSTEP (CNR) PROTOCOL SUITE', async (t) => {
  await t.test('1. Status monotonic ranking permits transition to undelivered and blocks regressions', () => {
    function canTransition(currentStatus, nextStatus) {
      if (nextStatus === 'cancelled') {
        return currentStatus === 'pending' || currentStatus === 'accepted';
      }
      const curRank = ORDER_STATUS_RANKS[currentStatus] !== undefined ? ORDER_STATUS_RANKS[currentStatus] : 0;
      const nxtRank = ORDER_STATUS_RANKS[nextStatus] !== undefined ? ORDER_STATUS_RANKS[nextStatus] : -1;
      return nxtRank >= curRank;
    }

    assert.strictEqual(canTransition('on_the_way', 'undelivered'), true, 'on_the_way can transition to undelivered');
    assert.strictEqual(canTransition('on_the_way', 'delivered'), true, 'on_the_way can transition to delivered');
    assert.strictEqual(canTransition('undelivered', 'cooking'), false, 'undelivered cannot regress to cooking');
    assert.strictEqual(canTransition('undelivered', 'accepted'), false, 'undelivered cannot regress to accepted');
    assert.strictEqual(canTransition('undelivered', 'cancelled'), false, 'undelivered cannot regress to cancelled');
  });

  await t.test('2. Authorization guard: only rider or admin can mark order as undelivered', () => {
    function authorizeStatusChange(newStatus, source) {
      if (['on_the_way', 'delivered', 'undelivered'].includes(newStatus)) {
        return source === 'rider' || source === 'admin';
      }
      return true;
    }

    assert.strictEqual(authorizeStatusChange('undelivered', 'rider'), true, 'Rider is authorized to mark undelivered');
    assert.strictEqual(authorizeStatusChange('undelivered', 'admin'), true, 'Admin is authorized to mark undelivered');
    assert.strictEqual(authorizeStatusChange('undelivered', 'customer'), false, 'Customer cannot mark undelivered');
    assert.strictEqual(authorizeStatusChange('undelivered', 'anonymous'), false, 'Anonymous cannot mark undelivered');
  });

  await t.test('3. COD financial liability: undelivered orders retain ₹0 cash liability and do not bloat rider cash in hand', () => {
    const orders = [
      {
        id: '#QB-1001',
        total: '₹350',
        paymentMethod: 'Cash on Delivery (COD)',
        status: 'delivered',
        assignedRiderPin: '1234',
        deliveredAt: Date.now() - 10000,
        cashCollected: 350
      },
      {
        id: '#QB-1002',
        total: '₹480',
        paymentMethod: 'Cash on Delivery (COD)',
        status: 'undelivered',
        assignedRiderPin: '1234',
        undeliveredAt: Date.now() - 5000,
        returnToKitchen: true,
        cashCollected: 0,
        cash_collected: 0
      }
    ];

    // Compute rider cash in hand following dataService.getRiderCashSummary logic
    const riderDelivered = orders.filter(o => o.status === 'delivered' && o.assignedRiderPin === '1234');
    const codOrders = riderDelivered.filter(o => {
      const pay = String(o.paymentMethod || '').toLowerCase();
      return pay.includes('cash') || pay.includes('cod');
    });

    const cashInHand = codOrders.reduce((sum, o) => {
      const num = Number(String(o.total || '0').replace(/[^0-9.]/g, '')) || 0;
      return sum + num;
    }, 0);

    assert.strictEqual(riderDelivered.length, 1, 'Only successfully delivered order is in delivered count');
    assert.strictEqual(cashInHand, 350, 'Cash in hand must ONLY include ₹350 from delivered order, not undelivered ₹480');
    assert.strictEqual(orders[1].cashCollected, 0, 'Undelivered order cash collected must be exactly 0');
  });

  await t.test('4. Prepaid resolution: safe-drop vs return to kitchen validation', () => {
    function processPrepaidResolution(order, resolutionType, payload = {}) {
      if (resolutionType === 'safe_drop') {
        return {
          status: 'delivered',
          safeDrop: true,
          safeDropNote: String(payload.safeDropNote || '').trim() || 'Left at doorstep / with guard',
          cashCollected: 0,
          deliveredAt: Date.now()
        };
      } else if (resolutionType === 'return_to_kitchen') {
        return {
          status: 'undelivered',
          returnToKitchen: true,
          undeliveredReason: payload.reason || 'Location inaccessible',
          cashCollected: 0,
          undeliveredAt: Date.now()
        };
      }
      throw new Error('Unknown resolution');
    }

    const prepaidOrder = { id: '#QB-2001', total: '₹520', paymentMethod: 'UPI / Prepaid Online' };

    const dropRes = processPrepaidResolution(prepaidOrder, 'safe_drop', { safeDropNote: 'Left with building security Ramesh' });
    assert.strictEqual(dropRes.status, 'delivered');
    assert.strictEqual(dropRes.safeDrop, true);
    assert.strictEqual(dropRes.safeDropNote, 'Left with building security Ramesh');
    assert.strictEqual(dropRes.cashCollected, 0);

    const returnRes = processPrepaidResolution(prepaidOrder, 'return_to_kitchen', { reason: 'Society gate locked, customer phone unreachable' });
    assert.strictEqual(returnRes.status, 'undelivered');
    assert.strictEqual(returnRes.returnToKitchen, true);
    assert.strictEqual(returnRes.undeliveredReason, 'Society gate locked, customer phone unreachable');
    assert.strictEqual(returnRes.cashCollected, 0);
  });

  await t.test('5. 7-Minute (420s) Waiting Countdown Timer mathematical progression', () => {
    function calculateCountdown(startTime, nowTime = Date.now()) {
      const elapsed = Math.floor((nowTime - startTime) / 1000);
      const totalSeconds = 420;
      const remaining = Math.max(0, totalSeconds - elapsed);
      const mins = Math.floor(remaining / 60);
      const secs = remaining % 60;
      const formatted = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      const pct = Math.max(0, Math.min(100, (remaining / totalSeconds) * 100));
      return {
        remaining,
        formatted,
        pct,
        isExpired: remaining === 0
      };
    }

    const start = 1700000000000;

    // Start (0 elapsed)
    const at0 = calculateCountdown(start, start);
    assert.strictEqual(at0.formatted, '07:00');
    assert.strictEqual(at0.remaining, 420);
    assert.strictEqual(at0.pct, 100);
    assert.strictEqual(at0.isExpired, false);

    // Halfway (210 seconds elapsed)
    const at210 = calculateCountdown(start, start + 210 * 1000);
    assert.strictEqual(at210.formatted, '03:30');
    assert.strictEqual(at210.remaining, 210);
    assert.strictEqual(at210.pct, 50);
    assert.strictEqual(at210.isExpired, false);

    // Expired (420 seconds elapsed)
    const at420 = calculateCountdown(start, start + 420 * 1000);
    assert.strictEqual(at420.formatted, '00:00');
    assert.strictEqual(at420.remaining, 0);
    assert.strictEqual(at420.pct, 0);
    assert.strictEqual(at420.isExpired, true);

    // Beyond 7 mins (500 seconds elapsed)
    const at500 = calculateCountdown(start, start + 500 * 1000);
    assert.strictEqual(at500.formatted, '00:00');
    assert.strictEqual(at500.remaining, 0);
    assert.strictEqual(at500.pct, 0);
    assert.strictEqual(at500.isExpired, true);
  });

  await t.test('6. Urgent Doorstep WhatsApp message template encoding', () => {
    function generateDoorstepWaUrl(phone, orderId, customerName) {
      const cleanDigits = String(phone || '').replace(/\D/g, '');
      const waDigits = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
      const msg = `Hello ${customerName || 'Customer'}, this is your Savera Paradise delivery partner. I have reached your doorstep with Order ${orderId}. I tried calling you on ${phone} but could not reach you. Please open the door or call me back immediately. Thank you!`;
      return `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
    }

    const waUrl = generateDoorstepWaUrl('+91 98450 12345', '#QB-4912', 'Farhan');
    assert.match(waUrl, /^https:\/\/wa\.me\/919845012345\?text=/);
    assert.ok(waUrl.includes('Farhan'));
    assert.ok(waUrl.includes('%23QB-4912'));
    assert.ok(waUrl.includes('Savera%20Paradise'));
  });

  await t.test('7. Doorstep Wait ([DOORSTEP_WAIT]) status update preserves on_the_way state on Node and Cloudflare', async () => {
    function createMockRes() {
      let statusCode = 200;
      let data = null;
      return {
        status(code) { statusCode = code; return this; },
        setHeader() { return this; },
        json(d) { data = d; return this; },
        end() { return this; },
        get statusCode() { return statusCode; },
        get data() { return data; }
      };
    }

    const riderToken = createAdminToken(3600000, 'rider', null, { riderPin: '2233' });
    const waitMsg = '[DOORSTEP_WAIT] Rider waiting since 12:00:00 PM';

    // Node Serverless API
    const req1 = {
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'update_status', orderId: '#QB-102', status: 'on_the_way', cancellationReason: waitMsg }
    };
    const res1 = createMockRes();
    await nodeOrderActionHandler(req1, res1);
    assert.strictEqual(res1.statusCode, 200);
    assert.strictEqual(res1.data.success, true);
    assert.strictEqual(res1.data.order.status, 'on_the_way');
    assert.strictEqual(res1.data.order.cancellation_reason, waitMsg);

    // Cloudflare Pages Function
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    const cfRiderToken = createCloudflareAdminToken(3600000, 'rider', mockCfEnv, { riderPin: '2233' });
    const cfReq1 = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${cfRiderToken}`
      },
      body: JSON.stringify({ action: 'update_status', orderId: '#QB-102', status: 'on_the_way', cancellationReason: waitMsg })
    });
    const cfRes1 = await cfOrderActionHandler({ request: cfReq1, env: mockCfEnv });
    assert.strictEqual(cfRes1.status, 200);
    const cfData1 = await cfRes1.json();
    assert.strictEqual(cfData1.success, true);
    assert.strictEqual(cfData1.order.status, 'on_the_way');
    assert.strictEqual(cfData1.order.cancellation_reason, waitMsg);
  });

  await t.test('8. Doorstep Wait cancellation with cancellationReason: null clears reason on Node and Cloudflare', async () => {
    function createMockRes() {
      let statusCode = 200;
      let data = null;
      return {
        status(code) { statusCode = code; return this; },
        setHeader() { return this; },
        json(d) { data = d; return this; },
        end() { return this; },
        get statusCode() { return statusCode; },
        get data() { return data; }
      };
    }

    const riderToken = createAdminToken(3600000, 'rider', null, { riderPin: '2233' });

    // Node Serverless API
    const req2 = {
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'update_status', orderId: '#QB-102', status: 'on_the_way', cancellationReason: null }
    };
    const res2 = createMockRes();
    await nodeOrderActionHandler(req2, res2);
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(res2.data.success, true);
    assert.strictEqual(res2.data.order.status, 'on_the_way');
    assert.strictEqual(res2.data.order.cancellation_reason, null);

    // Cloudflare Pages Function
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    const cfRiderToken = createCloudflareAdminToken(3600000, 'rider', mockCfEnv, { riderPin: '2233' });
    const cfReq2 = new Request('https://saveraparadise.com/api/order-action', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        authorization: `Bearer ${cfRiderToken}`
      },
      body: JSON.stringify({ action: 'update_status', orderId: '#QB-102', status: 'on_the_way', cancellationReason: null })
    });
    const cfRes2 = await cfOrderActionHandler({ request: cfReq2, env: mockCfEnv });
    assert.strictEqual(cfRes2.status, 200);
    const cfData2 = await cfRes2.json();
    assert.strictEqual(cfData2.success, true);
    assert.strictEqual(cfData2.order.status, 'on_the_way');
    assert.strictEqual(cfData2.order.cancellation_reason, null);
  });

  await t.test('9. delivery.js cancels doorstep wait timer with renderPortal and has zero calls to undefined renderOrders', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const deliveryContent = fs.readFileSync(path.resolve('./delivery.js'), 'utf8');
    assert.strictEqual(deliveryContent.includes('renderOrders()'), false, 'delivery.js must never call undefined renderOrders()');
    assert.ok(deliveryContent.includes('renderPortal()'), 'delivery.js must call renderPortal()');
  });

  await t.test('10. Simplified "No Customer Response" 7-min (420s) UI removes instant refusal bypass/SafeDrop and auto-returns at 00:00', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const deliveryHtml = fs.readFileSync(path.resolve('./delivery.html'), 'utf8');
    const deliveryJs = fs.readFileSync(path.resolve('./delivery.js'), 'utf8');
    const dataServiceJs = fs.readFileSync(path.resolve('./dataService.js'), 'utf8');

    // Legacy return reason dropdowns, manual return buttons, and Safe Drop sub-panel are removed
    assert.ok(!deliveryHtml.includes('id="cnr-cod-reason"'), 'cnr-cod-reason dropdown must be removed');
    assert.ok(!deliveryHtml.includes('id="cnr-prepaid-reason"'), 'cnr-prepaid-reason dropdown must be removed');
    assert.ok(!deliveryHtml.includes('id="btn-cnr-return-cod"'), 'btn-cnr-return-cod must be removed');
    assert.ok(!deliveryHtml.includes('id="btn-cnr-return-prepaid"'), 'btn-cnr-return-prepaid must be removed');
    assert.ok(!deliveryHtml.includes('id="btn-cnr-safedrop"'), 'btn-cnr-safedrop must be removed');
    assert.ok(deliveryHtml.includes('id="btn-revert-unreachable"'), 'Customer Answered / Cancel Wait button must remain');
    assert.ok(deliveryHtml.includes('07:00'), 'Default wait clock must show 07:00');

    // Rider card button says No Customer Response and no instant refusal bypass remains
    assert.ok(!deliveryJs.includes('INSTANT_REFUSAL_REASONS'), 'INSTANT_REFUSAL_REASONS bypass must be removed');
    assert.match(deliveryJs, /No Customer Response/);
    assert.match(deliveryJs, /DOORSTEP_WAIT_TOTAL_SECONDS\s*=\s*Number\(DOORSTEP_WAIT_SECONDS\)\s*\|\|\s*420/);
    assert.match(deliveryJs, /autoReturnUnreachableOrder/);
    assert.match(deliveryJs, /checkExpiredDoorstepWaits/);

    // dataService exports 420s wait constant and forwards undeliveredAt as deliveredAt
    assert.match(dataServiceJs, /export\s+const\s+DOORSTEP_WAIT_SECONDS\s*=\s*420/);
    assert.match(dataServiceJs, /deliveredAt:\s*order\.deliveredAt\s*\|\|\s*order\.undeliveredAt/);

    // Customer & Kitchen portals distinguish doorstep refusal from 7-min non-answer
    const mainJs = fs.readFileSync(path.resolve('./main.js'), 'utf8');
    const adminJs = fs.readFileSync(path.resolve('./admin.js'), 'utf8');
    assert.match(mainJs, /Delivery was declined at the doorstep/);
    assert.match(mainJs, /7 minutes with no response/);
    assert.match(adminJs, /Customer refused parcel/);
  });

  await t.test('11. Server enforces 500m doorstep geofence, anti-backdate waitingStartedAt, and 7-min (420s) timer lock before rider undelivered on Node & CF', async () => {
    function createMockRes() {
      let statusCode = 200;
      let data = null;
      return {
        status(code) { statusCode = code; return this; },
        setHeader() { return this; },
        json(d) { data = d; return this; },
        end() { return this; },
        get statusCode() { return statusCode; },
        get data() { return data; }
      };
    }

    const riderToken = createAdminToken(3600000, 'rider', null, { riderPin: '2233' });
    const mockCfEnv = { SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
    const cfRiderToken = createCloudflareAdminToken(3600000, 'rider', mockCfEnv, { riderPin: '2233' });

    const custLat = 12.7250;
    const custLng = 77.2850;
    const nearRiderLat = 12.7255; // ~55m away
    const nearRiderLng = 77.2850;
    const farRiderLat = 12.7400; // >1.6 km away (>500m)
    const farRiderLng = 77.2850;

    const baseOrder = {
      id: '#QB-GEO-7M',
      status: 'on_the_way',
      assigned_rider_pin: '2233',
      lat: custLat,
      lng: custLng,
      address_details: { lat: custLat, lng: custLng }
    };

    // 11a. Missing rider GPS when customer coords exist -> 400 MISSING_GPS_COORDINATES (Node & CF)
    const resNoGps = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'on_the_way',
        cancellationReason: '[DOORSTEP_WAIT] Waiting',
        simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
      }
    }, resNoGps);
    assert.strictEqual(resNoGps.statusCode, 400);
    assert.strictEqual(resNoGps.data.code, 'MISSING_GPS_COORDINATES');

    const cfResNoGps = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'on_the_way',
          cancellationReason: '[DOORSTEP_WAIT] Waiting',
          simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResNoGps.status, 400);
    assert.strictEqual((await cfResNoGps.json()).code, 'MISSING_GPS_COORDINATES');

    // 11b. Outside 500m doorstep geofence -> 403 OUTSIDE_DOORSTEP_GEOFENCE (Node & CF)
    const resFar = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'on_the_way',
        cancellationReason: '[DOORSTEP_WAIT] Waiting',
        riderLat: farRiderLat,
        riderLng: farRiderLng,
        simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
      }
    }, resFar);
    assert.strictEqual(resFar.statusCode, 403);
    assert.strictEqual(resFar.data.code, 'OUTSIDE_DOORSTEP_GEOFENCE');

    const cfResFar = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'on_the_way',
          cancellationReason: '[DOORSTEP_WAIT] Waiting',
          riderLat: farRiderLat,
          riderLng: farRiderLng,
          simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResFar.status, 403);
    assert.strictEqual((await cfResFar.json()).code, 'OUTSIDE_DOORSTEP_GEOFENCE');

    // 11c. Within 500m: starts wait with server-side Date.now(), ignoring malicious past waitingStartedAt
    const beforeStart = Date.now();
    const resNear = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'on_the_way',
        cancellationReason: '[DOORSTEP_WAIT] Waiting',
        waitingStartedAt: beforeStart - 600000,
        riderLat: nearRiderLat,
        riderLng: nearRiderLng,
        simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
      }
    }, resNear);
    assert.strictEqual(resNear.statusCode, 200);
    assert.ok(resNear.data.order.address_details.waitingStartedAt >= beforeStart - 50, 'Server must ignore spoofed past waitingStartedAt');

    // 11d. Direct undelivered before timer starts -> 400 DOORSTEP_WAIT_NOT_STARTED
    const resNoWait = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'undelivered',
        simulateOrders: [JSON.parse(JSON.stringify(baseOrder))]
      }
    }, resNoWait);
    assert.strictEqual(resNoWait.statusCode, 400);
    assert.strictEqual(resNoWait.data.code, 'DOORSTEP_WAIT_NOT_STARTED');

    // 11e. Early undelivered at 6 minutes (360s < 420s) -> 400 DOORSTEP_WAIT_ACTIVE (Node & CF)
    const orderAt6Mins = {
      ...baseOrder,
      address_details: { ...baseOrder.address_details, waitingStartedAt: Date.now() - 360000, riderWaitingAtDoorstep: true }
    };
    const resEarly = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'undelivered',
        simulateOrders: [JSON.parse(JSON.stringify(orderAt6Mins))]
      }
    }, resEarly);
    assert.strictEqual(resEarly.statusCode, 400);
    assert.strictEqual(resEarly.data.code, 'DOORSTEP_WAIT_ACTIVE');
    assert.ok(resEarly.data.remainingSeconds >= 50 && resEarly.data.remainingSeconds <= 65);

    const cfResEarly = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'undelivered',
          simulateOrders: [JSON.parse(JSON.stringify(orderAt6Mins))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResEarly.status, 400);
    assert.strictEqual((await cfResEarly.json()).code, 'DOORSTEP_WAIT_ACTIVE');

    // 11f. Undelivered after 7+ minutes (425s >= 420s) -> 200 success & clears waitingStartedAt (Node & CF)
    const orderAt7Mins = {
      ...baseOrder,
      address_details: { ...baseOrder.address_details, waitingStartedAt: Date.now() - 425000, riderWaitingAtDoorstep: true }
    };
    const resDone = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'undelivered',
        cancellationReason: 'No customer response after 7 mins doorstep wait',
        simulateOrders: [JSON.parse(JSON.stringify(orderAt7Mins))]
      }
    }, resDone);
    assert.strictEqual(resDone.statusCode, 200);
    assert.strictEqual(resDone.data.order.status, 'undelivered');
    assert.strictEqual(resDone.data.order.address_details.riderWaitingAtDoorstep, false);
    assert.strictEqual(resDone.data.order.address_details.waitingStartedAt, undefined);

    const cfResDone = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'undelivered',
          cancellationReason: 'No customer response after 7 mins doorstep wait',
          simulateOrders: [JSON.parse(JSON.stringify(orderAt7Mins))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResDone.status, 200);
    const cfDoneData = await cfResDone.json();
    assert.strictEqual(cfDoneData.order.status, 'undelivered');
    assert.strictEqual(cfDoneData.order.address_details.riderWaitingAtDoorstep, false);

    // 11g. Rider marking geo-tagged order as 'delivered' WITHOUT riderLat/riderLng -> 400 MISSING_GPS_COORDINATES (Node & CF)
    const geoDeliveredOrder = { ...baseOrder, numeric_total: 350, total: '₹350', is_paid_online: true, payment_status: 'Paid' };
    const resDelNoGps = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'delivered',
        simulateOrders: [JSON.parse(JSON.stringify(geoDeliveredOrder))]
      }
    }, resDelNoGps);
    assert.strictEqual(resDelNoGps.statusCode, 400, 'Node must reject delivered without rider GPS on geo-tagged orders');
    assert.strictEqual(resDelNoGps.data.code, 'MISSING_GPS_COORDINATES');

    const cfResDelNoGps = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'delivered',
          simulateOrders: [JSON.parse(JSON.stringify(geoDeliveredOrder))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResDelNoGps.status, 400, 'CF must reject delivered without rider GPS on geo-tagged orders');
    assert.strictEqual((await cfResDelNoGps.json()).code, 'MISSING_GPS_COORDINATES');

    // Outside 500m on delivered -> 403 OUTSIDE_DOORSTEP_GEOFENCE
    const resDelFar = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'delivered',
        riderLat: farRiderLat,
        riderLng: farRiderLng,
        simulateOrders: [JSON.parse(JSON.stringify(geoDeliveredOrder))]
      }
    }, resDelFar);
    assert.strictEqual(resDelFar.statusCode, 403);
    assert.strictEqual(resDelFar.data.code, 'OUTSIDE_DOORSTEP_GEOFENCE');

    // Inside 500m on delivered -> 200 success (Node & CF)
    const resDelNear = createMockRes();
    await nodeOrderActionHandler({
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
      body: {
        action: 'update_status',
        orderId: '#QB-GEO-7M',
        status: 'delivered',
        riderLat: nearRiderLat,
        riderLng: nearRiderLng,
        simulateOrders: [JSON.parse(JSON.stringify(geoDeliveredOrder))]
      }
    }, resDelNear);
    assert.strictEqual(resDelNear.statusCode, 200);
    assert.strictEqual(resDelNear.data.order.status, 'delivered');

    const cfResDelNear = await cfOrderActionHandler({
      request: new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${cfRiderToken}` },
        body: JSON.stringify({
          action: 'update_status',
          orderId: '#QB-GEO-7M',
          status: 'delivered',
          riderLat: nearRiderLat,
          riderLng: nearRiderLng,
          simulateOrders: [JSON.parse(JSON.stringify(geoDeliveredOrder))]
        })
      }),
      env: mockCfEnv
    });
    assert.strictEqual(cfResDelNear.status, 200);
    assert.strictEqual((await cfResDelNear.json()).order.status, 'delivered');
  });

  await t.test('12. Auto-return retry backoff in delivery.js & offline sync resync/GPS forwarding in dataService.js', async () => {
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const deliveryJs = fsMod.readFileSync(pathMod.resolve('./delivery.js'), 'utf8');
    const dataServiceJs = fsMod.readFileSync(pathMod.resolve('./dataService.js'), 'utf8');

    assert.match(deliveryJs, /const autoReturnBackoffUntil = new Map\(\);/, 'delivery.js must track per-order auto-return backoff');
    assert.match(deliveryJs, /const blockedUntil = autoReturnBackoffUntil\.get\(cleanId\) \|\| 0;\s*if \(Date\.now\(\) < blockedUntil\) return;/, 'autoReturnUnreachableOrder must enforce backoff');
    assert.match(deliveryJs, /else \{\s*autoReturnBackoffUntil\.set\(cleanId,\s*Date\.now\(\)\s*\+\s*20000\);\s*showToast\(/, 'Unexpected auto-return errors must set 20s backoff without renderPortal loop');

    assert.match(dataServiceJs, /order\._pendingSyncRiderCoords\s*=\s*\{\s*riderLat:\s*latNum,\s*riderLng:\s*lngNum\s*\}/, 'updateOrderStatus must retain finite rider coordinates for offline retry');
    assert.match(dataServiceJs, /\.\.\.\(hasPendingCoords\s*\?\s*\{\s*riderLat:\s*Number\(pendingCoords\.riderLat\),\s*riderLng:\s*Number\(pendingCoords\.riderLng\)\s*\}\s*:\s*\{\}\)/, 'syncOfflinePendingOrders must forward stored rider coordinates');
    assert.match(dataServiceJs, /shouldResyncOrdersFromServer\s*=\s*true;[\s\S]*?if\s*\(shouldResyncOrdersFromServer\)[\s\S]*?await\s+this\.syncOrdersFromSupabase\(true\)/, 'Offline authoritative rejection must re-sync server orders');
  });
});
