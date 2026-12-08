import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  stripUniformOuterBackground,
  computeTrimmedSquareRect
} from '../imagePixelUtils.js';

function createLocalStorageMock() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); }
  };
}

test('Corner category images: uniform background removal, admin/storefront pure-round no-bg UI, and atomic saveCategoryImage', async (t) => {
  await t.test('1. stripUniformOuterBackground removes solid white outer background while preserving subject pixels', () => {
    const w = 64;
    const h = 64;
    const pixels = new Uint8ClampedArray(w * h * 4);
    const cx = 31.5;
    const cy = 31.5;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const dist = Math.hypot(x - cx, y - cy);
        pixels[idx + 3] = 255;
        if (dist <= 18) {
          // Orange juice subject inside glass
          pixels[idx] = 245;
          pixels[idx + 1] = 140;
          pixels[idx + 2] = 25;
        } else if (dist <= 19.6) {
          // Anti-alias light gray halo against white background
          pixels[idx] = 236;
          pixels[idx + 1] = 234;
          pixels[idx + 2] = 232;
        } else {
          // Pure white background
          pixels[idx] = 255;
          pixels[idx + 1] = 255;
          pixels[idx + 2] = 255;
        }
      }
    }

    const res = stripUniformOuterBackground(pixels, w, h, null);
    assert.equal(res.modified, true, 'White outer background around centered subject must be stripped');
    assert.equal(pixels[3], 0, 'Top-left white corner pixel must become transparent');
    assert.equal(pixels[((h - 1) * w + (w - 1)) * 4 + 3], 0, 'Bottom-right white corner pixel must become transparent');
    const centerIdx = (32 * w + 32) * 4;
    assert.equal(pixels[centerIdx + 3], 255, 'Subject interior must stay fully opaque');
    const rect = computeTrimmedSquareRect(res, 640, true);
    assert.equal(rect.dx, 0, 'Trimmed cutout must have zero horizontal margin');
    assert.equal(rect.dy, 0, 'Trimmed cutout must have zero vertical margin');
  });

  await t.test('2. stripUniformOuterBackground leaves non-uniform scenic photos and flat single-color buffers untouched', () => {
    const size = 48;
    const scenic = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = (y * size + x) * 4;
        // Top half sky blue, bottom half dark wood table -> corners differ
        if (y < size / 2) {
          scenic[idx] = 120;
          scenic[idx + 1] = 180;
          scenic[idx + 2] = 230;
        } else {
          scenic[idx] = 95;
          scenic[idx + 1] = 60;
          scenic[idx + 2] = 35;
        }
        scenic[idx + 3] = 255;
      }
    }
    const scenicRes = stripUniformOuterBackground(scenic, size, size, null);
    assert.equal(scenicRes.modified, false, 'Non-uniform full-bleed photo must remain untouched');

    const flatWhite = new Uint8ClampedArray(size * size * 4);
    flatWhite.fill(255);
    const flatRes = stripUniformOuterBackground(flatWhite, size, size, null);
    assert.equal(flatRes.modified, false, 'Flat single-color image with no subject must remain untouched');
  });

  await t.test('3. admin.js, admin.css, and style.css render Corner category images pure-round/no-bg matching Main Menu', () => {
    const root = process.cwd();
    const adminJs = fs.readFileSync(path.join(root, 'admin.js'), 'utf8');
    const adminCss = fs.readFileSync(path.join(root, 'admin.css'), 'utf8');
    const styleCss = fs.readFileSync(path.join(root, 'style.css'), 'utf8');

    assert.match(adminJs, /stripUniformOuterBackground\(pixels,\s*width,\s*height,\s*stripRegion\)/);
    assert.match(adminJs, /stripUniformBg:\s*true/);
    assert.match(adminJs, /class="corner-cat-pill-thumb\$\{isRoundPhoto \? ' is-round-photo' : ''\}"/);
    assert.match(adminJs, /class="corner-cat-pill-img\$\{isRoundPhoto \? ' is-round-photo' : ''\}"/);
    assert.match(adminJs, /function resolveAdminCategoryImageUrl\(/);
    assert.match(adminJs, /function isAdminRoundPhotoCategoryUrl\(/);

    assert.match(adminCss, /\.corner-cat-pill-thumb\s*\{[^}]*background:\s*transparent;/s);
    assert.match(adminCss, /\.corner-cat-pill-img\.is-round-photo\s*\{[^}]*object-fit:\s*cover;[^}]*border-radius:\s*50%;/s);

    assert.match(styleCss, /\.corner-cat-circle-wrap\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*box-shadow:\s*none;/s);
    assert.match(styleCss, /\.corner-cat-circle-img\s*\{[^}]*border-radius:\s*0;[^}]*object-fit:\s*contain;[^}]*padding:\s*0;[^}]*background:\s*transparent;/s);
    assert.match(styleCss, /\.corner-cat-circle-img\.is-round-photo\s*\{[^}]*border-radius:\s*50%;[^}]*object-fit:\s*cover;[^}]*padding:\s*0;/s);
  });

  await t.test('4. dataService.saveCategoryImage atomically updates both id and slug in CATEGORY_IMAGES', async () => {
    const prevLS = globalThis.localStorage;
    globalThis.localStorage = createLocalStorageMock();
    try {
      const mod = await import(`../dataService.js?v=${Date.now()}`);
      const ds = mod.dataService;

      const added = await ds.addCategory({
        id: 'cat-juice-test',
        name: 'Fresh Juices Test',
        slug: 'fresh-juices-test',
        emoji: '🍹',
        cornerId: 'fresh-juice-corner'
      });

      const img1 = '/api/r2-image?key=categories%2Fcat_one.png';
      ds.saveCategoryImage(added.id, img1);
      let map = ds.getCategoryImages();
      assert.equal(map[added.id], img1);
      assert.equal(map[added.slug], img1);

      const img2 = '/api/r2-image?key=categories%2Fcat_two.png';
      await ds.updateCategory(added.id, { name: 'Fresh Juices Test', emoji: '🍹', image: img2 });
      map = ds.getCategoryImages();
      assert.equal(map[added.id], img2);
      assert.equal(map[added.slug], img2);
    } finally {
      globalThis.localStorage = prevLS;
    }
  });
});
