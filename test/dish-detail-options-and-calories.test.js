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

test('Dish Details module maintains Dual-API byte-for-byte parity and smart category-aware defaults', async () => {
  const nodeModuleText = readProjectFile('api/_dishDetails.js');
  const cfModuleText = readProjectFile('functions/api/_dishDetails.js');
  assert.equal(nodeModuleText, cfModuleText, 'api/_dishDetails.js and functions/api/_dishDetails.js must be identical');

  const {
    parseCaloriesNumber,
    formatCaloriesValue,
    estimateDishCalories,
    normalizeDetailOptions,
    resolveDishDetailPresentation
  } = await import('../api/_dishDetails.js');

  assert.equal(parseCaloriesNumber('260 kcal'), 260);
  assert.equal(parseCaloriesNumber('310'), 310);
  assert.equal(parseCaloriesNumber(''), null);
  assert.equal(formatCaloriesValue(260), '260 kcal');

  // 1. Milkshakes / Juices / Ice Creams / Rotis hide Spice & Sauce by default and never show chicken ingredients
  const chikku = resolveDishDetailPresentation({
    id: 'item-juice-chikku-sapota',
    name: 'Chikku Sapota',
    category: 'special-juices-milkshakes',
    categoryName: 'Special Juices & Milkshakes'
  });
  assert.equal(chikku.calories, '260 kcal');
  assert.equal(chikku.showSpice, false);
  assert.equal(chikku.showSauce, false);
  assert.deepEqual(chikku.spices, []);
  assert.deepEqual(chikku.sauces, []);
  assert.equal(chikku.showIngredients, true);
  assert.ok(!chikku.ingredients.some(i => /chicken|herb dredge/i.test(i)), 'Milkshake ingredients must never mention chicken');

  const watermelon = resolveDishDetailPresentation({
    name: 'Watermelon',
    category: 'fresh-juices',
    categoryName: 'Fresh Juices'
  });
  assert.equal(watermelon.calories, '110 kcal');
  assert.equal(watermelon.showSpice, false);
  assert.equal(watermelon.showSauce, false);

  const butterNaan = resolveDishDetailPresentation({
    name: 'Butter Naan',
    category: 'roti-items',
    categoryName: 'Roti & Breads'
  });
  assert.equal(butterNaan.calories, '240 kcal');
  assert.equal(butterNaan.showSpice, false);
  assert.equal(butterNaan.showSauce, false);

  // 2. Savory dishes (including "Lemon Chicken") stay savory with Spice & Dip enabled
  const lemonChicken = resolveDishDetailPresentation({
    name: 'Lemon Chicken',
    category: 'chinese-dry',
    categoryName: 'Chinese Dry'
  });
  assert.equal(lemonChicken.calories, '420 kcal');
  assert.equal(lemonChicken.showSpice, true);
  assert.equal(lemonChicken.showSauce, true);

  // 3. Explicit admin overrides (e.g. turning Sugar/Ice options ON for a milkshake, or hiding dip on BBQ)
  const customizedShake = resolveDishDetailPresentation({
    name: 'Cold Coffee',
    category: 'special-juices-milkshakes',
    calories: '215 kcal',
    detailOptions: normalizeDetailOptions({
      showSpice: true,
      spiceLabel: 'Sugar Level',
      spiceOptions: ['Normal Sugar', 'Less Sugar', 'No Added Sugar'],
      showSauce: false,
      showIngredients: true,
      ingredients: ['Espresso Shot', 'Chilled Milk']
    })
  });
  assert.equal(customizedShake.calories, '215 kcal');
  assert.equal(customizedShake.showSpice, true);
  assert.equal(customizedShake.spiceLabel, 'Sugar Level');
  assert.deepEqual(customizedShake.spices, ['Normal Sugar', 'Less Sugar', 'No Added Sugar']);
  assert.equal(customizedShake.showSauce, false);
  assert.deepEqual(customizedShake.ingredients, ['Espresso Shot', 'Chilled Milk']);

  // 4. Empty/default normalizeDetailOptions collapses cleanly to null
  assert.equal(normalizeDetailOptions({ showSpice: null, spiceOptions: [], ingredients: '' }), null);
  assert.equal(estimateDishCalories({ name: 'Chicken Biryani', category: 'biryani' }), '620 kcal');
});

