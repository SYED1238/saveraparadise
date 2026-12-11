import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function createMockClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...tokens) {
      tokens.forEach((t) => set.add(t));
    },
    remove(...tokens) {
      tokens.forEach((t) => set.delete(t));
    },
    toggle(token, force) {
      if (force === undefined) {
        if (set.has(token)) { set.delete(token); return false; }
        set.add(token); return true;
      }
      if (force) { set.add(token); return true; }
      set.delete(token); return false;
    },
    contains(token) {
      return set.has(token);
    },
    [Symbol.iterator]() {
      return set.values();
    }
  };
}

function createMockElement(id, extraClasses = []) {
  return {
    id,
    hidden: false,
    style: { overflow: '', display: '' },
    classList: createMockClassList(extraClasses)
  };
}

function loadSyncPageScrollLockFromMain() {
  const mainJs = readProjectFile('main.js');
  const startIdx = mainJs.indexOf('const SCROLL_LOCK_OVERLAY_SPECS = [');
  const endIdx = mainJs.indexOf('// Adaptive Performance Confetti Dispatcher');
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'SCROLL_LOCK_OVERLAY_SPECS and syncPageScrollLock must exist in main.js');

  const snippet = mainJs
    .slice(startIdx, endIdx)
    .replace('export function syncPageScrollLock', 'function syncPageScrollLock');

  const sandbox = {
    window: undefined,
    document: undefined,
    Array,
    Set,
    Boolean
  };
  vm.runInNewContext(`${snippet}\nthis.__syncPageScrollLock = syncPageScrollLock;`, sandbox);
  assert.equal(typeof sandbox.__syncPageScrollLock, 'function');
  return sandbox.__syncPageScrollLock;
}

function createMockDocument(modalIds) {
  const elements = new Map();
  for (const id of modalIds) {
    elements.set(id, createMockElement(id));
  }
  const body = createMockElement('body');
  const documentElement = createMockElement('html');

  return {
    body,
    documentElement,
    hidden: false,
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelectorAll() {
      return [...elements.values()].filter((el) => el.classList.contains('open'));
    }
  };
}

