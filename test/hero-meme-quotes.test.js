import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHeroQuoteCarousel, HERO_MEME_QUOTES } from '../heroQuoteService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');

function createMockElement(initialAttrs = {}) {
  const classes = new Set();
  const attrs = new Map(Object.entries(initialAttrs));
  const listeners = new Map();

  return {
    textContent: '',
    dataset: { quoteIndex: attrs.get('data-quote-index') },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      }
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) || []) {
        fn(event);
      }
    },
    listenerCount: (type) => listeners.get(type)?.size || 0
  };
}

function createHarness({ quotes = HERO_MEME_QUOTES, reducedMotion = false, intervalMs = 3800, transitionMs = 20 } = {}) {
  const quoteEl = createMockElement({ id: 'hero-quote-text' });
  const dots = quotes.map((_, i) => createMockElement({ 'data-quote-index': String(i) }));
  const dotsContainer = createMockElement({ id: 'hero-quote-dots' });
  dotsContainer.querySelectorAll = (selector) => (selector === '.gs-dot' ? dots : []);

  const docListeners = new Map();
  const doc = {
    hidden: false,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
    emit: (type, ev) => {
      for (const fn of docListeners.get(type) || []) fn(ev);
    }
  };

  const win = {
    matchMedia: () => ({ matches: reducedMotion })
  };

  const userSelections = [];
  const carousel = createHeroQuoteCarousel({
    quoteEl,
    dotsContainer,
    quotes,
    intervalMs,
    transitionMs,
    doc,
    win,
    onUserSelect: (idx) => userSelections.push(idx)
  });

  return { quoteEl, dots, dotsContainer, doc, carousel, userSelections };
}

