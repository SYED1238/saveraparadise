/**
 * Savera Paradise - Hero Meme Quote & Pagination Carousel
 * Drives the rotating food meme quotes and animated dot indicators above the hero CTA.
 */

export const HERO_MEME_QUOTES = Object.freeze([
  'My diet starts tomorrow. Tonight, we biryani.',
  'Cooking? Bold of you to assume I do that.',
  'Me: Just browsing. Also me: adds 2 kebabs.',
  'Gym said protein. I heard Chicken Al-Faham.'
]);

function normalizeIndex(index, length) {
  if (!length) return 0;
  return ((index % length) + length) % length;
}

function prefersReducedMotion(win) {
  try {
    return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

/**
 * Initialize and control the interactive hero quote + dot carousel.
 * Safe in non-DOM test environments when explicit element stubs are supplied.
 */
export function createHeroQuoteCarousel({
  quoteEl,
  dotsContainer,
  quotes = HERO_MEME_QUOTES,
  intervalMs = 3800,
  transitionMs = 220,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  onUserSelect = null
} = {}) {
  const safeQuotes = Array.isArray(quotes) && quotes.length > 0 ? quotes : HERO_MEME_QUOTES;
  if (!quoteEl || !dotsContainer || safeQuotes.length === 0) {
    return {
      getIndex: () => 0,
      goTo: () => 0,
      next: () => 0,
      prev: () => 0,
      start: () => {},
      stop: () => {},
      destroy: () => {}
    };
  }

  const dotEls = Array.from(dotsContainer.querySelectorAll('.gs-dot'));
  let activeIndex = 0;
  let intervalId = null;
  let swapTimeoutId = null;
  let destroyed = false;

  const syncDots = () => {
    dotEls.forEach((dot, idx) => {
      const isActive = idx === activeIndex;
      dot.classList.toggle('active', isActive);
      dot.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
  };

  const applyQuoteText = (index, animate) => {
    if (swapTimeoutId) {
      clearTimeout(swapTimeoutId);
      swapTimeoutId = null;
    }

    const nextText = safeQuotes[index];
    if (!animate || prefersReducedMotion(win)) {
      quoteEl.classList.remove('is-switching');
      quoteEl.textContent = nextText;
      return;
    }

    quoteEl.classList.add('is-switching');
    swapTimeoutId = setTimeout(() => {
      swapTimeoutId = null;
      if (destroyed) return;
      quoteEl.textContent = nextText;
      quoteEl.classList.remove('is-switching');
    }, transitionMs);
  };

  const stop = () => {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };

  const start = () => {
    if (destroyed || safeQuotes.length < 2) return;
    if (doc && doc.hidden) return;
    stop();
    intervalId = setInterval(() => {
      goTo(activeIndex + 1, { animate: true, fromUser: false });
    }, intervalMs);
  };

  const goTo = (targetIndex, { animate = true, fromUser = false } = {}) => {
    if (destroyed) return activeIndex;
    const numeric = Number(targetIndex);
    if (!Number.isFinite(numeric)) return activeIndex;

    const nextIndex = normalizeIndex(Math.trunc(numeric), safeQuotes.length);
    const changed = nextIndex !== activeIndex;
    activeIndex = nextIndex;
    syncDots();
    quoteEl.setAttribute('aria-live', fromUser ? 'polite' : 'off');

    if (changed || quoteEl.textContent !== safeQuotes[activeIndex]) {
      applyQuoteText(activeIndex, animate);
    }

    if (fromUser) {
      if (typeof onUserSelect === 'function') {
        onUserSelect(activeIndex);
      }
      start();
    }

    return activeIndex;
  };

  const next = (options = {}) => goTo(activeIndex + 1, options);
  const prev = (options = {}) => goTo(activeIndex - 1, options);

  const handleDotsClick = (event) => {
    const dot = event.target?.closest?.('.gs-dot');
    if (!dot) return;
    const rawIdx = dot.dataset?.quoteIndex ?? dot.getAttribute?.('data-quote-index');
    const idx = Number(rawIdx);
    if (!Number.isInteger(idx)) return;
    goTo(idx, { animate: true, fromUser: true });
  };

  const handleDotsKeydown = (event) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      next({ animate: true, fromUser: true });
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      prev({ animate: true, fromUser: true });
    }
  };

  const handleQuoteClick = () => {
    next({ animate: true, fromUser: true });
  };

  const handleVisibilityChange = () => {
    if (doc?.hidden) {
      stop();
    } else {
      start();
    }
  };

  dotsContainer.addEventListener('click', handleDotsClick);
  dotsContainer.addEventListener('keydown', handleDotsKeydown);
  quoteEl.addEventListener('click', handleQuoteClick);
  if (doc) {
    doc.addEventListener('visibilitychange', handleVisibilityChange);
  }

  // Paint initial quote & first active dot immediately without transition delay.
  syncDots();
  quoteEl.textContent = safeQuotes[activeIndex];
  quoteEl.classList.remove('is-switching');
  start();

  const destroy = () => {
    destroyed = true;
    stop();
    if (swapTimeoutId) {
      clearTimeout(swapTimeoutId);
      swapTimeoutId = null;
    }
    dotsContainer.removeEventListener('click', handleDotsClick);
    dotsContainer.removeEventListener('keydown', handleDotsKeydown);
    quoteEl.removeEventListener('click', handleQuoteClick);
    if (doc) {
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  return {
    getIndex: () => activeIndex,
    goTo,
    next,
    prev,
    start,
    stop,
    destroy
  };
}
