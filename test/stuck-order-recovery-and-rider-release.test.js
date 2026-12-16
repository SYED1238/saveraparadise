import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'crypto';
import orderActionHandler from '../api/order-action.js';
import { onRequest as cloudflareOrderAction } from '../functions/api/order-action.js';
import { createAdminToken } from '../api/_auth.js';
import { createAdminToken as createCfAdminToken } from '../functions/api/_auth.js';

function createMockReqRes({ method = 'POST', body = {}, headers = {}, query = {} }) {
  const req = {
    method,
    body,
    query,
    headers: {
      'content-type': 'application/json',
      ...headers
    }
  };

  let statusCode = 200;
  let responseData = null;
  const resHeaders = {};

  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    setHeader(key, val) {
      resHeaders[key.toLowerCase()] = val;
      return res;
    },
    json(data) {
      responseData = data;
      return res;
    },
    send(data) {
      responseData = data;
      return res;
    },
    end() {
      return res;
    },
    _getStatusCode: () => statusCode,
    _getData: () => responseData,
    _getHeaders: () => resHeaders
  };

  return { req, res };
}

test('STUCK ORDER RECOVERY, RIDER RELEASE FLOW & TRAP PREVENTION SUITE', async (t) => {
  const riderToken = createAdminToken(3600000, 'rider', { riderPin: '2233', name: 'Zaid Khan' });
  const otherRiderToken = createAdminToken(3600000, 'rider', { riderPin: '4422', name: 'Tanveer Ahmed' });
  const adminToken = createAdminToken(3600000, 'admin', { username: 'kitchen_manager' });
  const ownerToken = createAdminToken(3600000, 'owner', { username: 'restaurant_owner' });

  await t.test('1. release_rider Endpoint Security & Functionality', async () => {
    // 1a. Rejects unauthenticated request
    const { req: req1, res: res1 } = createMockReqRes({
      body: { action: 'release_rider', orderId: '#QB-101' }
    });
    await orderActionHandler(req1, res1);
    assert.equal(res1._getStatusCode(), 401, 'Unauthenticated release_rider must return 401');

    // 1b. Rejects rider role (only kitchen staff/owner can unassign)
    const { req: req2, res: res2 } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'release_rider', orderId: '#QB-101' }
    });
    await orderActionHandler(req2, res2);
    assert.equal(res2._getStatusCode(), 401, 'Rider token cannot call release_rider');

    // 1c. Successfully releases rider from ready_for_pickup order
    const simulateOrders = [
      {
        id: '#QB-101',
        status: 'ready_for_pickup',
        assigned_rider_pin: '2233',
        assigned_rider_name: 'Zaid Khan',
        assigned_rider_phone: '+91 98451 22334',
        assigned_rider_vehicle: 'Bike',
        rider_assigned_at: Date.now() - 600000,
        address_details: {
          address: 'Test Address Ramanagara',
          riderPickupStage: 'going_to_restaurant',
          riderAssignedAt: Date.now() - 600000
        }
      }
    ];

    const { req: req3, res: res3 } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'release_rider', orderId: '#QB-101', simulateOrders }
    });
    await orderActionHandler(req3, res3);
    assert.equal(res3._getStatusCode(), 200, 'Staff can successfully release rider');
    const orderData = res3._getData()?.order;
    assert.equal(orderData.assigned_rider_pin, null, 'assigned_rider_pin must be cleared to null');
    assert.equal(orderData.assigned_rider_name, null, 'assigned_rider_name must be cleared to null');
    assert.equal(orderData.rider_assigned_at, null, 'rider_assigned_at must be cleared to null');
    assert.equal(orderData.address_details?.riderPickupStage, undefined, 'riderPickupStage must be deleted');
    assert.equal(orderData.address_details?.riderAssignedAt, undefined, 'riderAssignedAt must be deleted');
    assert.equal(orderData.address_details?.address, 'Test Address Ramanagara', 'Customer address must be preserved');

    // 1d. Rejects releasing rider if order is already out for delivery (on_the_way)
    const onTheWayOrders = [
      { id: '#QB-102', status: 'on_the_way', assigned_rider_pin: '2233' }
    ];
    const { req: req4, res: res4 } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'release_rider', orderId: '#QB-102', simulateOrders: onTheWayOrders }
    });
    await orderActionHandler(req4, res4);
    assert.equal(res4._getStatusCode(), 409, 'Cannot release rider if order is already out for delivery');
  });

  await t.test('2. rider_drop_order Endpoint Security & Functionality', async () => {
    // 2a. Rejects unauthenticated
    const { req: req1, res: res1 } = createMockReqRes({
      body: { action: 'rider_drop_order', orderId: '#QB-101' }
    });
    await orderActionHandler(req1, res1);
    assert.equal(res1._getStatusCode(), 401, 'Unauthenticated rider_drop_order must return 401');

    // 2b. Rejects admin role (must be rider)
    const { req: req2, res: res2 } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: { action: 'rider_drop_order', orderId: '#QB-101' }
    });
    await orderActionHandler(req2, res2);
    assert.equal(res2._getStatusCode(), 401, 'Staff session cannot call rider_drop_order');

    // 2c. Rejects if not assigned to this rider
    const simulateOrders = [
      {
        id: '#QB-101',
        status: 'ready_for_pickup',
        assigned_rider_pin: '4422',
        address_details: { riderPickupStage: 'going_to_restaurant', riderAssignedAt: Date.now() }
      }
    ];
    const { req: req3, res: res3 } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` }, // PIN is 2233, but order assigned to 4422
      body: { action: 'rider_drop_order', orderId: '#QB-101', simulateOrders }
    });
    await orderActionHandler(req3, res3);
    assert.equal(res3._getStatusCode(), 403, 'Rider cannot drop order assigned to a different rider');

    // 2d. Successfully drops order and records in dropped_rider_pins
    const assignedToZaid = [
      {
        id: '#QB-101',
        status: 'ready_for_pickup',
        assigned_rider_pin: '2233',
        assigned_rider_name: 'Zaid Khan',
        rider_assigned_at: Date.now(),
        address_details: { address: 'Main Street', riderPickupStage: 'going_to_restaurant', riderAssignedAt: Date.now() }
      }
    ];
    const { req: req4, res: res4 } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'rider_drop_order', orderId: '#QB-101', reason: 'Flat tyre', simulateOrders: assignedToZaid }
    });
    await orderActionHandler(req4, res4);
    assert.equal(res4._getStatusCode(), 200, 'Assigned rider can voluntarily drop order');
    const droppedOrder = res4._getData()?.order;
    assert.equal(droppedOrder.assigned_rider_pin, null, 'Rider PIN must be unassigned');
    assert.equal(droppedOrder.rider_assigned_at, null, 'rider_assigned_at must be cleared');
    assert.equal(droppedOrder.address_details?.riderPickupStage, undefined, 'riderPickupStage must be deleted');
    assert.ok(Array.isArray(droppedOrder.dropped_rider_pins), 'dropped_rider_pins must be an array');
    assert.equal(droppedOrder.dropped_rider_pins.length, 1, 'dropped entry must be recorded');
    assert.equal(droppedOrder.dropped_rider_pins[0].pin, '2233');
    assert.equal(droppedOrder.dropped_rider_pins[0].reason, 'Flat tyre');
  });

  await t.test('3. Staff Cancellation of ready_for_pickup Orders (Trap 1 & Trap 2 Checks)', async () => {
    // 3a. Customer cannot cancel ready_for_pickup
    const readyOrders = [
      {
        id: '#QB-101',
        status: 'ready_for_pickup',
        tracking_token: 'secret-tok-101',
        created_at: new Date(Date.now() - 30000).toISOString(),
        total: '₹350'
      }
    ];
    const { req: req1, res: res1 } = createMockReqRes({
      body: { action: 'cancel_order', orderId: '#QB-101', trackingToken: 'secret-tok-101', simulateOrders: readyOrders }
    });
    await orderActionHandler(req1, res1);
    assert.equal(res1._getStatusCode(), 400, 'Customer cannot cancel order once preparation has begun (ready_for_pickup)');

    // 3b. Staff CAN cancel ready_for_pickup when cancellation reason is supplied
    const { req: req2, res: res2 } = createMockReqRes({
      headers: { authorization: `Bearer ${adminToken}` },
      body: {
        action: 'cancel_order',
        orderId: '#QB-101',
        reason: 'Rider No-Show: food cold on shelf',
        simulateOrders: [
          {
            id: '#QB-101',
            status: 'ready_for_pickup',
            assigned_rider_pin: '2233',
            assigned_rider_name: 'Zaid Khan',
            address_details: {
              riderPickupStage: 'going_to_restaurant',
              riderAssignedAt: Date.now() - 900000
            }
          }
        ]
      }
    });
    await orderActionHandler(req2, res2);
    assert.equal(res2._getStatusCode(), 200, 'Staff can cancel ready_for_pickup with reason');
    const cancelledOrder = res2._getData()?.order;
    assert.equal(cancelledOrder.status, 'cancelled');
    assert.equal(cancelledOrder.assigned_rider_pin, null, 'Assigned rider must be cleared on cancellation');
    assert.equal(cancelledOrder.address_details?.riderPickupStage, undefined, 'riderPickupStage must be cleared');
    assert.equal(cancelledOrder.cancellation_reason, 'Rider No-Show: food cold on shelf');
  });

  await t.test('4. No Auto-Release Invariant (kitchen_poll & Migration 34)', () => {
    // Inspect api/order-action.js, functions/api/order-action.js, and migration 34 to ensure assigned riders are never auto-released
    const apiCode = fs.readFileSync(path.join(process.cwd(), 'api', 'order-action.js'), 'utf8');
    const fnCode = fs.readFileSync(path.join(process.cwd(), 'functions', 'api', 'order-action.js'), 'utf8');
    const mig34Sql = fs.readFileSync(path.join(process.cwd(), 'supabase_migration_34_no_auto_release_rider.sql'), 'utf8');
    const rollback34Sql = fs.readFileSync(path.join(process.cwd(), 'supabase_rollback_34_no_auto_release_rider.sql'), 'utf8');

    for (const code of [apiCode, fnCode]) {
      assert.doesNotMatch(code, /\.in\('id',\s*expiredOrderIds\)/, 'Must never batch update address_details across multiple rows using .in(expiredOrderIds)');
      assert.doesNotMatch(code, /RIDER_PICKUP_TIMEOUT_MS|expiredOrders\s*=/, 'kitchen_poll must never auto-release assigned riders on a timeout');
    }
    assert.doesNotMatch(mig34Sql, /900000/, 'Migration 34 RPC must not include 900000ms auto-takeover timeout');
    assert.match(mig34Sql, /rider_assign_or_claim_order/, 'Migration 34 must update rider_assign_or_claim_order');
    assert.match(rollback34Sql, /900000/, 'Rollback 34 must restore previous RPC cleanly');
  });

  await t.test('5. dataService Explicit-Null Merge Bug (Trap 4 & Ghost Rider Resurrection)', async () => {
    const dataServiceCode = fs.readFileSync(path.join(process.cwd(), 'dataService.js'), 'utf8');
    // Ensure all 3 sync merge points check hasOwnProperty so explicit null is not overwritten by local value
    const nullMergeOccurrences = (dataServiceCode.match(/Object\.prototype\.hasOwnProperty\.call\(remote,\s*'assigned_rider_pin'\)/g) || []).length;
    assert.ok(nullMergeOccurrences >= 2, 'dataService.js must check hasOwnProperty for assigned_rider_pin across sync merge sites');
    assert.ok(dataServiceCode.includes('releaseRiderFromOrder'), 'dataService must expose releaseRiderFromOrder');
    assert.ok(dataServiceCode.includes('dropAssignedOrder'), 'dataService must expose dropAssignedOrder');
  });

  await t.test('6. UI & Modal Parity Across Portals', () => {
    const adminHtml = fs.readFileSync(path.join(process.cwd(), 'admin.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(process.cwd(), 'admin.js'), 'utf8');
    const deliveryHtml = fs.readFileSync(path.join(process.cwd(), 'delivery.html'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(process.cwd(), 'delivery.js'), 'utf8');
    const ownerHtml = fs.readFileSync(path.join(process.cwd(), 'owner.html'), 'utf8');
    const ownerJs = fs.readFileSync(path.join(process.cwd(), 'owner.js'), 'utf8');

    // Admin Portal
    assert.ok(adminHtml.includes('id="stale-shift-orders-banner"'), 'admin.html must have #stale-shift-orders-banner');
    assert.ok(adminHtml.includes('data-reason="Rider No-Show"'), 'admin.html cancel modal must have Rider No-Show pill');
    assert.ok(adminHtml.includes('data-reason="Kitchen Closing"'), 'admin.html cancel modal must have Kitchen Closing pill');
    assert.ok(adminHtml.includes('id="cancel-prepaid-warning"'), 'admin.html cancel modal must have #cancel-prepaid-warning');
    assert.ok(adminHtml.includes('id="cancel-prepaid-confirm-check"'), 'admin.html cancel modal must have #cancel-prepaid-confirm-check');
    assert.ok(adminJs.includes('btn-release-rider'), 'admin.js must wire btn-release-rider');
    assert.ok(adminJs.includes('releaseRiderFromOrder'), 'admin.js must call releaseRiderFromOrder');

    // Delivery Portal
    assert.ok(deliveryHtml.includes('id="modal-rider-drop-backdrop"'), 'delivery.html must have #modal-rider-drop-backdrop');
    assert.ok(deliveryHtml.includes('id="btn-confirm-rider-drop"'), 'delivery.html must have #btn-confirm-rider-drop');
    assert.ok(deliveryJs.includes('btn-rider-drop-order'), 'delivery.js must render .btn-rider-drop-order in Stage 1');
    assert.ok(deliveryJs.includes('openRiderDropModal'), 'delivery.js must wire openRiderDropModal');
    assert.ok(deliveryJs.includes('dropAssignedOrder'), 'delivery.js must call dropAssignedOrder');

    // Owner Portal
    assert.ok(ownerHtml.includes('id="owner-stale-alert-banner"'), 'owner.html must have #owner-stale-alert-banner');
    assert.ok(ownerJs.includes('owner-stale-alert-banner'), 'owner.js must wire #owner-stale-alert-banner');
  });

  await t.test('7. Edge-Case Guards: SQL Timestamp Null Safety & Portal Stale Banner Dynamic Re-binding', () => {
    const migrationSql = fs.readFileSync(path.join(process.cwd(), 'supabase_migration_15_stuck_order_recovery_and_rider_release.sql'), 'utf8');
    const ownerJs = fs.readFileSync(path.join(process.cwd(), 'owner.js'), 'utf8');
    const adminJs = fs.readFileSync(path.join(process.cwd(), 'admin.js'), 'utf8');

    // 7a. SQL RPC must check v_assigned_at > 0 before timeout comparison to prevent instant takeover on null timestamps
    assert.match(
      migrationSql,
      /v_assigned_at\s*>\s*0\s*AND\s*\(v_now_ms\s*-\s*v_assigned_at\)\s*>\s*900000/,
      'rider_assign_or_claim_order in SQL migration must guard v_assigned_at > 0 before checking 900000 ms timeout'
    );

    // 7b. Owner portal must include on_the_way in stale shift order audit
    assert.match(
      ownerJs,
      /isUnresolved\s*=\s*\[[^\]]*'on_the_way'[^\]]*\]\.includes\(s\)/,
      'owner.js must include on_the_way in isUnresolved filter'
    );

    // 7c. Owner portal must dynamically update dataset.firstStaleId on btnOwnerFilterStale
    assert.ok(
      ownerJs.includes('btnOwnerFilterStale.dataset.firstStaleId ='),
      'owner.js must update btnOwnerFilterStale.dataset.firstStaleId to avoid stale click closure'
    );

    // 7d. Admin portal must dynamically update dataset.firstStaleId on btnStaleFilter
    assert.ok(
      adminJs.includes('btnStaleFilter.dataset.firstStaleId ='),
      'admin.js must update btnStaleFilter.dataset.firstStaleId to avoid stale click closure'
    );
  });

  await t.test('8. Stage-2 Release Order (on_the_way -> ready_for_pickup) Dual-API Parity, Zero Payout & Migration 32', async () => {
    const pickedUpOrder = {
      id: '#QB-STAGE2-REL',
      status: 'on_the_way',
      step_index: 3,
      status_label: 'Rider is on the Way Towards You',
      assigned_rider_pin: '2233',
      assigned_rider_name: 'Zaid Khan',
      assigned_rider_phone: '+91 98451 22334',
      assigned_rider_vehicle: 'Bike',
      rider_assigned_at: Date.now() - 120000,
      cancellation_reason: '[DOORSTEP_WAIT] Waiting at doorstep',
      address_details: {
        address: 'Main Street',
        distanceKm: 1.5,
        riderPickupStage: 'picked_up',
        riderAssignedAt: Date.now() - 120000,
        pickedUpAt: Date.now() - 60000,
        waitingStartedAt: Date.now() - 30000,
        riderWaitingAtDoorstep: true
      }
    };

    // 8a. Rejects unauthenticated or wrong rider on Stage-2 order
    const { req: unauthReq, res: unauthRes } = createMockReqRes({
      headers: { authorization: `Bearer ${otherRiderToken}` },
      body: { action: 'rider_drop_order', orderId: '#QB-STAGE2-REL', simulateOrders: [structuredClone(pickedUpOrder)] }
    });
    await orderActionHandler(unauthReq, unauthRes);
    assert.equal(unauthRes._getStatusCode(), 403, 'Different rider cannot release an active on_the_way order');

    // 8b. Node API releases picked-up (on_the_way) order back to ready_for_pickup with cleared rider state
    const nodeSim = [structuredClone(pickedUpOrder)];
    const { req: nodeReq, res: nodeRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'rider_drop_order', orderId: '#QB-STAGE2-REL', reason: 'Vehicle issue / Puncture', simulateOrders: nodeSim }
    });
    await orderActionHandler(nodeReq, nodeRes);
    assert.equal(nodeRes._getStatusCode(), 200, 'Assigned rider can release Stage-2 on_the_way order back to pool');
    const releasedNode = nodeRes._getData()?.order;
    assert.equal(releasedNode.status, 'ready_for_pickup');
    assert.equal(releasedNode.step_index, 2);
    assert.equal(releasedNode.status_label, 'Ready to Dispatch');
    assert.equal(releasedNode.assigned_rider_pin, null);
    assert.equal(releasedNode.assigned_rider_name, null);
    assert.equal(releasedNode.rider_assigned_at, null);
    assert.equal(releasedNode.cancellation_reason, null);
    assert.equal(releasedNode.address_details?.riderPickupStage, undefined);
    assert.equal(releasedNode.address_details?.pickedUpAt, undefined);
    assert.equal(releasedNode.address_details?.waitingStartedAt, undefined);
    assert.equal(releasedNode.address_details?.riderWaitingAtDoorstep, false);
    assert.equal(releasedNode.address_details?.lastReleasedFromStatus, 'on_the_way');
    assert.equal(releasedNode.address_details?.bagReturnRequired, true, 'Stage-2 release from on_the_way must flag bagReturnRequired for kitchen verification');
    assert.equal(releasedNode.address_details?.releasedAfterPickupBy, '2233');
    assert.ok(Number(releasedNode.address_details?.lastReleasedAt) > 0);
    assert.equal(releasedNode.dropped_rider_pins?.[0]?.pin, '2233');
    assert.equal(releasedNode.dropped_rider_pins?.[0]?.reason, 'Vehicle issue / Puncture');

    // 8c. Cloudflare Pages Function parity check for Stage-2 release (preserve process.env)
    const prevSecret = process.env.SESSION_SECRET;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      const cfEnv = { NODE_ENV: 'test', SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
      const cfRiderToken = createCfAdminToken(3600000, 'rider', cfEnv, { riderPin: '2233', name: 'Zaid Khan' });
      const cfReq = new Request('https://saveraparadise.com/api/order-action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfRiderToken}`
        },
        body: JSON.stringify({
          action: 'rider_drop_order',
          orderId: '#QB-STAGE2-REL',
          reason: 'Stuck in heavy traffic',
          simulateOrders: [structuredClone(pickedUpOrder)]
        })
      });
      const cfRes = await cloudflareOrderAction({ request: cfReq, env: cfEnv });
      assert.equal(cfRes.status, 200, 'CF Pages Function must allow Stage-2 rider_drop_order back to ready_for_pickup');
      const cfData = await cfRes.json();
      assert.equal(cfData.order?.status, 'ready_for_pickup');
      assert.equal(cfData.order?.assigned_rider_pin, null);
      assert.equal(cfData.order?.address_details?.pickedUpAt, undefined);
      assert.equal(cfData.order?.address_details?.bagReturnRequired, true);
      assert.equal(cfData.order?.address_details?.releasedAfterPickupBy, '2233');
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // 8d. Releasing rider faces 3-minute cooldown while another rider can claim immediately
    const { req: reclaimReq, res: reclaimRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'assign_order', orderId: '#QB-STAGE2-REL', riderPin: '2233', simulateOrders: [structuredClone(releasedNode)] }
    });
    await orderActionHandler(reclaimReq, reclaimRes);
    assert.equal(reclaimRes._getStatusCode(), 409, 'Releasing rider must wait 3-min cooldown before reclaiming via assign_order');

    // Releasing rider also blocked from bypassing cooldown via direct claim_order (Node & CF)
    const { req: claimReclaimReq, res: claimReclaimRes } = createMockReqRes({
      headers: { authorization: `Bearer ${riderToken}` },
      body: { action: 'claim_order', orderId: '#QB-STAGE2-REL', riderPin: '2233', riderLat: 12.7209, riderLng: 77.2805, simulateOrders: [structuredClone(releasedNode)] }
    });
    await orderActionHandler(claimReclaimReq, claimReclaimRes);
    assert.equal(claimReclaimRes._getStatusCode(), 409, 'Releasing rider must also be blocked by 3-min cooldown on claim_order');

    const { req: otherClaimReq, res: otherClaimRes } = createMockReqRes({
      headers: { authorization: `Bearer ${otherRiderToken}` },
      body: { action: 'assign_order', orderId: '#QB-STAGE2-REL', riderPin: '4422', riderName: 'Tanveer Ahmed', simulateOrders: [structuredClone(releasedNode)] }
    });
    await orderActionHandler(otherClaimReq, otherClaimRes);
    assert.equal(otherClaimRes._getStatusCode(), 200, 'Another rider can immediately claim released order via assign_order');
    assert.equal(otherClaimRes._getData()?.order?.assigned_rider_pin, '4422');

    // Other rider claiming via claim_order succeeds AND clears bagReturnRequired & releasedAfterPickupBy
    const { req: otherPickupReq, res: otherPickupRes } = createMockReqRes({
      headers: { authorization: `Bearer ${otherRiderToken}` },
      body: { action: 'claim_order', orderId: '#QB-STAGE2-REL', riderPin: '4422', riderName: 'Tanveer Ahmed', riderLat: 12.7209, riderLng: 77.2805, simulateOrders: [structuredClone(releasedNode)] }
    });
    await orderActionHandler(otherPickupReq, otherPickupRes);
    assert.equal(otherPickupRes._getStatusCode(), 200, 'Another rider can pick up released order via claim_order');
    assert.equal(otherPickupRes._getData()?.order?.status, 'on_the_way');
    assert.equal(otherPickupRes._getData()?.order?.address_details?.bagReturnRequired, undefined, 'Valid claim_order must clear bagReturnRequired flag');
    assert.equal(otherPickupRes._getData()?.order?.address_details?.releasedAfterPickupBy, undefined, 'Valid claim_order must clear releasedAfterPickupBy flag');

    // CF parity for claim_order cooldown & flag cleanup
    const prevSecret2 = process.env.SESSION_SECRET;
    const prevNodeEnv2 = process.env.NODE_ENV;
    try {
      const cfEnv2 = { NODE_ENV: 'test', SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!' };
      const cfRelToken = createCfAdminToken(3600000, 'rider', cfEnv2, { riderPin: '2233', name: 'Zaid Khan' });
      const cfOtherToken = createCfAdminToken(3600000, 'rider', cfEnv2, { riderPin: '4422', name: 'Tanveer Ahmed' });

      const cfReclaim = await cloudflareOrderAction({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfRelToken}` },
          body: JSON.stringify({ action: 'claim_order', orderId: '#QB-STAGE2-REL', riderPin: '2233', riderLat: 12.7209, riderLng: 77.2805, simulateOrders: [structuredClone(releasedNode)] })
        }),
        env: cfEnv2
      });
      assert.equal(cfReclaim.status, 409, 'CF claim_order must block releasing rider during 3-min cooldown');

      const cfOtherPickup = await cloudflareOrderAction({
        request: new Request('https://saveraparadise.com/api/order-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfOtherToken}` },
          body: JSON.stringify({ action: 'claim_order', orderId: '#QB-STAGE2-REL', riderPin: '4422', riderName: 'Tanveer Ahmed', riderLat: 12.7209, riderLng: 77.2805, simulateOrders: [structuredClone(releasedNode)] })
        }),
        env: cfEnv2
      });
      assert.equal(cfOtherPickup.status, 200);
      const cfOtherData = await cfOtherPickup.json();
      assert.equal(cfOtherData.order?.address_details?.bagReturnRequired, undefined, 'CF valid claim_order must clear bagReturnRequired');
      assert.equal(cfOtherData.order?.address_details?.releasedAfterPickupBy, undefined);
    } finally {
      if (prevSecret2 === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret2;
      if (prevNodeEnv2 === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv2;
    }

    // 8e. UI & DB migration check: Stage-2 button says "Release Order", calls dropAssignedOrder, Migration 32/33, and Kitchen bag-return alert
    const deliveryHtml = fs.readFileSync(path.join(process.cwd(), 'delivery.html'), 'utf8');
    const deliveryJs = fs.readFileSync(path.join(process.cwd(), 'delivery.js'), 'utf8');
    const adminJs = fs.readFileSync(path.join(process.cwd(), 'admin.js'), 'utf8');
    const mig32 = fs.readFileSync(path.join(process.cwd(), 'supabase_migration_32_rider_release_picked_order.sql'), 'utf8');
    const rb32 = fs.readFileSync(path.join(process.cwd(), 'supabase_rollback_32_rider_release_picked_order.sql'), 'utf8');
    const mig33 = fs.readFileSync(path.join(process.cwd(), 'supabase_migration_33_claim_order_cooldown.sql'), 'utf8');
    const rb33 = fs.readFileSync(path.join(process.cwd(), 'supabase_rollback_33_claim_order_cooldown.sql'), 'utf8');

    assert.match(deliveryJs, /data-action="open-rider-return-modal"[\s\S]*?<span>Release Order<\/span>/);
    assert.match(deliveryJs, /btnConfirmRiderReturn\.addEventListener\('click'[\s\S]*?dataService\.dropAssignedOrder\(orderId,\s*fullReason\)/);
    assert.match(adminJs, /badge-bag-return-required[\s\S]*?Bag Released On-The-Road/);
    assert.match(deliveryHtml, /id="rider-return-modal-title">Release Order<\/h2>/);
    assert.match(deliveryHtml, /id="btn-confirm-rider-return">[\s\S]*?Confirm Release Order/);
    assert.match(mig32, /IF OLD\.status = 'on_the_way' AND NEW\.status = 'ready_for_pickup'/);
    assert.match(mig32, /auth\.role\(\) = 'service_role'/);
    assert.match(mig32, /NULLIF\(TRIM\(COALESCE\(NEW\.assigned_rider_pin, ''\)\), ''\) IS NULL/);
    assert.match(rb32, /CREATE OR REPLACE FUNCTION public\.prevent_order_status_reversal\(\)/);
    assert.match(mig33, /IF p_action = 'claim_order'[\s\S]*?dropped_rider_pins/);
    assert.match(mig33, /-\s*'bagReturnRequired'\s*-\s*'releasedAfterPickupBy'/);
    assert.match(rb33, /CREATE OR REPLACE FUNCTION public\.rider_assign_or_claim_order/);
  });
});
