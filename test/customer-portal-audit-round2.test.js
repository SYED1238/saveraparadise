import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBackNavigationManager } from '../navigationBackService.js';

test('CUSTOMER PORTAL AUDIT ROUND 2 REGRESSION SUITE', async (t) => {
  const mainJs = fs.readFileSync('main.js', 'utf8');
  const dataServiceJs = fs.readFileSync('dataService.js', 'utf8');
  const styleCss = fs.readFileSync('style.css', 'utf8');

  await t.test('Bug 1: attachModalScrollBoundaryGuard handles nested scrollable cart-items-list and cart-drawer-footer', () => {
    assert.match(
      mainJs,
      /const resolveScrollTarget = \(target\) =>[\s\S]*?overflowY === 'auto' \|\| overflowY === 'scroll'[\s\S]*?node\.scrollHeight > node\.clientHeight \+ 1/,
      'attachModalScrollBoundaryGuard must resolve overflowing scrollable ancestors before falling back to cardEl'
    );
    assert.match(
      mainJs,
      /\.profile-addresses-list,\s*\.cart-items-list,\s*\.cart-drawer-footer,\s*\.my-orders-list/,
      'Fallback scroll selector must include .cart-items-list, .cart-drawer-footer, and .my-orders-list'
    );
    assert.match(styleCss, /\.cart-drawer\s*\{[\s\S]*?overflow:\s*hidden;/, 'Confirm .cart-drawer outer container keeps overflow: hidden');
    assert.match(styleCss, /\.cart-items-list\s*\{[\s\S]*?overflow-y:\s*auto;/, 'Confirm .cart-items-list handles inner scrolling');
  });

  await t.test('Bug 2: Modal-to-modal transitions pass skipHistoryBack=true so delayed popstate never closes the target modal', () => {
    assert.match(mainJs, /function closeOffersModal\(skipHistoryBack = false\)/, 'closeOffersModal must accept skipHistoryBack');
    assert.match(mainJs, /function closeOrderModal\(skipHistoryBack = false\)/, 'closeOrderModal must accept skipHistoryBack');
    assert.match(mainJs, /function closeAuthModal\(skipHistoryBack = false\)/, 'closeAuthModal must accept skipHistoryBack');
    assert.match(mainJs, /closeCategoryModal = function\(skipHistoryBack = false\)/, 'closeCategoryModal must accept skipHistoryBack');

    assert.match(
      mainJs,
      /function claimActivePromoCode\(\)\s*\{[\s\S]*?closeOffersModal\(true\);[\s\S]*?openCartDrawer\(\);/,
      'claimActivePromoCode must closeOffersModal(true) directly before openCartDrawer()'
    );
    assert.match(
      mainJs,
      /if \(navBtnOffers\)\s*\{[\s\S]*?closeOrderModal\(true\);[\s\S]*?closeCategoryModal\(true\);[\s\S]*?openOffersModal\(\);/,
      'navBtnOffers must bypass async history.back when closing sibling modals'
    );
    assert.match(
      mainJs,
      /if \(navBtnTrack\)\s*\{[\s\S]*?closeOffersModal\(true\);[\s\S]*?closeCategoryModal\(true\);[\s\S]*?openOrderModal\(null,\s*false\);/,
      'navBtnTrack must bypass async history.back when closing sibling modals'
    );
    assert.match(
      mainJs,
      /if \(navBtnCart\)\s*\{[\s\S]*?closeOffersModal\(true\);[\s\S]*?closeOrderModal\(true\);[\s\S]*?closeCategoryModal\(true\);[\s\S]*?openCartDrawer\(\);/,
      'navBtnCart must bypass async history.back when closing sibling modals'
    );

    // Runtime verification with mock window & NavigationBackManager:
    const listeners = {};
    let pushCount = 0;
    let backCount = 0;
    const prevWindow = globalThis.window;
    globalThis.window = {
      location: { href: 'http://localhost/' },
      history: {
        state: null,
        replaceState() {},
        pushState(state) {
          pushCount++;
          this.state = state;
        },
        back() {
          backCount++;
        }
      },
      addEventListener(type, fn) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      }
    };
    try {
      const nav = createBackNavigationManager('storefront');
      let offersOpen = false;
      let cartOpen = false;
      nav.pushStep('offers-modal', () => { offersOpen = false; });
      offersOpen = true;

      // Transition safely without history.back():
      offersOpen = false;
      nav.removeStepDirect('offers-modal');
      nav.pushStep('cart-drawer', () => { cartOpen = false; });
      cartOpen = true;

      assert.equal(backCount, 0, 'Synchronous modal transition must not schedule delayed history.back()');
      assert.equal(pushCount, 2);
      assert.equal(offersOpen, false);
      assert.equal(cartOpen, true);
      assert.equal(nav.isTopStep('cart-drawer'), true);
    } finally {
      globalThis.window = prevWindow;
    }
  });

  await t.test('Bug 3: dataService.setDefaultAddress awaits/thens the is_default:true Supabase update', () => {
    const fnStart = dataServiceJs.indexOf('setDefaultAddress(addressId');
    const fnEnd = dataServiceJs.indexOf('async syncUserAddressesFromSupabase', fnStart);
    const body = dataServiceJs.slice(fnStart, fnEnd);

    assert.match(body, /const applyDefaultRow = \(\) => \{[\s\S]*?\.update\(\{\s*is_default:\s*true\s*\}\)[\s\S]*?\.eq\('id',\s*addressId\)[\s\S]*?\.then\(/, 'is_default:true update must invoke .then()');
    assert.match(body, /\.update\(\{\s*is_default:\s*false\s*\}\)[\s\S]*?\.or\(filters\.join\(','\)\)[\s\S]*?\.then\(/, 'is_default:false update must chain applyDefaultRow inside .then()');
  });

  await t.test('Bug 4: initAuth awaits syncUserAddressesFromSupabase before checking addresses on quickbite_pending_checkout', () => {
    const initAuthStart = mainJs.indexOf('async function initAuth()');
    const initAuthEnd = mainJs.indexOf('supabase.auth.onAuthStateChange', initAuthStart);
    const initAuthHead = mainJs.slice(initAuthStart, initAuthEnd);

    assert.match(
      initAuthHead,
      /sessionStorage\.getItem\('quickbite_pending_checkout'\)\s*===\s*'true'[\s\S]*?await dataService\.syncUserAddressesFromSupabase\(session\.user\.id,\s*session\.user\.email\);[\s\S]*?const addresses = getCurrentAddresses\(\);/,
      'initAuth must await cloud address sync before checking addresses.length === 0'
    );
  });

  await t.test('Bug 5: initCategoryViewAll Escape handler stops immediate propagation so stepBack runs once', () => {
    const blockStart = mainJs.indexOf('// Escape key listener', mainJs.indexOf('initCategoryViewAll'));
    const block = mainJs.slice(blockStart, blockStart + 260);
    assert.match(block, /if \(e\.key === 'Escape' && isModalOpen\)\s*\{[\s\S]*?e\.preventDefault\(\);[\s\S]*?e\.stopImmediatePropagation\(\);[\s\S]*?closeCategoryModal\(\);/, 'Category modal Escape handler must stopImmediatePropagation');
  });

  await t.test('Bug 6: resolveOrderCustomerCoords rejects null, empty string, and (0,0) coordinates', () => {
    const fnStart = mainJs.indexOf('function resolveOrderCustomerCoords(order)');
    const fnEnd = mainJs.indexOf('function destroyTrackerLiveMap()', fnStart);
    const body = mainJs.slice(fnStart, fnEnd);

    assert.match(body, /const parseValidCoords = \(rawLat,\s*rawLng\) =>/, 'resolveOrderCustomerCoords must define parseValidCoords');
    assert.match(body, /if \(rawLat === null \|\| rawLat === undefined \|\| rawLat === ''\) return null;/, 'Must reject null/undefined/empty lat');
    assert.match(body, /\|\|\s*\(lat === 0 && lng === 0\)\)\s*return null;/, 'Must reject (0, 0) Null Island coords');
  });

  await t.test('Bug 7: Reorder checks closed Partner Corners & preserves cornerId; customized spice/sauce cart items stay distinct', () => {
    const addToCartStart = mainJs.indexOf('function addToCart(');
    const addToCartEnd = mainJs.indexOf('function removeFromCart(', addToCartStart);
    const addToCartBody = mainJs.slice(addToCartStart, addToCartEnd);
    assert.match(addToCartBody, /const totalDishQty = cart\.reduce/, 'addToCart must enforce aggregate dish cap across variants');
    assert.match(addToCartBody, /normOpt\(i\.spice\) === normOpt\(item\.spice\)/, 'addToCart must distinguish different spice customizations');
    assert.match(addToCartBody, /normOpt\(i\.sauce\) === normOpt\(item\.sauce\)/, 'addToCart must distinguish different sauce customizations');

    const updateQtyStart = mainJs.indexOf('function updateQuantity(');
    const updateQtyEnd = mainJs.indexOf('function saveCart(', updateQtyStart);
    const updateQtyBody = mainJs.slice(updateQtyStart, updateQtyEnd);
    assert.match(updateQtyBody, /removeFromCart\(id,\s*targetKey \|\| getCartEntryKey\(item\)\)/, 'Decreasing one variant to 0 must not delete sibling variants');

    const reorderStart = mainJs.indexOf("myOrdersList.querySelectorAll('[data-reorder-id]')");
    const reorderEnd = mainJs.indexOf('function openMyOrdersModal(', reorderStart);
    const reorderBody = mainJs.slice(reorderStart, reorderEnd);
    assert.match(reorderBody, /getDishClosedCornerInfo\(matchedCatalog\)/, 'Reorder must skip dishes from closed or disabled corners');
    assert.match(reorderBody, /\.\.\.\(matchedCatalog\.cornerId \? \{ cornerId: matchedCatalog\.cornerId \} : \{\}\)/, 'Reorder must preserve cornerId');
  });
});
