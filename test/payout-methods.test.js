import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataService, DEFAULT_PAYOUT_CONFIG } from '../dataService.js';
import QRCode from 'qrcode';
import { buildDirectUpiPaymentUri, computePeriodPayoutDrawerSplit } from '../owner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

test.describe('OWNER 3 PAYOUT COMPENSATION MODELS SUITE', () => {
  const storage = new Map();
  const mockLocalStorage = {
    getItem: (k) => storage.get(k) || null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear()
  };

  test.beforeEach(() => {
    globalThis.localStorage = mockLocalStorage;
    mockLocalStorage.clear();
  });

  test('1. Default Payout Config Structure contains all 3 models', () => {
    const cfg = dataService.getPayoutConfig();
    assert.equal(cfg.activeMethod, 'tiered_standard');
    assert.equal(cfg.tieredStandard.basePay, 25);
    assert.equal(cfg.tieredStandard.baseKm, 1.0);
    assert.equal(cfg.tieredStandard.extraKmRate, 10);

    assert.equal(cfg.tieredMilestone.basePay, 25);
    assert.equal(cfg.tieredMilestone.baseKm, 1.0);
    assert.equal(cfg.tieredMilestone.extraKmRate, 10);
    assert.equal(cfg.tieredMilestone.milestoneOrders, 10);
    assert.equal(cfg.tieredMilestone.surgeExtraKmRate, 15);

    assert.equal(cfg.flatLinear.ratePerKm, 30);
  });

  test('2. Method 1: Tiered Standard Base Pay accurately calculates short & extra distance trips', () => {
    const cfg = {
      activeMethod: 'tiered_standard',
      tieredStandard: { basePay: 25, baseKm: 1.0, extraKmRate: 10 }
    };

    // Case A: Trip <= 1.0 km gets guaranteed base fare
    const shortTrip = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 0.8 } }, 1, cfg);
    assert.equal(shortTrip.amount, 25.00);
    assert.equal(shortTrip.extraKm, 0);

    // Case B: Typical 1.31 km delivery: ₹25 base + ₹3.10 extra = ₹28.10
    const sampleTrip = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 1.31 } }, 1, cfg);
    assert.equal(sampleTrip.amount, 28.10);
    assert.equal(sampleTrip.extraKm, 0.31);
    assert.equal(sampleTrip.basePay, 25);

    // Case C: Longer 4.5 km trip: ₹25 + 3.5 * ₹10 = ₹60.00
    const longTrip = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 4.5 } }, 1, cfg);
    assert.equal(longTrip.amount, 60.00);
    assert.equal(longTrip.extraKm, 3.5);
  });

  test('3. Method 2: Tiered + Milestone Volume Incentive surges distance pay from order 11 onward', () => {
    const cfg = {
      activeMethod: 'tiered_milestone',
      tieredMilestone: {
        basePay: 25,
        baseKm: 1.0,
        extraKmRate: 10,
        milestoneOrders: 10,
        surgeExtraKmRate: 15
      }
    };

    // Orders 1 through 10 on 1.31 km trip: ₹25 + 0.31 * 10 = ₹28.10
    const order1 = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 1.31 } }, 1, cfg);
    assert.equal(order1.amount, 28.10);
    assert.equal(order1.isSurge, false);

    const order10 = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 1.31 } }, 10, cfg);
    assert.equal(order10.amount, 28.10);
    assert.equal(order10.isSurge, false);

    // Order 11 on 1.31 km trip: surges from ₹10 to ₹15/km -> ₹25 + (0.31 * 15) = ₹29.65
    const order11 = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 1.31 } }, 11, cfg);
    assert.equal(order11.amount, 29.65);
    assert.equal(order11.isSurge, true);
    assert.equal(order11.extraKmRate, 15);

    // Rider completing 12 trips (each 1.31 km): 10 * 28.10 + 2 * 29.65 = 281.00 + 59.30 = 340.30
    const riderTrips = Array.from({ length: 12 }, (_, i) => ({
      id: `#ORD-${i + 1}`,
      addressDetails: { distanceKm: 1.31 },
      deliveredAt: 1000 + i * 100
    }));
    const totalCalc = dataService.calculateRiderPayout(riderTrips, cfg);
    assert.equal(totalCalc.orderCount, 12);
    assert.equal(totalCalc.surgeCount, 2);
    assert.equal(totalCalc.exactPayout, 340.30);
    assert.equal(totalCalc.totalPayout, 340);
  });

  test('4. Method 3: Flat Linear Rate pays pure distance without base fare', () => {
    const cfg = {
      activeMethod: 'flat_linear',
      flatLinear: { ratePerKm: 30 }
    };

    // 1.31 km trip: 1.31 * 30 = ₹39.30
    const trip = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 1.31 } }, 1, cfg);
    assert.equal(trip.amount, 39.30);
    assert.equal(trip.ratePerKm, 30);

    // 5.0 km trip: 5.0 * 30 = ₹150.00
    const trip5 = dataService.calculateOrderPayout({ addressDetails: { distanceKm: 5.0 } }, 1, cfg);
    assert.equal(trip5.amount, 150.00);
  });

  test('5. Custom Settings Saving & Boundary Clamping', () => {
    const custom = {
      activeMethod: 'tiered_milestone',
      tieredStandard: { basePay: 30, baseKm: 1.5, extraKmRate: 12 },
      tieredMilestone: { basePay: -10, baseKm: -0.5, extraKmRate: -2, milestoneOrders: 0, surgeExtraKmRate: -5 },
      flatLinear: { ratePerKm: -10 }
    };

    const saved = dataService.savePayoutConfig(custom);
    assert.equal(saved.activeMethod, 'tiered_milestone');
    assert.equal(saved.tieredStandard.basePay, 30);
    assert.equal(saved.tieredStandard.baseKm, 1.5);
    assert.equal(saved.tieredStandard.extraKmRate, 12);

    // Safe boundaries on negative/zero inputs
    assert.equal(saved.tieredMilestone.basePay, 0);
    assert.equal(saved.tieredMilestone.baseKm, 0.1);
    assert.equal(saved.tieredMilestone.extraKmRate, 0);
    assert.equal(saved.tieredMilestone.milestoneOrders, 1);
    assert.equal(saved.tieredMilestone.surgeExtraKmRate, 0);
    assert.equal(saved.flatLinear.ratePerKm, 1);
  });

  test('6. HTML structure verification: owner.html contains all 3 models, steppers, and simulator', () => {
    const html = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf-8');

    // 3 Cards
    assert.ok(html.includes('id="pm-card-tiered-standard"'), 'Must have Tiered Standard card');
    assert.ok(html.includes('id="pm-card-tiered-milestone"'), 'Must have Tiered Milestone card');
    assert.ok(html.includes('id="pm-card-flat-linear"'), 'Must have Flat Linear card');

    // Steppers and inputs
    assert.ok(html.includes('id="cfg-ts-base-pay"'), 'Must have base pay input');
    assert.ok(html.includes('id="cfg-tm-milestone"'), 'Must have milestone target orders input');
    assert.ok(html.includes('id="cfg-fl-rate"'), 'Must have flat linear rate input');
    assert.ok(html.includes('class="btn-step"'), 'Must have stepper buttons');

    // Live Simulator & Save button
    assert.ok(html.includes('id="sim-trip-distance"'), 'Must have simulator distance input');
    assert.ok(html.includes('id="sim-payout-val"'), 'Must have simulator result payout value');
    assert.ok(html.includes('id="btn-save-payout-config"'), 'Must have save payout config button');
  });

  test('7. Compact 3-Button selector opens settings directly with zero scroll friction', () => {
    const html = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf-8');
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');
    const css = fs.readFileSync(path.join(rootDir, 'owner.css'), 'utf-8');

    // 1. owner.html has button elements with tab role
    assert.match(html, /<button[^>]*id="pm-card-tiered-standard"/i, 'Tiered Standard must be a compact button');
    assert.match(html, /<button[^>]*id="pm-card-tiered-standard"[^>]*role="tab"|<button[^>]*role="tab"[^>]*id="pm-card-tiered-standard"/i, 'Tiered Standard must have tab role');
    assert.match(html, /<button[^>]*id="pm-card-tiered-milestone"/i, 'Tiered Milestone must be a compact button');
    assert.match(html, /<button[^>]*id="pm-card-flat-linear"/i, 'Flat Linear must be a compact button');
    assert.ok(html.includes('id="active-model-summary-card"'), 'Must have active model summary card inside settings panel');

    // 2. owner.js brings settings directly into view on click
    assert.ok(js.includes('panel.scrollIntoView') || js.includes('scrollIntoView'), 'owner.js must smoothly scroll settings into view on click');
    assert.match(js, /panel-opened-pulse/, 'owner.js must add pulse feedback when settings open');

    // 3. owner.css defines compact 3-column grid, horizontal side-scrolling, and pulse animation
    assert.ok(css.includes('grid-template-columns: repeat(3, 1fr)'), 'owner.css must layout buttons in a 3-column row');
    assert.ok(css.includes('@keyframes panelOpenedPulse'), 'owner.css must define panelOpenedPulse keyframes');
    assert.ok(css.includes('overflow-x: auto'), 'owner.css must support side-scrolling for payout buttons');
    assert.ok(css.includes('-webkit-overflow-scrolling: touch'), 'owner.css must support smooth mobile touch side-scrolling');

    // 4. Auto-closing settings on save & manual close button
    assert.ok(html.includes('id="btn-close-payout-config"'), 'owner.html must have close settings button');
    assert.ok(js.includes('closePayoutSettingsPanel'), 'owner.js must close settings panel after saving');
  });
  test('8. Edge case defense: hints reflect closed state and close button discards unsaved stepper edits', () => {
    const html = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf-8');
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');

    // 1. Initial HTML hint indicates closed state
    assert.ok(html.includes('Tap to Edit Settings'), 'Default HTML hint must show Tap to Edit Settings');

    // 2. owner.js updates hints on sync and reverts on close
    assert.ok(js.includes('syncPayoutConfigUI(); // Revert modified stepper inputs back to persisted config') && js.includes('closePayoutSettingsPanel();'), 'Close button must revert unsaved inputs via syncPayoutConfigUI');
    assert.ok(js.includes('updateLiveSimulatorPreview();') && js.includes('updatePayoutButtonHints();'), 'syncPayoutConfigUI must call updatePayoutButtonHints');
  });

  test('9. Guard open payout settings panel: background refresh does not overwrite in-progress edits', () => {
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');
    assert.ok(js.includes('if (force || !isPayoutSettingsOpen)'), 'syncPayoutConfigUI must only populate stepper/inputs when forced or when panel is not open');
  });

  test('10. Cross-device Realtime payout sync: broadcasts and notifications', () => {
    const dsJs = fs.readFileSync(path.join(rootDir, 'dataService.js'), 'utf-8');
    const delivJs = fs.readFileSync(path.join(rootDir, 'delivery.js'), 'utf-8');

    // dataService broadcasts payout_config_updated
    assert.ok(dsJs.includes("event: 'payout_config_updated'"), 'dataService must broadcast and listen to payout_config_updated');
    // delivery.js listens to payout_config_updated and settings
    assert.ok(delivJs.includes("dataService.subscribeToChanges('payout_config_updated'"), 'delivery.js must subscribe to payout_config_updated');
    assert.ok(delivJs.includes("dataService.subscribeToChanges('settings'"), 'delivery.js must subscribe to settings for payout updates');
  });

  test('11. Owner portal includes undelivered orders in payout calculations and drawer summaries', () => {
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');
    // Drawer summary includes undelivered
    assert.ok(js.includes("String(o.status || '').toLowerCase() === 'delivered' || String(o.status || '').toLowerCase() === 'undelivered'"), 'owner.js must include undelivered orders for payouts');
  });

  test('12. Distance preservation & auto-healing: does not override valid distance with straight-line heuristic', () => {
    const customTrip = { addressDetails: { distanceKm: 4.2 } };
    const res = dataService.calculateOrderPayout(customTrip, 1);
    assert.equal(res.distanceKm, 4.2);
    // Tiered standard: ₹25 + (4.2 - 1.0) * 10 = ₹25 + 32 = ₹57.00
    assert.equal(res.amount, 57.00);
  });

  test('13. Minimum Cashfree UPI payout threshold defaults to ₹500 and supports ₹0/₹900/₹1000 overrides', () => {
    const defCfg = dataService.getPayoutConfig();
    assert.equal(defCfg.minCashfreeUpiPayout, 500, 'Default minimum Cashfree UPI payout must be ₹500');

    const saved900 = dataService.savePayoutConfig({ ...defCfg, minCashfreeUpiPayout: 900 });
    assert.equal(saved900.minCashfreeUpiPayout, 900);
    assert.equal(dataService.getPayoutConfig().minCashfreeUpiPayout, 900);

    const savedZero = dataService.savePayoutConfig({ ...defCfg, minCashfreeUpiPayout: 0 });
    assert.equal(savedZero.minCashfreeUpiPayout, 0);
    assert.equal(dataService.getPayoutConfig().minCashfreeUpiPayout, 0);

    const html = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf-8');
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');
    assert.ok(html.includes('id="cfg-min-cashfree-upi-payout"'), 'owner.html must include min Cashfree payout input');
    assert.ok(html.includes('class="btn-min-payout-preset"'), 'owner.html must include min payout presets');
    assert.ok(js.includes('buildCashfreeUpiPayoutBtn') && js.includes('data-below-min'), 'owner.js must enforce min Cashfree payout threshold');
  });

  test('14. Direct Owner UPI QR & App Pay defaults active with ₹0 minimum and local NPCI QR generation', async () => {
    const defCfg = dataService.getPayoutConfig();
    assert.equal(defCfg.upiPayoutMode, 'direct_upi', 'Default UPI payout mode must be direct_upi (₹0 fee)');

    const cfModeCfg = dataService.savePayoutConfig({ ...defCfg, upiPayoutMode: 'cashfree_api' });
    assert.equal(cfModeCfg.upiPayoutMode, 'cashfree_api');
    assert.equal(dataService.getPayoutConfig().upiPayoutMode, 'cashfree_api');

    const badModeCfg = dataService.savePayoutConfig({ ...defCfg, upiPayoutMode: 'invalid_mode' });
    assert.equal(badModeCfg.upiPayoutMode, 'direct_upi', 'Invalid upiPayoutMode must fall back to direct_upi');

    const upiUri = buildDirectUpiPaymentUri({
      upiVpa: ' 9876543210@ybl ',
      riderName: 'Zabiullah Khan',
      amount: 140,
      note: 'Savera Payout Zabi'
    });
    assert.ok(upiUri.startsWith('upi://pay?pa=9876543210@ybl&'));
    assert.ok(upiUri.includes('am=140.00&cu=INR'));
    assert.ok(upiUri.includes('pn=Zabiullah%20Khan'));
    assert.equal(buildDirectUpiPaymentUri({ upiVpa: 'invalid_vpa', riderName: 'A', amount: 100 }), '');
    assert.equal(buildDirectUpiPaymentUri({ upiVpa: 'a@ybl', riderName: 'A', amount: 0 }), '');

    const qrDataUrl = await QRCode.toDataURL(upiUri, { width: 220, margin: 2 });
    assert.ok(qrDataUrl.startsWith('data:image/png;base64,'), 'Local QR generator must produce PNG data URL');

    const html = fs.readFileSync(path.join(rootDir, 'owner.html'), 'utf-8');
    const js = fs.readFileSync(path.join(rootDir, 'owner.js'), 'utf-8');
    assert.ok(html.includes('id="cfg-upi-payout-mode"'));
    assert.ok(html.includes('id="owner-direct-upi-modal"'));
    assert.ok(html.includes('id="owner-upi-qr-img"'));
    assert.ok(html.includes('id="btn-open-upi-app"'));
    assert.ok(html.includes('id="btn-copy-upi-vpa"'));
    assert.ok(html.includes('id="btn-copy-upi-amount"'));
    assert.ok(html.includes('id="owner-upi-utr-input"'));
    assert.ok(html.includes('id="btn-confirm-upi-payout"'));
    assert.ok(!js.includes('api.qrserver.com'), 'owner.js must generate QR locally without external QR APIs');
    assert.ok(js.includes("if (activeUpiPayoutMode === 'cashfree_api')") && js.includes('is-direct-upi'), 'Direct UPI mode must bypass the ₹500 Cashfree lock');
  });

  test('15. Direct UPI payouts record method upi_direct and never deduct from physical Cash Drawer reconciliation', () => {
    const now = Date.now();
    dataService.saveRiders([
      { pin: '2233', name: 'Zabi', phone: '9876543210', upiVpa: 'zabi@ybl', payoutPaidAt: null, payoutAmountPaid: 0 },
      { pin: '4422', name: 'Imran', phone: '9876543211', upiVpa: 'imran@ybl', payoutPaidAt: null, payoutAmountPaid: 0 }
    ]);
    dataService.saveOrders([
      { id: '#ORD-U1', status: 'delivered', total: 500, paymentMethod: 'COD', assignedRiderPin: '2233', deliveredAt: now - 60000, addressDetails: { distanceKm: 1.0 } },
      { id: '#ORD-U2', status: 'delivered', total: 400, paymentMethod: 'COD', assignedRiderPin: '4422', deliveredAt: now - 50000, addressDetails: { distanceKm: 1.0 } }
    ]);

    const upiRes = dataService.markRiderPayoutPaid('2233', 25, {
      method: 'upi',
      utr: '434210099881',
      upiVpa: 'zabi@ybl'
    });
    assert.equal(upiRes.success, true);
    assert.equal(upiRes.method, 'upi_direct');
    assert.equal(upiRes.deductsCashDrawer, false);
    assert.equal(upiRes.utr, '434210099881');

    const cashRes = dataService.markRiderPayoutPaid('4422', 25, { method: 'cash' });
    assert.equal(cashRes.success, true);
    assert.equal(cashRes.method, 'cash');
    assert.equal(cashRes.deductsCashDrawer, true);

    const zabi = dataService.getRiderByPin('2233');
    const imran = dataService.getRiderByPin('4422');
    assert.equal(zabi.payoutMethodPref, 'upi_direct');
    assert.equal(zabi.lastPayoutMethod, 'upi_direct');
    assert.equal(imran.payoutMethodPref, 'cash');

    const auditLog = JSON.parse(mockLocalStorage.getItem('quickbite_drawer_audit') || '[]');
    const upiAudit = auditLog.find(e => e.riderPin === '2233');
    const cashAudit = auditLog.find(e => e.riderPin === '4422');
    assert.equal(upiAudit.type, 'PAYOUT_UPI_DIRECT');
    assert.equal(upiAudit.deductsCashDrawer, false);
    assert.equal(cashAudit.type, 'PAYOUT_CASH');
    assert.equal(cashAudit.deductsCashDrawer, true);

    const split = computePeriodPayoutDrawerSplit(
      dataService.getOrders(),
      dataService.getRiders(),
      dataService.getPayoutConfig()
    );
    assert.equal(split.totalPayouts, 50);
    assert.equal(split.upiPayouts, 25);
    assert.equal(split.cashDrawerPayouts, 25, 'Physical cash drawer must only deduct Cash payouts, never Direct UPI payouts');
  });

  test('16. Mid-modal new delivery is preserved unpaid via settledUntilTs & strict VPA URI rejects invalid @ forms', () => {
    assert.equal(buildDirectUpiPaymentUri({ upiVpa: 'foo@@bar', riderName: 'Zabi', amount: 100 }), '');
    assert.equal(buildDirectUpiPaymentUri({ upiVpa: 'zabi@ybl', riderName: 'Zabi', amount: 50 }).includes('#'), false);

    const t1 = Date.now() - 120000;
    const t2 = Date.now() - 30000; // rider completes a second order AFTER modal opens
    dataService.saveRiders([
      { pin: '2233', name: 'Zabi', phone: '9876543210', upiVpa: 'zabi@ybl', payoutPaidAt: null, payoutAmountPaid: 0 }
    ]);
    dataService.saveOrders([
      { id: '#ORD-M1', status: 'delivered', total: 300, paymentMethod: 'COD', assignedRiderPin: '2233', deliveredAt: t1, addressDetails: { distanceKm: 1.0 } },
      { id: '#ORD-M2', status: 'delivered', total: 450, paymentMethod: 'COD', assignedRiderPin: '2233', deliveredAt: t2, addressDetails: { distanceKm: 2.0 } }
    ]);

    // Modal was opened at T1 for ₹25; confirm settles ONLY up to snapshotCutoffTs = t1
    const payRes = dataService.markRiderPayoutPaid('2233', 25, {
      method: 'upi_direct',
      upiVpa: 'zabi@ybl',
      settledUntilTs: t1,
      expectedLastPaidAt: 0
    });
    assert.equal(payRes.success, true);
    assert.ok(payRes.paidAt >= t1 && payRes.paidAt < t2, `paidAt (${payRes.paidAt}) must stay >= t1 (${t1}) and < t2 (${t2})`);

    const summaryAfter = dataService.getRiderPayoutSummary('2233');
    assert.equal(summaryAfter.isPaidToday, true);
    assert.equal(summaryAfter.paidAmount, 25);
    // Order #ORD-M2 (2.0 km = ₹35) delivered mid-modal MUST remain unpaid!
    assert.equal(summaryAfter.payoutBalance, 35, 'Post-modal delivery must remain unpaid in balance');
  });

  test('17. Cross-device Device B Cash Drawer Split handles post-UPI deliveries and post-midnight Yesterday settlements', () => {
    const t1 = Date.now() - 120000;
    const t2 = Date.now() - 30000;
    dataService.saveRiders([
      {
        pin: '2233',
        name: 'Zabi',
        phone: '9876543210',
        upiVpa: 'zabi@ybl',
        payoutPaidAt: t1,
        payoutAmountPaid: 25,
        payoutMethodPref: 'upi_direct'
      }
    ]);
    dataService.saveOrders([
      { id: '#ORD-CD1', status: 'delivered', total: 300, paymentMethod: 'COD', assignedRiderPin: '2233', deliveredAt: t1, addressDetails: { distanceKm: 1.0 } },
      { id: '#ORD-CD2', status: 'delivered', total: 400, paymentMethod: 'COD', assignedRiderPin: '2233', deliveredAt: t2, addressDetails: { distanceKm: 2.0 } }
    ]);

    // Empty localStorage simulates Device B (never saw quickbite_drawer_audit from Device A)
    mockLocalStorage.clear();

    const splitPostOrder = computePeriodPayoutDrawerSplit(
      dataService.getOrders(),
      dataService.getRiders(),
      dataService.getPayoutConfig()
    );
    assert.equal(splitPostOrder.totalPayouts, 60);
    assert.equal(splitPostOrder.upiPayouts, 25, 'Device B must still count ₹25 settled via Direct UPI even when a ₹35 order arrived later');
    assert.equal(splitPostOrder.cashDrawerPayouts, 35);

    // Scenario B: Yesterday orders settled at 00:45 AM after midnight on Device B
    const yestStart = new Date();
    yestStart.setDate(yestStart.getDate() - 1);
    yestStart.setHours(0, 0, 0, 0);
    const yestEnd = new Date(yestStart);
    yestEnd.setHours(23, 59, 59, 999);
    const yestOrderTs = yestEnd.getTime() - 2 * 3600 * 1000; // 9:59 PM yesterday
    const afterMidnightPaidTs = yestEnd.getTime() + 45 * 60 * 1000; // 12:45 AM today

    const splitOvernight = computePeriodPayoutDrawerSplit(
      [{ id: '#ORD-Y1', status: 'delivered', total: 500, paymentMethod: 'COD', assignedRiderPin: '4422', deliveredAt: yestOrderTs, addressDetails: { distanceKm: 1.0 } }],
      [{ pin: '4422', name: 'Imran', payoutPaidAt: afterMidnightPaidTs, payoutAmountPaid: 25, payoutMethodPref: 'upi_direct' }],
      dataService.getPayoutConfig(),
      { start: yestStart, end: yestEnd }
    );
    assert.equal(splitOvernight.totalPayouts, 25);
    assert.equal(splitOvernight.upiPayouts, 25, 'Yesterday shift settled after midnight via UPI must not deduct from Counter Cash');
    assert.equal(splitOvernight.cashDrawerPayouts, 0);
  });
});