test('Admin Menu Settings exposes kcal adding buttons and Food Detail option toggles wired through Dual-API', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminJs = readProjectFile('admin.js');
  const nodeAdminStore = readProjectFile('api/admin-store.js');
  const cfAdminStore = readProjectFile('functions/api/admin-store.js');
  const dataServiceJs = readProjectFile('dataService.js');

  // 1. No hardcoded 560 kcal default in admin.html or admin.js
  assert.doesNotMatch(adminHtml, /id="dish-calories-input"[^>]*value="560 kcal"/);
  assert.doesNotMatch(adminJs, /dishCaloriesInput\.value\s*=\s*['"]560 kcal['"]/);
  assert.doesNotMatch(adminJs, /dishCaloriesInput\.value\s*=\s*dish\.calories\s*\|\|\s*['"]560 kcal['"]/);

  // 2. Calorie Auto-Guess & +kcal adding buttons exist in admin.html & wired in admin.js
  assert.ok(adminHtml.includes('id="btn-dish-kcal-auto"'));
  assert.ok(adminHtml.includes('id="btn-dish-kcal-add-50"'));
  assert.ok(adminHtml.includes('id="btn-dish-kcal-add-100"'));
  assert.match(adminHtml, /data-kcal-delta="50"/);
  assert.match(adminHtml, /data-kcal-delta="-50"/);
  assert.match(adminJs, /estimateDishCalories\(/);
  assert.match(adminJs, /btnDishKcalAuto\.addEventListener\('click'/);

  // 3. Per-dish Spice / Sauce / Ingredients option controls exist in admin.html & admin.js
  assert.ok(adminHtml.includes('id="dish-detail-options-box"'));
  assert.ok(adminHtml.includes('id="dish-spice-mode"'));
  assert.ok(adminHtml.includes('id="dish-sauce-mode"'));
  assert.ok(adminHtml.includes('id="dish-ingredients-mode"'));
  assert.ok(adminHtml.includes('id="dish-spice-label-input"'));
  assert.ok(adminHtml.includes('id="dish-sauce-label-input"'));
  assert.match(adminJs, /function populateDishDetailOptionsEditor\(/);
  assert.match(adminJs, /function readDishDetailOptionsFromEditor\(/);

  // 4. Dual-API admin-store & dataService handle detail_options with missing-column fallback
  for (const apiText of [nodeAdminStore, cfAdminStore]) {
    assert.match(apiText, /'detail_options'/);
    assert.match(apiText, /normalizeDetailOptions/);
    assert.match(apiText, /delete (?:dish|updates|upsertPayload)\.detail_options/);
  }
  assert.match(dataServiceJs, /detail_options:\s*newDish\.detailOptions\s*\|\|\s*null/);
  assert.match(dataServiceJs, /detail_options:\s*dDetailOptions\s*\|\|\s*null/);
});

test('Storefront Food Detail modal places header outside scroll body, resets scrollTop, and hides disabled customization groups', () => {
  const indexHtml = readProjectFile('index.html');
  const styleCss = readProjectFile('style.css');
  const mainJs = readProjectFile('main.js');

  // 1. Non-overlapping header placed before #food-detail-body
  assert.match(indexHtml, /class="sheet-drag-handle-bar food-modal-sheet-header"[\s\S]*?id="food-modal-close"[\s\S]*?id="food-modal-fav-btn"[\s\S]*?class="food-modal-body"\s+id="food-detail-body"/);
  assert.match(styleCss, /\.food-modal-sheet-header\s*\{[\s\S]*?flex-shrink:\s*0;[\s\S]*?z-index:\s*15;/);

  // 2. Customization group wrappers exist and main.js toggles visibility & omits hidden spice/sauce from cart
  assert.ok(indexHtml.includes('id="detail-spice-group-wrap"'));
  assert.ok(indexHtml.includes('id="detail-sauce-group-wrap"'));
  assert.ok(indexHtml.includes('id="food-detail-ingredients-wrap"'));
  assert.match(mainJs, /resolveDishDetailPresentation\(dish\)/);
  assert.match(mainJs, /if\s*\(foodModalBody\)\s*foodModalBody\.scrollTop\s*=\s*0;/);
  assert.match(mainJs, /const isSpiceVisible\s*=\s*spicePillsWrap/);
  assert.match(mainJs, /\.\.\.\(selectedSpice \? \{ spice: selectedSpice \} : \{\}\)/);
  assert.match(mainJs, /\.\.\.\(selectedSauce \? \{ sauce: selectedSauce \} : \{\}\)/);
});