describe('Customer Portal Scroll-Lock Manager, Observer & Mobile GPU Hardening', () => {
  it('1. syncPageScrollLock() locks html + body when any modal opens and clears both + stale classes when closed', () => {
    const syncPageScrollLock = loadSyncPageScrollLockFromMain();
    const doc = createMockDocument([
      'cat-viewall-modal',
      'food-detail-backdrop',
      'cart-drawer',
      'cart-drawer-backdrop',
      'corners-modal-backdrop',
      'corner-page-view',
      'offers-modal-backdrop',
      'order-modal-backdrop',
      'modal-my-orders-backdrop',
      'modal-checkout-backdrop',
      'modal-address-backdrop',
      'auth-modal-backdrop',
      'avatar-modal-backdrop',
      'gender-prompt-backdrop',
      'delete-account-modal-backdrop',
      'pwa-install-modal-backdrop'
    ]);

    // Open cart drawer -> locks both body and documentElement + cart-drawer-open class
    doc.getElementById('cart-drawer').classList.add('open');
    doc.getElementById('cart-drawer-backdrop').classList.add('open');
    assert.equal(syncPageScrollLock(doc), true);
    assert.equal(doc.body.style.overflow, 'hidden');
    assert.equal(doc.documentElement.style.overflow, 'hidden');
    assert.equal(doc.body.classList.contains('cart-drawer-open'), true);
    assert.equal(doc.documentElement.classList.contains('cart-drawer-open'), true);

    // Open checkout modal on top, then close cart drawer -> still locked because checkout is open
    doc.getElementById('modal-checkout-backdrop').classList.add('open');
    doc.getElementById('cart-drawer').classList.remove('open');
    doc.getElementById('cart-drawer-backdrop').classList.remove('open');
    assert.equal(syncPageScrollLock(doc), true);
    assert.equal(doc.body.classList.contains('cart-drawer-open'), false);
    assert.equal(doc.documentElement.classList.contains('cart-drawer-open'), false);
    assert.equal(doc.body.classList.contains('checkout-modal-open'), true);
    assert.equal(doc.body.style.overflow, 'hidden');
    assert.equal(doc.documentElement.style.overflow, 'hidden');

    // Close checkout modal while stale *-modal-open classes are artificially present -> clears everything
    doc.getElementById('modal-checkout-backdrop').classList.remove('open');
    doc.body.classList.add('auth-modal-open', 'food-modal-open', 'custom-modal-open');
    doc.documentElement.classList.add('my-orders-modal-open', 'cart-drawer-open');
    assert.equal(syncPageScrollLock(doc), false);
    assert.equal(doc.body.style.overflow, '');
    assert.equal(doc.documentElement.style.overflow, '');
    assert.equal(doc.body.classList.contains('checkout-modal-open'), false);
    assert.equal(doc.body.classList.contains('auth-modal-open'), false);
    assert.equal(doc.body.classList.contains('food-modal-open'), false);
    assert.equal(doc.body.classList.contains('custom-modal-open'), false);
    assert.equal(doc.documentElement.classList.contains('my-orders-modal-open'), false);
    assert.equal(doc.documentElement.classList.contains('cart-drawer-open'), false);
  });

  it('2. syncPageScrollLock() runs defensively on popstate, pageshow, and visibilitychange in main.js', () => {
    const syncPageScrollLock = loadSyncPageScrollLockFromMain();
    const mainJs = readProjectFile('main.js');

    // Verify all scattered manual overflow toggles were replaced with syncPageScrollLock()
    const overflowAssignments = mainJs.match(/document\.(body|documentElement)\.style\.overflow\s*=/g) || [];
    assert.equal(
      overflowAssignments.length,
      0,
      'main.js must not mutate document.body.style.overflow or document.documentElement.style.overflow outside syncPageScrollLock()'
    );

    // Verify defensive lifecycle hooks exist in main.js
    assert.match(mainJs, /document\.addEventListener\('visibilitychange',\s*\(\)\s*=>\s*\{[\s\S]*?\}\s*else\s*\{\s*syncPageScrollLock\(\);/);
    assert.match(mainJs, /window\.addEventListener\('popstate',\s*\(\)\s*=>\s*\{\s*syncPageScrollLock\(\);/);
    assert.match(mainJs, /window\.addEventListener\('pageshow',\s*\(evt\)\s*=>\s*\{\s*syncPageScrollLock\(\);/);

    // Simulate interrupted back navigation / app switch leaving stuck html+body overflow
    const doc = createMockDocument(['auth-modal-backdrop', 'order-modal-backdrop']);
    const listeners = {};
    const mockWin = {
      addEventListener(evt, fn) {
        listeners[evt] = listeners[evt] || [];
        listeners[evt].push(fn);
      }
    };
    mockWin.addEventListener('popstate', () => syncPageScrollLock(doc));
    mockWin.addEventListener('pageshow', () => syncPageScrollLock(doc));
    mockWin.addEventListener('visibilitychange', () => {
      if (!doc.hidden) syncPageScrollLock(doc);
    });

    // Simulate stuck overflow after popstate when all modals are closed
    doc.body.style.overflow = 'hidden';
    doc.documentElement.style.overflow = 'hidden';
    doc.documentElement.classList.add('auth-modal-open');
    listeners.popstate.forEach((fn) => fn());
    assert.equal(doc.body.style.overflow, '');
    assert.equal(doc.documentElement.style.overflow, '');
    assert.equal(doc.documentElement.classList.contains('auth-modal-open'), false);

    // Simulate stuck overflow cleared on pageshow
    doc.body.style.overflow = 'hidden';
    doc.documentElement.style.overflow = 'hidden';
    listeners.pageshow.forEach((fn) => fn({ persisted: true }));
    assert.equal(doc.body.style.overflow, '');
    assert.equal(doc.documentElement.style.overflow, '');

    // Simulate stuck overflow cleared on visibilitychange when returning to visible
    doc.body.style.overflow = 'hidden';
    doc.documentElement.style.overflow = 'hidden';
    doc.hidden = false;
    listeners.visibilitychange.forEach((fn) => fn());
    assert.equal(doc.body.style.overflow, '');
    assert.equal(doc.documentElement.style.overflow, '');
  });

  it('3. initImageSkeletonSystem() batches via requestAnimationFrame and ignores non-element/timer updates; swipe listeners clean up on blur/visibilitychange', () => {
    const mainJs = readProjectFile('main.js');
    assert.match(
      mainJs,
      /function initImageSkeletonSystem\(\)[\s\S]*?getElementsByTagName\('img'\)\.length\s*===\s*0[\s\S]*?requestAnimationFrame[\s\S]*?if\s*\(!node\s*\|\|\s*node\.nodeType\s*!==\s*1\)\s*continue;/
    );
    assert.match(
      mainJs,
      /function removeGlobalListeners\(\)[\s\S]*?window\.removeEventListener\('touchmove',\s*onPointerMove\);[\s\S]*?window\.removeEventListener\('blur',\s*onDragInterrupted\);[\s\S]*?document\.removeEventListener\('visibilitychange',\s*onVisibilityInterrupted\);/
    );
    assert.match(mainJs, /window\.addEventListener\('blur',\s*onDragInterrupted\);/);
  });

  it('4. style.css removes heavy backdrop-filter blurs on mobile modal backdrops, dish cards, and repeating items', () => {
    const styleCss = readProjectFile('style.css');
    const mobilePerfBlockMatch = styleCss.match(
      /MOBILE GPU SCROLL & MODAL COMPOSITING OPTIMIZATION[\s\S]*?@media\s*\(max-width:\s*768px\)\s*\{([\s\S]*?)\}\s*$/
    );
    assert.ok(mobilePerfBlockMatch, 'style.css must include the mobile GPU compositing optimization media query');
    const block = mobilePerfBlockMatch[1];

    for (const sel of [
      '.cat-viewall-backdrop',
      '.cat-viewall-panel',
      '.cart-drawer-backdrop',
      '.order-modal-backdrop',
      '.food-modal-backdrop',
      '.auth-modal-backdrop',
      '.checkout-modal-backdrop',
      '.my-orders-modal-backdrop',
      '.card-portion-pills',
      '.recent-order-badge',
      '.recipe-card-stock-pill',
      '.recipe-card-schedule-pill',
      '.unlocked-bar-inner',
      '.toast'
    ]) {
      assert.ok(block.includes(sel), `Mobile GPU optimization block must cover ${sel}`);
    }

    // At most 2 lightweight top-level chrome elements retain subtle blur(8px) in mobile block
    const blurMatches = block.match(/backdrop-filter:\s*blur\(8px\)/g) || [];
    // Each element has backdrop-filter + -webkit-backdrop-filter = 2 declarations per element -> <= 4 lines (2 elements)
    assert.ok(blurMatches.length <= 4 && blurMatches.length >= 2, 'Only top-level chrome (.floating-capsule, .corner-page-topbar) may keep subtle blur(8px) on mobile');
  });
});
