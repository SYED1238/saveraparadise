import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  toAdminLocalDateKey,
  parseAdminOrderTimestampMs,
  getAdminOrderCreatedMs,
  getAdminOrderNumericTotal,
  getAdminOrderDateBounds,
  filterOrdersByAdminDate,
  sortAdminOrders,
  formatAdminOrderDateTime
} from '../adminOrderUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const adminHtml = fs.readFileSync(path.join(rootDir, 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
const adminCss = fs.readFileSync(path.join(rootDir, 'admin.css'), 'utf8');
const adminVibeCss = fs.readFileSync(path.join(rootDir, 'admin-vibe.css'), 'utf8');

test('ADMIN PORTAL: ORDER SORTER, DATE SELECTOR, ORDER DATE DISPLAY & TODAY DEFAULT SUITE', async (t) => {

  await t.test('1. toAdminLocalDateKey formats local calendar dates accurately without UTC shift', () => {
    const earlyMorning = new Date(2026, 11, 14, 0, 15, 0); // Dec 14, 2026 00:15 local
    const afternoon = new Date(2026, 11, 14, 15, 56, 0);   // Dec 14, 2026 15:56 local
    const singleDigits = new Date(2026, 0, 5, 9, 0, 0);    // Jan 5, 2026

    assert.equal(toAdminLocalDateKey(earlyMorning), '2026-12-14');
    assert.equal(toAdminLocalDateKey(afternoon), '2026-12-14');
    assert.equal(toAdminLocalDateKey(singleDigits), '2026-01-05');
    assert.equal(toAdminLocalDateKey(''), '');
    assert.equal(toAdminLocalDateKey(null), '');
    assert.equal(toAdminLocalDateKey('invalid-date'), '');
  });

  await t.test('2. Timestamp and numeric total helpers handle mixed order payloads safely', () => {
    const iso = '2026-12-14T09:30:00.000Z';
    const expectedIsoMs = Date.parse(iso);

    assert.equal(parseAdminOrderTimestampMs(1765700000000), 1765700000000);
    assert.equal(parseAdminOrderTimestampMs('1765700000000'), 1765700000000);
    assert.equal(parseAdminOrderTimestampMs(iso), expectedIsoMs);
    assert.equal(parseAdminOrderTimestampMs(null), 0);
    assert.equal(parseAdminOrderTimestampMs(''), 0);

    assert.equal(getAdminOrderCreatedMs({ created_at: '1765700000000' }), 1765700000000);
    assert.equal(getAdminOrderCreatedMs({ updatedAt: 1765700001000 }), 1765700001000);
    assert.equal(getAdminOrderCreatedMs({}), 0);

    assert.equal(getAdminOrderNumericTotal({ total: '₹1,245' }), 1245);
    assert.equal(getAdminOrderNumericTotal({ numericTotal: 592, total: '₹592' }), 592);
    assert.equal(getAdminOrderNumericTotal({ numeric_total: 244 }), 244);
    assert.equal(getAdminOrderNumericTotal({}), 0);
  });

  await t.test('3. getAdminOrderDateBounds handles today (including <1AM shift overlap), yesterday, custom, and all', () => {
    // Daytime (3:56 PM on Dec 14, 2026)
    const daytimeNow = new Date(2026, 11, 14, 15, 56, 0).getTime();
    const todayBounds = getAdminOrderDateBounds('today', '', daytimeNow);
    assert.equal(todayBounds.mode, 'today');
    assert.equal(todayBounds.dateKey, '2026-12-14');
    assert.equal(todayBounds.startMs, new Date(2026, 11, 14, 0, 0, 0, 0).getTime());
    assert.equal(todayBounds.endMs, new Date(2026, 11, 14, 23, 59, 59, 999).getTime());

    // Late-night dinner shift wrap-up (00:30 AM on Dec 14, 2026 -> extends back to Dec 13 1:00 AM)
    const lateNightNow = new Date(2026, 11, 14, 0, 30, 0).getTime();
    const lateTodayBounds = getAdminOrderDateBounds('today', '', lateNightNow);
    assert.equal(lateTodayBounds.startMs, new Date(2026, 11, 13, 1, 0, 0, 0).getTime());
    assert.equal(lateTodayBounds.endMs, new Date(2026, 11, 14, 23, 59, 59, 999).getTime());

    // Yesterday bounds
    const yestBounds = getAdminOrderDateBounds('yesterday', '', daytimeNow);
    assert.equal(yestBounds.mode, 'yesterday');
    assert.equal(yestBounds.dateKey, '2026-12-13');
    assert.equal(yestBounds.startMs, new Date(2026, 11, 13, 0, 0, 0, 0).getTime());
    assert.equal(yestBounds.endMs, new Date(2026, 11, 13, 23, 59, 59, 999).getTime());

    // Custom date bounds (Dec 9, 2026)
    const customBounds = getAdminOrderDateBounds('custom', '2026-12-09', daytimeNow);
    assert.equal(customBounds.mode, 'custom');
    assert.equal(customBounds.dateKey, '2026-12-09');
    assert.equal(customBounds.startMs, new Date(2026, 11, 9, 0, 0, 0, 0).getTime());
    assert.equal(customBounds.endMs, new Date(2026, 11, 9, 23, 59, 59, 999).getTime());

    // Invalid custom date safely falls back to today
    const invalidCustom = getAdminOrderDateBounds('custom', '2026-02-31', daytimeNow);
    assert.equal(invalidCustom.mode, 'today');
    assert.equal(invalidCustom.dateKey, '2026-12-14');
  });

  await t.test('4. filterOrdersByAdminDate strictly isolates Today by default and filters Yesterday / Custom / All accurately', () => {
    const refNow = new Date(2026, 11, 14, 15, 56, 0).getTime();
    const orders = [
      { id: '#QB-4215', createdAt: new Date(2026, 11, 14, 14, 50, 0).getTime(), total: '₹244', status: 'delivered' },
      { id: '#QB-2852', createdAt: new Date(2026, 11, 13, 18, 50, 0).getTime(), total: '₹592', status: 'delivered' },
      { id: '#QB-7847', createdAt: new Date(2026, 11, 9, 19, 10, 0).getTime(), total: '₹283', status: 'delivered' },
      { id: '#QB-5622', createdAt: new Date(2026, 11, 10, 20, 0, 0).getTime(), total: '₹410', status: 'delivered' },
      { id: '#QB-6258', createdAt: new Date(2026, 11, 13, 12, 15, 0).getTime(), total: '₹190', status: 'cancelled' }
    ];

    const todayOnly = filterOrdersByAdminDate(orders, 'today', '', refNow);
    assert.deepEqual(todayOnly.map(o => o.id), ['#QB-4215']);

    const yesterdayOnly = filterOrdersByAdminDate(orders, 'yesterday', '', refNow);
    assert.deepEqual(yesterdayOnly.map(o => o.id), ['#QB-2852', '#QB-6258']);

    const dec9Only = filterOrdersByAdminDate(orders, 'custom', '2026-12-09', refNow);
    assert.deepEqual(dec9Only.map(o => o.id), ['#QB-7847']);

    const allDates = filterOrdersByAdminDate(orders, 'all', '', refNow);
    assert.equal(allDates.length, 5);
  });

  await t.test('5. sortAdminOrders deterministically sorts by newest, oldest, amount_desc, amount_asc, and status without mutating input', () => {
    const scrambled = [
      { id: '#QB-7847', createdAt: new Date(2026, 11, 9, 19, 10, 0).getTime(), total: '₹283', status: 'delivered' },
      { id: '#QB-4215', createdAt: new Date(2026, 11, 14, 14, 50, 0).getTime(), total: '₹244', status: 'cooking' },
      { id: '#QB-2852', createdAt: new Date(2026, 11, 13, 18, 50, 0).getTime(), total: '₹1,200', status: 'accepted' },
      { id: '#QB-5622', createdAt: new Date(2026, 11, 10, 20, 0, 0).getTime(), total: '₹410', status: 'cancelled' }
    ];
    const originalOrder = scrambled.map(o => o.id);

    assert.deepEqual(
      sortAdminOrders(scrambled, 'newest').map(o => o.id),
      ['#QB-4215', '#QB-2852', '#QB-5622', '#QB-7847']
    );
    assert.deepEqual(
      sortAdminOrders(scrambled, 'oldest').map(o => o.id),
      ['#QB-7847', '#QB-5622', '#QB-2852', '#QB-4215']
    );
    assert.deepEqual(
      sortAdminOrders(scrambled, 'amount_desc').map(o => o.id),
      ['#QB-2852', '#QB-5622', '#QB-7847', '#QB-4215']
    );
    assert.deepEqual(
      sortAdminOrders(scrambled, 'amount_asc').map(o => o.id),
      ['#QB-4215', '#QB-7847', '#QB-5622', '#QB-2852']
    );
    assert.deepEqual(
      sortAdminOrders(scrambled, 'status').map(o => o.id),
      ['#QB-2852', '#QB-4215', '#QB-7847', '#QB-5622']
    );
    assert.deepEqual(scrambled.map(o => o.id), originalOrder, 'sortAdminOrders must never mutate original array');
  });

  await t.test('6. formatAdminOrderDateTime outputs readable date and time for cards and receipt modals', () => {
    const refNow = new Date(2026, 11, 14, 15, 56, 0).getTime();
    const sameYearTs = new Date(2026, 11, 9, 19, 15, 0).getTime();
    const prevYearTs = new Date(2025, 10, 4, 11, 5, 0).getTime();

    const sameYear = formatAdminOrderDateTime(sameYearTs, refNow);
    assert.match(sameYear.dateLabel, /9\s+Dec/i);
    assert.match(sameYear.dateTimeCompact, /9\s+Dec,/i);
    assert.match(sameYear.fullLabel, /9\s+Dec\s+2026/i);

    const prevYear = formatAdminOrderDateTime(prevYearTs, refNow);
    assert.match(prevYear.dateLabel, /4\s+Nov\s+2025/i);

    const missing = formatAdminOrderDateTime(0, refNow);
    assert.equal(missing.dateTimeCompact, 'Just now');
  });

  await t.test('7. admin.html, admin.js, admin.css & admin-vibe.css wire date selector, sorter, Today default & Dim Black styles cleanly', () => {
    // HTML controls
    for (const id of [
      'orders-date-bar',
      'btn-order-date-today',
      'btn-order-date-yesterday',
      'btn-order-date-all',
      'btn-order-date-prev',
      'admin-order-date-input',
      'btn-order-date-next',
      'orders-date-summary-pill',
      'orders-date-summary-text',
      'admin-order-sort-select',
      'orders-empty-title',
      'orders-empty-desc',
      'orders-empty-actions'
    ]) {
      assert.ok(adminHtml.includes(`id="${id}"`), `admin.html must expose #${id}`);
    }
    assert.match(adminHtml, /class="orders-date-pill active" data-date-mode="today"/, 'Today pill must be active by default');
    assert.match(adminHtml, /<option value="newest">Newest First<\/option>/, 'Sorter must default to Newest First');

    // JS defaults & integration
    assert.match(adminJs, /let\s+activeOrderDateFilter\s*=\s*'today';/, 'admin.js must default activeOrderDateFilter to today');
    assert.match(adminJs, /let\s+activeOrderSort\s*=\s*'newest';/, 'admin.js must default activeOrderSort to newest');
    assert.match(adminJs, /const\s+dateScopedOrders\s*=\s*filterOrdersByAdminDate\(visibleOrders,\s*activeOrderDateFilter,\s*activeOrderDateKey,\s*now\.getTime\(\)\);/, 'calculateOrderKPIs must scope counts to selected date');
    assert.match(adminJs, /filtered\s*=\s*sortAdminOrders\(filtered,\s*activeOrderSort\);/, 'renderOrders must apply sortAdminOrders');
    assert.match(adminJs, /dateTimeMeta\.dateTimeCompact/, 'renderOrders must show exact order date & time on cards');
    assert.match(adminJs, /maybeAutoLoadHistoryForDate\(/, 'Picking older date must auto-load older history if needed');
    assert.match(adminJs, /btnStaleFilter\.addEventListener\('click'[\s\S]*?setAdminOrderDateFilter\('all'/, 'Stale prior-shift Review Orders must switch date filter to all');
    assert.match(adminJs, /btnLoadOlderOrders\.addEventListener\('click'[\s\S]*?if\s*\(activeOrderDateFilter\s*===\s*'today'\)\s*\{\s*setAdminOrderDateFilter\('all'/, 'Older History button must switch from today to all after loading');
    assert.match(adminJs, /adminOrderDateInput\.max\s*=\s*todayKey;/, 'Date input max must be clamped dynamically to todayKey');
    assert.match(adminJs, /if\s*\(deltaDays\s*>\s*0\s*&&\s*nextKey\s*>\s*todayKey\)\s*return;/, 'stepAdminOrderDate must only block stepping forward past today, never stepping backward');
    assert.match(adminJs, /function\s+autoPromoteHistoricalEmptyAcceptedFilter\(/, 'Historical date navigation must auto-promote empty Accepted tab to All Orders');
    assert.match(adminJs, /const\s+orderCreatedTs\s*=\s*getAdminOrderCreatedMs\(order\)/, 'Card and modal date/time display must use getAdminOrderCreatedMs fallback');
    assert.match(adminJs, /if\s*\(dataService\._hasLoadedFullOrderHistory\)\s*\{[\s\S]*?History Loaded/, 'History Loaded state must be gated on dataService._hasLoadedFullOrderHistory === true');
    assert.match(adminJs, /const\s+todayStart\s*=\s*getAdminOrderDateBounds\('today',\s*'',\s*now\.getTime\(\)\)\.startMs;/, 'Today KPI revenue must use getAdminOrderDateBounds(today) startMs');
    assert.match(adminJs, /const\s+createdMs\s*=\s*getAdminOrderCreatedMs\(o\);/, 'Today KPI revenue must use getAdminOrderCreatedMs fallback for snake_case/camelCase timestamps');
    assert.match(adminJs, /if\s*\(bounds\.startMs\s*<\s*\(now\s*-\s*50\s*\*\s*60\s*\*\s*60\s*\*\s*1000\)\)/, 'maybeAutoLoadHistoryForDate must inspect bounds.startMs for partially covered 52h window');

    // CSS & Dim Black styling
    assert.match(adminCss, /\.orders-date-bar\s*\{/);
    assert.match(adminCss, /\.orders-sort-wrap\s*\{/);
    assert.match(adminCss, /\.orders-date-summary-pill\s*\{[\s\S]*?white-space:\s*normal;/);
    assert.match(adminVibeCss, /body\.admin-body\s+#view-orders\s+\.orders-date-pill/);
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+#view-orders\s+\.orders-date-pill\.active/);
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\][\s\S]*?#view-orders\s+\.orders-sort-select\s*\{[\s\S]*?color-scheme:\s*dark;/);
  });
});
