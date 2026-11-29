import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildKitchenOrderSpeechText } from '../notificationService.js';

describe('KITCHEN ENHANCEMENTS, TERMINAL CARD GUARDS & UI POLISH', () => {
  const rootDir = process.cwd();
  const adminHtml = fs.readFileSync(path.join(rootDir, 'admin.html'), 'utf8');
  const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
  const adminCss = fs.readFileSync(path.join(rootDir, 'admin.css'), 'utf8');

  it('1. Collapsible order cards suppress wait timers on terminal orders and show clear items + action buttons when collapsed', () => {
    assert.match(
      adminJs,
      /const\s+isTerminalOrder\s*=\s*order\.status\s*===\s*'delivered'\s*\|\|\s*order\.status\s*===\s*'cancelled'\s*\|\|\s*order\.status\s*===\s*'undelivered'/,
      'admin.js must identify terminal orders (delivered, cancelled, undelivered)'
    );
    assert.match(
      adminJs,
      /if\s*\(\s*!isTerminalOrder\s*&&\s*assignedAt\s*>\s*0\s*\)/,
      'admin.js must suppress live rider wait badge on terminal orders'
    );
    assert.match(
      adminJs,
      /const\s+expandedOrderIds\s*=\s*new Set\(\)/,
      'admin.js must persist expanded order IDs across re-renders'
    );
    assert.match(
      adminJs,
      /class="order-items-scroll-box compact-items-scroll-box"/,
      'collapsed cards must reuse order-items-scroll-box (with combo item chips) instead of only an item count'
    );
    assert.match(
      adminJs,
      /compact-order-actions[\s\S]*?\$\{nextActionBtn\}/,
      'collapsed active cards must expose Start Preparing / Ready to Dispatch action buttons'
    );
    assert.match(
      adminJs,
      /\.btn-toggle-order-expand/,
      'admin.js must wire expand/collapse toggle button for order cards'
    );
    assert.match(
      adminCss,
      /body\.admin-body\s+\.orders-cards-container\s*\{[\s\S]*?align-items:\s*start;/,
      'admin.css must align orders grid to start so collapsed cards never stretch'
    );
  });

  it('2. Kitchen order feed stays uncluttered without extra Cook Tally strip', () => {
    assert.ok(
      !adminHtml.includes('id="kitchen-prep-tally-strip"'),
      'admin.html must not include #kitchen-prep-tally-strip'
    );
    assert.ok(
      !adminJs.includes('renderKitchenPrepTally'),
      'admin.js must not include removed renderKitchenPrepTally helper'
    );
  });

  it('3. Menu Out-of-Stock (86) filter pill tracks count and integrates with global dish grid', () => {
    assert.ok(
      adminHtml.includes('id="btn-admin-out-of-stock-filter"'),
      'admin.html must expose #btn-admin-out-of-stock-filter'
    );
    assert.ok(
      adminHtml.includes('id="admin-out-of-stock-count"'),
      'admin.html must expose #admin-out-of-stock-count badge counter'
    );
    assert.match(
      adminJs,
      /function\s+syncOutOfStockBadgeCount\s*\(/,
      'admin.js must compute live out-of-stock count badge'
    );
    assert.match(
      adminJs,
      /showingOutOfStockOnly/,
      'admin.js must track showingOutOfStockOnly toggle state'
    );
    assert.match(
      adminJs,
      /if\s*\(\s*showingOutOfStockOnly\s*\)\s*\{[\s\S]*?d\.inStock\s*===\s*false/,
      'renderGlobalDishes must filter to d.inStock === false when Out-of-Stock filter is active'
    );
    assert.match(
      adminJs,
      /function\s+buildAdminDishCardHtml\s*\(/,
      'admin.js must share one card template builder between category & global dish grids'
    );
  });

  it('4. Low-contrast inline orange button and gray Store Hours time preset styles are cleaned up into admin.css', () => {
    assert.ok(
      adminHtml.includes('class="btn btn-secondary btn-edit-all-photo" id="btn-open-edit-all-cat"'),
      'admin.html Edit "All" Photo button must use .btn-edit-all-photo class instead of inline #FB923C tint'
    );
    assert.doesNotMatch(
      adminHtml,
      /color:\s*#FB923C/i,
      'admin.html must no longer carry low-contrast inline #FB923C color'
    );
    assert.doesNotMatch(
      adminHtml,
      /class="btn-time-quick-(?:open|close)"[^>]*style="/i,
      'Store hours preset time buttons must use CSS rules rather than hardcoded gray #F3F4F6 inline styles'
    );
    assert.match(
      adminCss,
      /body\.admin-body\s+\.btn-edit-all-photo\s*\{/,
      'admin.css must style .btn-edit-all-photo'
    );
    assert.match(
      adminCss,
      /body\.admin-body\s+\.time-presets-pills\s+\.btn-time-quick-open/,
      'admin.css must style quick open/close time presets in FoodBliz palette'
    );
  });

  it('5. Order card speaker button speaks item names and combo sub-items aloud without alarm coupling', () => {
    const comboText = buildKitchenOrderSpeechText({
      id: '#QB-8617',
      items: [
        {
          name: 'Biryani Rice & 2 Piece Kebab',
          quantity: 1,
          comboItems: ['Biryani Rice', '2 Piece Chicken Kebab']
        },
        {
          name: 'Ceylon Parota',
          quantity: 2
        }
      ],
      kitchenNotes: 'Less spicy'
    });

    assert.equal(
      comboText,
      '1 Biryani Rice and 2 Piece Kebab, combo items: Biryani Rice, 2 Piece Chicken Kebab. 2 Ceylon Parota. Note: Less spicy'
    );

    const multiComboText = buildKitchenOrderSpeechText({
      id: '#QB-9001',
      items: [
        {
          name: 'Family Pack',
          quantity: 2,
          combo_items: ['Chicken Biryani', 'Kebab']
        }
      ]
    });
    assert.equal(multiComboText, '2 Family Pack, each combo includes: Chicken Biryani, Kebab');

    assert.match(adminJs, /btn-speak-order/, 'admin.js must render .btn-speak-order speaker buttons on cards');
    assert.match(adminJs, /toggleSpeakOrder\(/, 'admin.js must bind click handler to toggleSpeakOrder');
    assert.match(
      adminJs,
      /buildKitchenOrderSpeechText\(order,\s*\{\s*resolveComboParts:\s*resolveOrderItemComboItems\s*\}\)/,
      'admin.js must resolve catalog combo items when building spoken text'
    );
    assert.match(adminCss, /body\.admin-body\s+\.btn-speak-order\s*\{/, 'admin.css must style .btn-speak-order');
    const notifSrc = fs.readFileSync(path.join(rootDir, 'notificationService.js'), 'utf8');
    assert.match(notifSrc, /utterance\.volume\s*=\s*1\.0;/, 'TTS must pin Web Speech volume to maximum 1.0');
    assert.match(notifSrc, /function\s+setKitchenAlarmAudioDuck\s*\(/, 'TTS must duck alarm audio while reading order items');
  });

  it('6. Expanded header tools stay inside card bounds and collapsed Ready orders prominently show Release Rider', () => {
    assert.match(adminJs, /class="order-card-header-left"/, 'expanded card header must wrap left metadata cleanly');
    assert.match(adminJs, /class="expanded-header-tools"/, 'expanded card header must stack Speak + Collapse under status pill cleanly');
    assert.match(adminJs, /class="compact-rider-row/, 'collapsed active cards must render a dedicated rider strip');
    assert.match(
      adminJs,
      /btn-release-rider btn-compact-release[\s\S]*?Release Rider/,
      'collapsed Ready to Dispatch cards must prominently display Release Rider button'
    );
    assert.match(adminCss, /body\.admin-body\s+\.rider-wait-badge\s*\{[\s\S]*?white-space:\s*nowrap;/, 'wait badge must stay single-line');
    assert.match(
      adminCss,
      /\.btn-dish-card-delete\s+svg\s*\{\s*stroke:\s*#FFFFFF;/i,
      'dish delete SVG icon must stay white for high contrast on red background'
    );
    assert.match(
      adminJs,
      /function\s+stopActiveOrderSpeech\s*\(/,
      'admin.js must expose stopActiveOrderSpeech for lock/logout/expiry teardown'
    );
    assert.match(
      adminJs,
      /class="btn-kitchen-call-cust"\s+onclick="event\.stopPropagation\(\);"/,
      'doorstep Call Customer link must stopPropagation so collapsed cards do not accidentally expand'
    );
    assert.match(
      adminJs,
      /function\s+renderDishes\s*\(\)\s*\{\s*syncOutOfStockBadgeCount\(\);/,
      'renderDishes must refresh the Out-of-Stock badge count on every dish mutation'
    );
  });

  it('7. Kitchen alarm banner uses FoodBliz crimson bar UI with Bag code, pill STOP ALARM, and View Order', () => {
    assert.ok(adminHtml.includes('id="alarm-banner-bag-code"'), 'admin.html must expose #alarm-banner-bag-code');
    assert.ok(!adminHtml.includes('alarm-soundwave'), 'admin.html must omit legacy soundwave bars');
    assert.ok(!adminHtml.includes('Sounding Alarm...'), 'admin.html must omit legacy Sounding Alarm label');
    assert.match(
      adminCss,
      /\.kitchen-alarm-banner\s*\{[\s\S]*?position:\s*sticky;[\s\S]*?linear-gradient\(90deg,\s*#7F1D1D\s+0%,\s*#B91C1C\s+50%,\s*#DC2626\s+100%\)/,
      'admin.css must style .kitchen-alarm-banner as sticky FoodBliz crimson gradient bar'
    );
    assert.match(
      adminCss,
      /\.btn-stop-alarm\s*\{[\s\S]*?background:\s*#FFFFFF;[\s\S]*?color:\s*#B91C1C;/,
      'admin.css must style .btn-stop-alarm as white pill with #B91C1C label'
    );
    assert.match(
      adminJs,
      /function\s+syncAlarmBannerFields\s*\(order\)/,
      'admin.js must define syncAlarmBannerFields helper for bag code, customer, total, items, and queue count'
    );
  });

  it('8. Orders KPI row uses FoodBliz 7-tile compact layout with charcoal active state and amber label', () => {
    assert.match(
      adminCss,
      /\.orders-kpi-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*128px\)\);/,
      'admin.css must render all 7 status KPI tiles as compact boxes in one desktop row'
    );
    assert.match(
      adminCss,
      /body\.admin-body\s+\.orders-kpi-grid\s+\.kpi-card\.active\s*\{[\s\S]*?background:\s*#191817;/,
      'admin.css must style active KPI tile in #191817 charcoal'
    );
    assert.match(
      adminCss,
      /body\.admin-body\s+\.orders-kpi-grid\s+\.kpi-card\.active\s+\.kpi-label\s*\{[\s\S]*?color:\s*#F3B34F;/,
      'admin.css must style active KPI label in #F3B34F amber'
    );
  });

  it('9. Kitchen portal replaces Samsung top popup toast with bottom FoodBliz toast without affecting other portals', () => {
    assert.ok(!adminJs.includes('showSamsungToast'), 'admin.js must not invoke showSamsungToast');
    assert.ok(adminHtml.includes('kitchen-toast-container'), 'admin.html must tag #toast-container with kitchen-toast-container');
    assert.match(
      adminCss,
      /body\.admin-body\s+#toast-container\.kitchen-toast-container\s*\{[\s\S]*?bottom:\s*20px\s*!important;[\s\S]*?right:\s*20px\s*!important;/,
      'admin.css must position Kitchen toast at bottom-right so it never covers the top alarm banner'
    );
  });
});