describe('HERO MEME QUOTE CAROUSEL & MOVING DOTS SUITE', () => {
  it('1. HERO_MEME_QUOTES contains 4 concise, unique food meme quotes', () => {
    assert.equal(HERO_MEME_QUOTES.length, 4);
    assert.equal(new Set(HERO_MEME_QUOTES).size, 4);
    for (const quote of HERO_MEME_QUOTES) {
      assert.ok(quote.length >= 16 && quote.length <= 55, `Unexpected quote length: "${quote}"`);
    }
  });

  it('2. Initializes with quote 0 active and syncs dots + aria-pressed state', () => {
    const { quoteEl, dots, carousel } = createHarness();
    try {
      assert.equal(carousel.getIndex(), 0);
      assert.equal(quoteEl.textContent, HERO_MEME_QUOTES[0]);
      assert.equal(dots[0].classList.contains('active'), true);
      assert.equal(dots[0].getAttribute('aria-pressed'), 'true');
      assert.equal(dots[1].classList.contains('active'), false);
      assert.equal(dots[3].getAttribute('aria-pressed'), 'false');
    } finally {
      carousel.destroy();
    }
  });

  it('3. Dot clicks, quote taps, and arrow keys cycle through quotes cleanly with wraparound', async () => {
    const { quoteEl, dots, dotsContainer, carousel, userSelections } = createHarness({ transitionMs: 15 });
    try {
      // Click dot 2 directly
      dotsContainer.dispatchEvent({
        type: 'click',
        target: { closest: () => dots[2] }
      });
      assert.equal(carousel.getIndex(), 2);
      assert.equal(dots[2].classList.contains('active'), true);
      assert.equal(dots[0].classList.contains('active'), false);
      assert.equal(quoteEl.classList.contains('is-switching'), true);
      assert.deepEqual(userSelections, [2]);

      await new Promise((r) => setTimeout(r, 35));
      assert.equal(quoteEl.textContent, HERO_MEME_QUOTES[2]);
      assert.equal(quoteEl.classList.contains('is-switching'), false);

      // ArrowRight wraps 2 -> 3 -> 0
      dotsContainer.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault: () => {} });
      assert.equal(carousel.getIndex(), 3);
      dotsContainer.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault: () => {} });
      assert.equal(carousel.getIndex(), 0);

      // ArrowLeft wraps 0 -> 3
      dotsContainer.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault: () => {} });
      assert.equal(carousel.getIndex(), 3);

      // Clicking quote text advances 3 -> 0
      quoteEl.dispatchEvent({ type: 'click' });
      assert.equal(carousel.getIndex(), 0);
    } finally {
      carousel.destroy();
    }
  });

  it('4. Respects prefers-reduced-motion and cleans up timers/listeners on destroy()', () => {
    const { quoteEl, dotsContainer, carousel } = createHarness({ reducedMotion: true });
    try {
      carousel.goTo(1, { animate: true, fromUser: false });
      assert.equal(quoteEl.classList.contains('is-switching'), false);
      assert.equal(quoteEl.textContent, HERO_MEME_QUOTES[1]);
    } finally {
      carousel.destroy();
    }
    assert.equal(dotsContainer.listenerCount('click'), 0);
    assert.equal(dotsContainer.listenerCount('keydown'), 0);
    assert.equal(quoteEl.listenerCount('click'), 0);

    // Safe no-op when hero DOM nodes are absent
    const noop = createHeroQuoteCarousel({ quoteEl: null, dotsContainer: null });
    assert.equal(noop.getIndex(), 0);
    assert.doesNotThrow(() => {
      noop.next();
      noop.destroy();
    });
  });

  it('5. index.html, style.css, and main.js wire 4 interactive dots and transition styles', () => {
    const indexHtml = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
    const styleCss = fs.readFileSync(path.join(appRoot, 'style.css'), 'utf8');
    const mainJs = fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8');

    assert.match(indexHtml, /id="hero-quote-text"/);
    assert.match(indexHtml, /id="hero-quote-dots"/);
    for (let i = 0; i < 4; i++) {
      assert.match(indexHtml, new RegExp(`<button[^>]*class="gs-dot[^"]*"[^>]*data-quote-index="${i}"`));
    }

    assert.match(styleCss, /\.gs-subtitle\.is-switching\s*\{[\s\S]*?opacity:\s*0;/);
    assert.match(styleCss, /\.gs-dot\s*\{[\s\S]*?transition:/);
    assert.match(mainJs, /import\s*\{\s*createHeroQuoteCarousel,\s*HERO_MEME_QUOTES\s*\}\s*from\s*'\.\/heroQuoteService\.js'/);
    assert.match(mainJs, /createHeroQuoteCarousel\s*\(/);
  });

  it('6. Auto-advances active dot and quote across timer ticks and pauses when document is hidden', async () => {
    const { quoteEl, dots, doc, carousel } = createHarness({
      intervalMs: 25,
      transitionMs: 5,
      reducedMotion: true
    });
    try {
      assert.equal(carousel.getIndex(), 0);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(carousel.getIndex() >= 1, 'Expected auto-timer to advance active slide');
      const idxAfterAdvance = carousel.getIndex();
      assert.equal(dots[idxAfterAdvance].classList.contains('active'), true);
      assert.equal(quoteEl.textContent, HERO_MEME_QUOTES[idxAfterAdvance]);

      // Hidden tab pauses rotation cleanly
      doc.hidden = true;
      doc.emit('visibilitychange');
      const frozenIdx = carousel.getIndex();
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(carousel.getIndex(), frozenIdx);
    } finally {
      carousel.destroy();
    }
  });

  it('7. Preserves accessible aria-live toggling, lite-tier navbar contrast, and rush-banner clearance', () => {
    const indexHtml = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
    const styleCss = fs.readFileSync(path.join(appRoot, 'style.css'), 'utf8');
    const tierCss = fs.readFileSync(path.join(appRoot, 'performanceTier.css'), 'utf8');

    // Quote starts silent so auto-rotation does not interrupt screen readers
    assert.match(indexHtml, /id="hero-quote-text"\s+aria-live="off"/);

    // Lite performance tier keeps dark scrim behind white #navbar text
    assert.doesNotMatch(tierCss, /html\.perf-tier-lite\s+\.navbar\s*\{[^}]*background:\s*#ffffff/i);
    assert.match(tierCss, /html\.perf-tier-lite\s+#navbar\s+\.btn-app-download-compact\s*\{/);

    // Rush banner clears overlay navbar height cleanly
    assert.match(styleCss, /\.store-rush-banner\s*\{[^}]*padding:\s*calc\(var\(--navbar-height/);

    const { quoteEl, carousel } = createHarness({ reducedMotion: true });
    try {
      carousel.next({ fromUser: false });
      assert.equal(quoteEl.getAttribute('aria-live'), 'off');
      carousel.next({ fromUser: true });
      assert.equal(quoteEl.getAttribute('aria-live'), 'polite');
    } finally {
      carousel.destroy();
    }
  });
});
