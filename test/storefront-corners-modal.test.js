import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

test('Storefront Navigation Bar shows Corners button while hiding corners everywhere else on the main page', () => {
  const indexHtml = readProjectFile('index.html');
  const mainJs = readProjectFile('main.js');
  const styleCss = readProjectFile('style.css');

  // 1. #nav-btn-corners is present and NOT hidden with inline display: none
  const capsuleBtnMatch = indexHtml.match(/<button[^>]*id="nav-btn-corners"[^>]*>/);
  assert.ok(capsuleBtnMatch, 'nav-btn-corners button must exist in index.html');
  assert.ok(!/display:\s*none/i.test(capsuleBtnMatch[0]), 'nav-btn-corners must be visible in navigation bar');

  // 2. Mobile drawer, inline storefront bar, and active banner stay hidden by default and parked on main page
  assert.match(indexHtml, /id="mobile-nav-corners"[^>]*style="display:\s*none;/);
  assert.match(indexHtml, /id="corners-storefront-bar"[^>]*style="display:\s*none;"/);
  assert.match(indexHtml, /id="active-corner-banner"[^>]*style="display:\s*none;"/);

  // 3. main.js keeps STOREFRONT_CORNERS_PARKED = true for main feed while keeping capsuleBtn visible
  assert.match(mainJs, /const STOREFRONT_CORNERS_PARKED = true/);
  assert.match(mainJs, /if\s*\(STOREFRONT_CORNERS_PARKED \|\| !isAnyEnabled \|\| enabledCorners\.length === 0\)\s*\{[\s\S]*?if\s*\(capsuleBtn\)\s*capsuleBtn\.style\.display\s*=\s*''/);
  assert.match(mainJs, /STOREFRONT_CORNERS_PARKED[\s\S]*?rawRecentDishes\.filter/);

  // 4. Responsive 6-tab floating capsule styles prevent label wrapping
  assert.match(styleCss, /\.capsule-label\s*\{[\s\S]*?white-space:\s*nowrap/);
});

test('Corners button opens a Live-Track-style modal displaying corner main images, preparing times, and fast in-modal menu', () => {
  const indexHtml = readProjectFile('index.html');
  const mainJs = readProjectFile('main.js');
  const styleCss = readProjectFile('style.css');

  // 1. Live-Track-style modal markup
  assert.match(indexHtml, /class="order-modal-backdrop corners-modal-backdrop"\s+id="corners-modal-backdrop"/);
  assert.match(indexHtml, /class="order-modal-card corners-modal-card"\s+id="corners-modal-card"/);
  assert.match(indexHtml, /class="modal-close-btn corners-modal-close"\s+id="corners-modal-close"/);
  assert.match(indexHtml, /class="order-modal-scroll-body corners-modal-scroll-body"\s+id="corners-modal-scroll-body"/);
  assert.match(indexHtml, /id="corners-modal-directory"/);
  assert.match(indexHtml, /id="corners-modal-list"/);
  assert.match(indexHtml, /id="corners-modal-detail"/);
  assert.match(indexHtml, /id="corners-modal-cart-bar"/);

  // 2. Styling for showcase cards, cover media, prep pill, fast dish rows & mini cart bar
  assert.match(styleCss, /\.corners-modal-backdrop\s*\{[\s\S]*?z-index:\s*2150/);
  assert.match(styleCss, /\.corner-showcase-card\b/);
  assert.match(styleCss, /\.corner-showcase-media\b/);
  assert.match(styleCss, /\.corner-showcase-prep-pill\b/);
  assert.match(styleCss, /\.corner-dish-row\b/);
  assert.match(styleCss, /\.corners-modal-cart-bar\b/);

  // 3. main.js wiring: click -> openCornersModal, backNav, scrollspy active highlight, cover image + prep time + in-modal ordering
  assert.match(mainJs, /function openCornersModal\(/);
  assert.match(mainJs, /function closeCornersModal\(/);
  assert.match(mainJs, /function renderCornersModal\(/);
  assert.match(mainJs, /function syncCornersModalCartUI\(/);
  assert.match(mainJs, /backNav\.pushStep\('corners-modal'/);
  assert.match(mainJs, /cornersModalBackdrop\.classList\.contains\('open'\)[\s\S]*?setActiveCapsuleBtn\(navBtnCorners\)/);
  assert.match(mainJs, /dataService\.sanitizeCornerImageUrl\(corner\.image,\s*mainImgUrl\)/);
  assert.match(mainJs, /resolveCornerPrepTimeRange\(corner,\s*mainPrepRange\)/);
  assert.match(mainJs, /corner-showcase-prep-pill/);
  assert.match(mainJs, /corners-modal-back-btn/);
  assert.match(mainJs, /btn-corners-view-cart/);
});

test('Storefront Corners Modal connects live with Main Kitchen & backend across tabs and Dual-API fresh=1 queries', async () => {
  const mainJs = readProjectFile('main.js');
  const dataServiceJs = readProjectFile('dataService.js');
  const apiAdminStore = (await import('../api/admin-store.js')).default;
  const { onRequest: cfAdminStore } = await import('../functions/api/admin-store.js');

  // 1. Both API trees honor ?fresh=1 with no-store Cache-Control so newly enabled Main Kitchen corners show immediately
  const prevTestCorners = globalThis.__TEST_CORNERS__;
  const prevTestMainImg = globalThis.__TEST_MAIN_CORNER_IMAGE__;
  globalThis.__TEST_CORNERS__ = [
    {
      id: 'ice-creame',
      name: 'ice creame',
      corner_type: 'outside',
      is_enabled_by_kitchen: true,
      is_open_by_corner: true,
      image: '/api/r2-image?key=dishes%2Fcorner_sample.jpeg'
    }
  ];
  globalThis.__TEST_MAIN_CORNER_IMAGE__ = '/api/r2-image?key=corners%2Fmain_corner.png';

  try {
    const headers = {};
    let status = 200;
    let body = null;
    await apiAdminStore(
      { method: 'GET', url: '/api/admin-store?action=public_corners&fresh=1', query: { action: 'public_corners', fresh: '1' }, headers: {} },
      {
        setHeader: (k, v) => { headers[k] = v; },
        status: (c) => { status = c; return { json: (b) => { body = b; } }; }
      }
    );
    assert.equal(status, 200);
    assert.match(headers['Cache-Control'], /no-store/);
    assert.equal(body.corners.length, 1);
    assert.equal(body.corners[0].id, 'ice-creame');
    assert.equal(body.mainCornerImage, '/api/r2-image?key=corners%2Fmain_corner.png');

    const cfRes = await cfAdminStore({
      request: new Request('https://saveraparadise.com/api/admin-store?action=public_corners&fresh=1'),
      env: {}
    });
    assert.equal(cfRes.status, 200);
    assert.match(cfRes.headers.get('Cache-Control'), /no-store/);
    const cfJson = await cfRes.json();
    assert.equal(cfJson.corners.length, 1);
    assert.equal(cfJson.corners[0].id, 'ice-creame');
  } finally {
    globalThis.__TEST_CORNERS__ = prevTestCorners;
    globalThis.__TEST_MAIN_CORNER_IMAGE__ = prevTestMainImg;
  }

  // 2. dataService invalidates cornersCache across BroadcastChannel, storage, and tab resume
  assert.match(dataServiceJs, /data\.type === 'corners'[\s\S]*?this\.cornersCache = null/);
  assert.match(dataServiceJs, /STORAGE_KEYS\.CORNERS \|\| e\.key === 'quickbite_corners_sync'/);
  assert.match(dataServiceJs, /this\.fetchPublicCorners\(true\)/);

  // 3. main.js matches Main Kitchen corner dishes by cornerId or corner category and live-syncs on open
  assert.match(mainJs, /function getCornerDishesForStorefront\(/);
  assert.match(mainJs, /cornerCatKeys\.has\(dCat\)/);
  assert.match(mainJs, /dataService\.fetchPublicCorners\(true\)/);
  assert.match(mainJs, /dataService\.syncCategoriesFromSupabase\(true\)/);
  assert.match(mainJs, /dataService\.syncDishesFromSupabase\(true\)/);
  assert.match(mainJs, /e\.key === 'quickbite_corners' \|\| e\.key === 'quickbite_corners_sync'/);
  assert.match(mainJs, /e\.detail\?\.type === 'corners'/);

  // 4. Main Kitchen reload syncs corners and Dual-API save_corner unlocks isEnabledByKitchen
  const adminJs = readProjectFile('admin.js');
  assert.match(adminJs, /function syncAdminCorners\(\)\s*\{[\s\S]*?dataService\.listCorners\(\)/);
  assert.match(adminJs, /checkAdminSession\(\)[\s\S]*?syncAdminCorners\(\)/);
  const { createAdminToken } = await import('../api/_auth.js');
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_key_1234';
  try {
    const adminToken = createAdminToken('admin');
    const togglePayload = {
      action: 'save_corner',
      corner: {
        id: 'ice-creame',
        name: 'ice creame',
        cornerType: 'outside',
        isEnabledByKitchen: false,
        is_enabled_by_kitchen: true,
        isOpenByCorner: true
      }
    };
    let saveStatus = 0;
    let saveBody = null;
    await apiAdminStore(
      { method: 'POST', url: '/api/admin-store', headers: { authorization: `Bearer ${adminToken}` }, body: togglePayload },
      {
        setHeader: () => {},
        status: (c) => { saveStatus = c; return { json: (b) => { saveBody = b; } }; }
      }
    );
    assert.equal(saveStatus, 200);
    assert.equal(saveBody?.corner?.isEnabledByKitchen, true);

    const cfSaveRes = await cfAdminStore({
      request: new Request('https://saveraparadise.com/api/admin-store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(togglePayload)
      }),
      env: { SESSION_SECRET: process.env.SESSION_SECRET }
    });
    assert.equal(cfSaveRes.status, 200);
    const cfSaveJson = await cfSaveRes.json();
    assert.equal(cfSaveJson?.corner?.isEnabledByKitchen, true);
  } finally {
    process.env.SESSION_SECRET = prevSecret;
  }
});

test('Corner Page opens as a full-screen storefront view with main-menu .recipe-card food tiles and synced steppers', () => {
  const indexHtml = readProjectFile('index.html');
  const styleCss = readProjectFile('style.css');
  const mainJs = readProjectFile('main.js');

  // 1. Dedicated full-screen Corner Page DOM structure
  assert.match(indexHtml, /<section class="corner-page-view" id="corner-page-view"/);
  assert.match(indexHtml, /id="btn-corner-page-back"/);
  assert.match(indexHtml, /id="btn-corner-page-switch"/);
  assert.match(indexHtml, /id="btn-corner-page-cart"/);
  assert.match(indexHtml, /id="corner-page-hero"/);
  assert.match(indexHtml, /id="corner-page-search-input"/);
  assert.match(indexHtml, /id="corner-page-cats"/);
  assert.match(indexHtml, /class="recipe-grid corner-page-grid" id="corner-page-grid"/);
  assert.match(indexHtml, /id="corner-page-cart-bar"/);
  assert.match(indexHtml, /id="btn-corner-page-view-cart"/);

  // 2. Style.css styles full-screen Corner Page below modals & shares main .recipe-card tile design
  assert.match(styleCss, /\.corner-page-view\s*\{[\s\S]*?z-index:\s*2120/);
  assert.match(styleCss, /body\.corner-page-open \.mobile-floating-bar/);
  assert.match(styleCss, /\.corner-recipe-card\s*\{[\s\S]*?border-radius:\s*26px;[\s\S]*?aspect-ratio:\s*3\.4 \/ 4\.4/);
  assert.match(styleCss, /\.corner-cat-circle-wrap\s*\{[\s\S]*?width:\s*58px;[\s\S]*?height:\s*58px;[\s\S]*?flex-shrink:\s*0;[\s\S]*?border-radius:\s*50%/);
  assert.match(styleCss, /\.corner-page-cats\s*\{[\s\S]*?padding:\s*10px 6px 10px/);

  // 3. main.js renders main food tiles, round category balls, syncs .corner-recipe-card steppers, wires openCornerPage & #corner= hash
  assert.match(mainJs, /function buildCornerDishTileHtml\(/);
  assert.match(mainJs, /function renderCornerPage\(/);
  assert.match(mainJs, /function openCornerPage\(/);
  assert.match(mainJs, /function closeCornerPage\(/);
  assert.match(mainJs, /function syncCornerPageCartUI\(/);
  assert.match(mainJs, /function getDishClosedCornerInfo\(/);
  assert.match(mainJs, /const resolveCornerDishCatKey = \(dish, catObj\) =>/);
  assert.match(mainJs, /if \(returnToDir && cornersModalBackdrop\) \{\s*closeCornerPageInternal\(\);\s*openCornersModal\(null, false\);/);
  assert.match(mainJs, /\.\.\.\(activeDetailItem\.cornerId \? \{ cornerId: activeDetailItem\.cornerId \} : \{\}\)/);
  assert.match(mainJs, /if \(added !== false\) \{\s*closeFoodDetail\(\);/);
  assert.match(mainJs, /class="corner-cat-circle-item \$\{isActive \? 'active' : ''\}"[\s\S]*?data-corner-page-cat="/);
  assert.match(mainJs, /class="corner-cat-circle-img\$\{roundClass\}"/);
  assert.match(mainJs, /'corner-recipe-card'[\s\S]*?class="\$\{extraClasses\}"/);
  assert.match(mainJs, /document\.querySelectorAll\('\.corner-recipe-card'\)/);
  assert.match(mainJs, /if \(typeof updateMenuCardSteppers === 'function'\) updateMenuCardSteppers\(\)/);
  assert.match(mainJs, /backNav\.pushStep\('corner-page'/);
  assert.match(mainJs, /cornerPageView && cornerPageView\.classList\.contains\('open'\)/);
  assert.match(mainJs, /#corner=/);
});

test('Corner Page back button clears corner-page backNav step and address modal re-evaluates checkout COD eligibility', () => {
  const mainJs = readProjectFile('main.js');
  assert.match(
    mainJs,
    /if \(returnToDir && cornersModalBackdrop\) \{\s*closeCornerPageInternal\(\);\s*openCornersModal\(null, false\);\s*if \(backNav && typeof backNav\.removeStepDirect === 'function'\) \{\s*backNav\.removeStepDirect\('corner-page'\);\s*\}/
  );
  assert.match(
    mainJs,
    /if \(backNav\.isTopStep\('address-modal'\)\) \{\s*backNav\.stepBack\(\);\s*refreshCheckoutCodEligibility\(\);\s*\}/
  );
});

test('Corners modal uses zero-blur GPU-composited origin-anchored dark bottom sheet without header overlap', () => {
  const indexHtml = readProjectFile('index.html');
  const styleCss = readProjectFile('style.css');
  const mainJs = readProjectFile('main.js');

  // 1. Top drag handle pill inside #corners-modal-card
  assert.match(indexHtml, /id="corners-modal-card"[\s\S]*?class="corners-sheet-drag-bar"\s+id="corners-sheet-drag-bar"[\s\S]*?class="corners-sheet-drag-pill"/);

  // 2. Zero-blur backdrop scrim + opacity-only 180ms transition
  assert.match(styleCss, /\.corners-modal-backdrop\s*\{[\s\S]*?background:\s*rgba\(8,\s*8,\s*10,\s*0\.78\)[\s\S]*?backdrop-filter:\s*none;[\s\S]*?transition:\s*opacity 180ms ease-out/);

  // 3. Dark luxury surface, origin-anchored 34% 100% spring reveal, no permanent will-change
  assert.match(styleCss, /\.corners-modal-card\s*\{[\s\S]*?background:\s*#161412;[\s\S]*?border:\s*1px solid rgba\(255,\s*198,\s*128,\s*0\.16\);[\s\S]*?transform-origin:\s*34%\s*100%;[\s\S]*?transform:\s*translate3d\(0,\s*44px,\s*0\)\s*scale\(0\.9\);[\s\S]*?transition:\s*transform 260ms cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\),\s*opacity 260ms cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);[\s\S]*?will-change:\s*auto;/);
  assert.match(styleCss, /\.corners-modal-backdrop\.open \.corners-modal-card\s*\{[\s\S]*?opacity:\s*1;[\s\S]*?transform:\s*translate3d\(0,\s*0,\s*0\)\s*scale\(1\);/);
  assert.match(styleCss, /\.corners-modal-backdrop\.is-animating \.corners-modal-card\s*\{[\s\S]*?will-change:\s*transform,\s*opacity;/);

  // 4. Mobile bottom sheet (max-width: 768px) + safe-area padding + header close-button clearance
  assert.match(styleCss, /@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?\.corners-modal-backdrop\s*\{[\s\S]*?align-items:\s*flex-end;[\s\S]*?padding:\s*0;[\s\S]*?\.corners-modal-card\s*\{[\s\S]*?border-radius:\s*26px 26px 0 0;[\s\S]*?max-height:\s*88dvh;[\s\S]*?env\(safe-area-inset-bottom/);
  assert.match(styleCss, /\.corners-modal-header\s*\{[\s\S]*?padding:\s*18px 46px 16px;/);
  assert.match(styleCss, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.corners-modal-header\s*\{[\s\S]*?padding:\s*24px 12px 14px;/);

  // 5. Staggered card entrance (35ms step capped at 5 cards) & reduced motion support
  assert.match(styleCss, /@keyframes cornersCardEnter[\s\S]*?translate3d\(0,\s*14px,\s*0\)/);
  assert.match(styleCss, /\.corner-showcase-card:nth-child\(2\)\s*\{\s*animation-delay:\s*35ms;\s*\}/);
  assert.match(styleCss, /\.corner-showcase-card:nth-child\(5\)\s*\{\s*animation-delay:\s*140ms;\s*\}/);
  assert.match(styleCss, /\.corner-showcase-card:nth-child\(n\+6\)\s*\{\s*animation-delay:\s*140ms;\s*\}/);
  assert.match(styleCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.corners-modal-card/);

  // 6. JS swipe-down-to-close guarded by scrollTop === 0 and animation will-change cleanup
  assert.match(mainJs, /function finishCornersModalAnimation\(/);
  assert.match(mainJs, /function beginCornersModalAnimation\(/);
  assert.match(mainJs, /cornersModalScrollBody\.scrollTop !== 0/);
  assert.match(mainJs, /#corners-sheet-drag-bar,\s*\.corners-modal-header/);
});
