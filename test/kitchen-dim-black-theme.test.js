import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

test('KITCHEN DIM BLACK GLASSMORPHIC & BACKLIT THEME SUITE', async (t) => {
  const adminHtml = fs.readFileSync(path.join(rootDir, 'admin.html'), 'utf8');
  const adminJs = fs.readFileSync(path.join(rootDir, 'admin.js'), 'utf8');
  const adminVibeCss = fs.readFileSync(path.join(rootDir, 'admin-vibe.css'), 'utf8');

  await t.test('1. admin.html keeps #btn-admin-menu-toggle clean and adds #btn-admin-theme-toggle inside #admin-menu-dropdown', () => {
    // Early head FOUC-prevention check
    assert.match(
      adminHtml,
      /localStorage\.getItem\(['"]savera_kitchen_theme['"]\)/,
      'admin.html head script must read saved savera_kitchen_theme before render'
    );
    assert.match(
      adminHtml,
      /document\.documentElement\.dataset\.kitchenTheme\s*=\s*['"]dim-black['"]/,
      'admin.html head script must set data-kitchen-theme="dim-black" when saved'
    );

    // Theme switcher inside dropdown menu, not as a separate header bar toggle
    const headerGroupMatch = adminHtml.match(/<div class="admin-header-right-group">([\s\S]*?)<div class="admin-menu-dropdown"/);
    assert.ok(headerGroupMatch, 'admin.html must have .admin-header-right-group before dropdown');
    assert.ok(
      !headerGroupMatch[1].includes('btn-admin-theme-toggle'),
      'Theme switcher must sit inside #admin-menu-dropdown, keeping the header bar and ☰ toggle clean'
    );

    assert.match(adminHtml, /id="btn-admin-theme-toggle"/);
    assert.match(adminHtml, /id="theme-toggle-label"/);
    assert.match(adminHtml, /id="theme-toggle-desc"/);
    assert.match(adminHtml, /id="theme-toggle-icon"/);
  });

  await t.test('2. admin.js wires Pearl Glass <-> Dim Black switcher with localStorage and meta theme-color sync', () => {
    assert.match(adminJs, /const\s+KITCHEN_THEME_STORAGE_KEY\s*=\s*['"]savera_kitchen_theme['"]/);
    assert.match(adminJs, /function\s+applyKitchenTheme\s*\(/);
    assert.match(adminJs, /function\s+updateKitchenThemeUI\s*\(/);
    assert.match(adminJs, /function\s+toggleKitchenTheme\s*\(/);
    assert.match(adminJs, /btnAdminThemeToggle\.addEventListener\(['"]click['"]/);
    assert.match(adminJs, /window\.addEventListener\(['"]storage['"]/);
  });

  await t.test('3. admin-vibe.css preserves Pearl Glass theme and defines full Dim Black glassmorphic + backlit coverage', () => {
    // Pearl Glass base preserved
    assert.match(adminVibeCss, /--kv-canvas:\s*#F3F2EE;/);
    assert.match(adminVibeCss, /body\.admin-body\s+\.admin-header\s*\{/);

    // Dim Black theme scoped cleanly
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s*\{/);
    assert.match(adminVibeCss, /--kv-canvas:\s*#06070B;/);

    // Covers all portals/views including #view-orders, #view-menu, #view-hours, #view-offers, #view-delivery, #view-corners & modals
    const requiredSelectors = [
      'html[data-kitchen-theme="dim-black"] body.admin-body .admin-header',
      'html[data-kitchen-theme="dim-black"] body.admin-body .admin-menu-dropdown',
      'html[data-kitchen-theme="dim-black"] body.admin-body .admin-floating-bar .floating-capsule',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-orders .order-card-admin',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-menu .categories-section',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-menu .category-admin-card',
      'html[data-kitchen-theme="dim-black"] body.admin-body .dish-admin-card',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-hours .admin-card-section',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-offers .admin-card-section',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-delivery .admin-card-section',
      'html[data-kitchen-theme="dim-black"] body.admin-body #view-corners .corner-admin-card',
      'html[data-kitchen-theme="dim-black"] body.admin-body .admin-modal-card:not(.order-modal-card)',
      'html[data-kitchen-theme="dim-black"] body.admin-body #modal-order-backdrop .order-modal-card'
    ];

    for (const sel of requiredSelectors) {
      assert.ok(adminVibeCss.includes(sel), `admin-vibe.css Dim Black theme missing selector: ${sel}`);
    }

    // Print safety reset & calm Obsidian Studio backdrop included (zero distracting roaming orbs)
    assert.match(adminHtml, /class="kitchen-studio-bg"/);
    assert.match(adminHtml, /class="kitchen-studio-grid"/);
    assert.match(adminHtml, /class="kitchen-studio-wash"/);
    assert.match(adminHtml, /class="kitchen-studio-horizon"/);
    assert.ok(!adminHtml.includes('kitchen-neon-orb'), 'admin.html should use Obsidian Studio instead of roaming neon orbs');
    assert.match(adminVibeCss, /\.kitchen-studio-bg,\s*\.kpi-art-orbs\s*\{\s*display:\s*none;\s*\}/);
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.kitchen-studio-grid\s*\{/);
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.kitchen-studio-wash\s*\{/);
    assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.kitchen-studio-horizon\s*\{/);
    assert.ok(!/@keyframes\s+kitchenNeon/.test(adminVibeCss), 'Obsidian Studio uses stationary ambient lighting without roaming neon animations');
    assert.match(adminVibeCss, /@media\s+print\s*\{[\s\S]*html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body[\s\S]*\.kitchen-studio-bg[\s\S]*\.kpi-art-orbs/);

    // Bar-free transparent top header (no blur strip, no background box, non-sticky) in both themes
    const dimBlackStart = adminVibeCss.indexOf('html[data-kitchen-theme="dim-black"]');
    assert.ok(dimBlackStart > 0, 'Dim Black theme section must exist in admin-vibe.css');
    const pearlGlassCss = adminVibeCss.slice(0, dimBlackStart);
    const dimBlackCss = adminVibeCss.slice(dimBlackStart);

    const pearlHeaderMatch = pearlGlassCss.match(/body\.admin-body\s+\.admin-header\s*\{([^}]*)\}/);
    assert.ok(pearlHeaderMatch, 'Pearl Glass .admin-header rule must exist in admin-vibe.css');
    const dimHeaderMatch = dimBlackCss.match(/html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.admin-header\s*\{([^}]*)\}/);
    assert.ok(dimHeaderMatch, 'Dim Black .admin-header rule must exist in admin-vibe.css');

    const headerNoBarProperties = [
      /position:\s*relative\s*;/,
      /top:\s*auto\s*;/,
      /background:\s*transparent\s*!important\s*;/,
      /backdrop-filter:\s*none\s*!important\s*;/,
      /-webkit-backdrop-filter:\s*none\s*!important\s*;/,
      /border-bottom:\s*none\s*!important\s*;/,
      /box-shadow:\s*none\s*!important\s*;/
    ];

    for (const propRegex of headerNoBarProperties) {
      assert.match(pearlHeaderMatch[1], propRegex, `Pearl Glass .admin-header must match ${propRegex}`);
      assert.match(dimHeaderMatch[1], propRegex, `Dim Black .admin-header must match ${propRegex}`);
    }

    // Backlight tokens stay subtle & non-glaring for Kitchen work
    assert.match(dimBlackCss, /--kd-glow-lime:\s*rgba\(217,\s*249,\s*59,\s*0\.15\)/);

    // Live Order Stage KPI cards (.kpi-has-orders): rotating Art Mode color balls inside cards when orders > 0
    const kpiGridMatch = adminHtml.match(/<div class="orders-kpi-grid">([\s\S]*?)<\/div>\s*<!-- Store Revenue/);
    assert.ok(kpiGridMatch, 'admin.html must contain .orders-kpi-grid');
    const artOrbsMatches = kpiGridMatch[1].match(/class="kpi-art-orbs"/g) || [];
    assert.equal(artOrbsMatches.length, 4, 'Only the 4 live pipeline KPI tiles (accepted, cooking, ready, dispatched) should host rotating Art Mode orbs');

    assert.match(adminJs, /cardEl\.classList\.toggle\(['"]kpi-has-orders['"],\s*Boolean\(hasOrders\)\)/);
    assert.match(adminJs, /capsuleBtnOrders\.classList\.toggle\(['"]has-live-orders['"],\s*activeCount\s*>\s*0\)/);
    assert.match(dimBlackCss, /\.kpi-card\.accepted\.kpi-has-orders/);
    assert.match(dimBlackCss, /\.kpi-card\.in-kitchen\.kpi-has-orders/);
    assert.match(dimBlackCss, /\.kpi-card\.ready\.kpi-has-orders/);
    assert.match(dimBlackCss, /\.kpi-card\.on-way\.kpi-has-orders/);
    assert.match(dimBlackCss, /\.kpi-card\.kpi-has-orders\s+\.kpi-art-orbs\s*\{([^}]*overflow:\s*hidden;[^}]*)\}/);
    const artOrbsBlock = dimBlackCss.match(/\.kpi-card\.kpi-has-orders\s+\.kpi-art-orbs\s*\{([^}]*)\}/);
    assert.ok(artOrbsBlock && !/animation\s*:/.test(artOrbsBlock[1]), '.kpi-art-orbs clip wrapper must not run filter animations directly (prevents Chromium corner clip bleed)');
    assert.match(dimBlackCss, /\.kpi-card\.kpi-has-orders\s+\.kpi-orb-1\s*\{[\s\S]*kpiArtOrbit1[\s\S]*kpiArtHue/);
    assert.match(dimBlackCss, /\.kpi-card\.active\s+\.kpi-label\s*\{\s*color:\s*#F3B34F\s*!important;\s*\}/);
    assert.match(dimBlackCss, /\.kpi-card\.kpi-has-orders\s+\.kpi-label\s*\{[\s\S]*color:\s*#FFFFFF\s*!important;/);
    assert.match(dimBlackCss, /@keyframes\s+kpiArtOrbit1/);
    assert.match(dimBlackCss, /@keyframes\s+kpiArtOrbit2/);
    assert.match(dimBlackCss, /@keyframes\s+kpiArtOrbit3/);
    assert.match(dimBlackCss, /@keyframes\s+kpiArtHue/);
    assert.match(pearlGlassCss, /body\.admin-body\s+\.admin-menu-dropdown\s*\{[\s\S]*max-height:\s*calc\(100dvh\s*-\s*96px\);[\s\S]*overflow-y:\s*auto;/);
    assert.match(adminVibeCss, /@media\s+\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.kpi-art-orbs[\s\S]*animation:\s*none\s*!important;/);
    assert.match(adminVibeCss, /html\.perf-tier-lite\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.kpi-orb\s*\{\s*animation:\s*none\s*!important;\s*\}/);
  });

  await t.test('4. Dim Black theme rules NEVER alter any toggle buttons (.btn-admin-menu-toggle, .admin-switch, .switch-toggle, .btn-daily-restock-toggle, .btn-stock-toggle, .btn-modal-stock-pill)', () => {
    // Strip all CSS comments first before slicing at the Dim Black selector block
    const cssWithoutComments = adminVibeCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const dimBlackSectionStart = cssWithoutComments.indexOf('html[data-kitchen-theme="dim-black"]');
    assert.ok(dimBlackSectionStart !== -1, 'Dim Black theme section must exist in admin-vibe.css');
    const dimBlackCss = cssWithoutComments.slice(dimBlackSectionStart);

    const protectedToggleSelectors = [
      '.btn-admin-menu-toggle',
      '.admin-switch',
      '.admin-slider',
      '.switch-toggle',
      '.switch-slider',
      '.btn-daily-restock-toggle',
      '.daily-restock-knob',
      '.daily-restock-pill',
      '.btn-stock-toggle',
      '.btn-modal-stock-pill'
    ];

    for (const toggleSel of protectedToggleSelectors) {
      assert.ok(
        !dimBlackCss.includes(toggleSel),
        `Dim Black CSS must NOT modify toggle button selector: ${toggleSel}`
      );
    }
  });

  await t.test('5. Orders cards, action pills, and Order Receipt modal apply frosted liquid-glass surfaces, sheen physics, and drag-bar fix', () => {
    // 1. #modal-order-backdrop strips inherited #FFFFFF .sheet-drag-handle-bar background
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#modal-order-backdrop\s+\.sheet-drag-handle-bar\s*\{[^}]*background:\s*transparent\s*!important;/,
      'Order Receipt modal drag handle bar must stay transparent over smoked glass'
    );

    // 2. Compact Call & KOT buttons override admin.css square radii with full 9999px frosted capsules
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#view-orders\s+\.btn-admin-call,\s*body\.admin-body\s+#view-orders\s+\.btn-terminal-call\s*\{[^}]*border-radius:\s*9999px\s*!important;/,
      'Order Call & terminal Call buttons must use 9999px frosted pills'
    );
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#view-orders\s+\.btn-manage-order,\s*body\.admin-body\s+#view-orders\s+\.btn-quick-kot,\s*body\.admin-body\s+#view-orders\s+\.btn-compact-kot\s*\{[^}]*border-radius:\s*9999px\s*!important;/,
      'Order View & KOT buttons must use 9999px frosted pills'
    );

    // 3. Order Receipt modal customer contact & COD pills are frosted and single-line safe
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#modal-order-backdrop\s+#btn-modal-call-customer\s*\{[^}]*backdrop-filter:\s*blur\([^)]+\)[^}]*white-space:\s*nowrap;/,
      'Order Receipt Call Customer button must use frosted glass and prevent awkward line wrap'
    );
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#modal-order-backdrop\s+#btn-modal-toggle-cod-block\s*\{[^}]*backdrop-filter:\s*blur\(/,
      'Order Receipt Block COD button must use smoked frosted glass'
    );

    // 4. Tactile sheen sweep & reduced-motion / perf-tier-lite guards exist
    assert.match(adminVibeCss, /body\.admin-body\s+#view-orders\s+\.btn-advance-status:not\(:disabled\):not\(\.rider-only-pill\)::after/);
    assert.match(adminVibeCss, /@media\s+\(prefers-reduced-motion:\s*reduce\)[\s\S]*?#view-orders\s+\*::after/);
    assert.match(adminVibeCss, /html\.perf-tier-lite\s+body\.admin-body\s+#view-orders\s+\.order-card-admin/);

    // 5. Order Receipt modal close button sits above header and header reserves right padding to prevent status badge overlap
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#modal-order-backdrop\s+\.order-modal-card\s+\.modal-card-header\s*\{[^}]*padding:\s*20px\s+68px\s+16px\s+24px\s*!important;/,
      'Order Receipt modal header must reserve 68px right padding to clear #modal-order-close'
    );
    assert.match(
      adminVibeCss,
      /body\.admin-body\s+#modal-order-backdrop\s+#modal-order-close\s*\{[^}]*z-index:\s*25;/,
      'Order Receipt modal close button must sit above .modal-card-header stacking context'
    );
  });
});
