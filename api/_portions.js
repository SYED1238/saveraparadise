/**
 * Shared Dish Half / Full Portion Variants Engine
 *
 * Dual-API compatible (Node/Vercel api/* & Cloudflare Workers functions/api/*)
 * zero-dependency module governing:
 * - Strict normalization & sanitization of dish.portion_variants
 * - Authoritative server-side portion & price lookup for checkout
 * - Safe, reversible Half/Full dish pair detection, merging, and splitting
 */

export const PORTION_KEYS = ['half', 'full'];

export function sanitizePositivePrice(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  return rounded >= 1 ? rounded : fallback;
}

export function normalizePortionKey(rawKey) {
  const clean = String(rawKey || '').trim().toLowerCase();
  if (clean === 'half' || clean === 'h') return 'half';
  if (clean === 'full' || clean === 'f') return 'full';
  return '';
}

export function extractPortionKeyFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  if (/\bhalf\s*(?:&|and|\/)\s*half\b/i.test(text)) return '';
  if (/\(\s*half\s*\)/i.test(text) || /(?:^|[\s\-–/])half\s*$/i.test(text)) return 'half';
  if (/\(\s*full\s*\)/i.test(text) || /(?:^|[\s\-–/])full\s*$/i.test(text)) return 'full';
  return '';
}

export function formatDishNameWithPortion(dishName, portionLabel = '') {
  const base = String(dishName || 'Dish').replace(/\s+/g, ' ').trim() || 'Dish';
  const cleanLabel = String(portionLabel || '').trim();
  if (!cleanLabel) return base;
  const escapedLabel = cleanLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alreadyTaggedRegex = new RegExp(`\\(\\s*${escapedLabel}\\s*\\)|\\b${escapedLabel}\\s*$`, 'i');
  if (alreadyTaggedRegex.test(base)) {
    return base;
  }
  return `${base} (${cleanLabel})`;
}

export function normalizePortionEntry(key, rawEntry) {
  const canonicalKey = normalizePortionKey(key);
  if (!canonicalKey || !rawEntry || typeof rawEntry !== 'object') return null;

  let cornerPrice;
  let ownerMarkup;
  if (rawEntry.cornerPrice !== undefined || rawEntry.corner_price !== undefined) {
    const rawCp = Number(rawEntry.cornerPrice ?? rawEntry.corner_price);
    if (Number.isFinite(rawCp) && rawCp >= 0) {
      cornerPrice = Math.round(rawCp);
    }
  }
  if (rawEntry.ownerMarkup !== undefined || rawEntry.owner_markup !== undefined) {
    const rawOm = Number(rawEntry.ownerMarkup ?? rawEntry.owner_markup);
    if (Number.isFinite(rawOm) && rawOm >= 0) {
      ownerMarkup = Math.round(rawOm);
    }
  }

  let price = sanitizePositivePrice(rawEntry.price, null);
  if (cornerPrice !== undefined && cornerPrice > 0) {
    price = Math.max(1, cornerPrice + (ownerMarkup || 0));
  }
  if (price === null || price < 1) return null;

  const parsedOrig = sanitizePositivePrice(rawEntry.originalPrice ?? rawEntry.original_price, null);
  const originalPrice = (parsedOrig !== null && parsedOrig > price) ? parsedOrig : null;

  const inStock = rawEntry.inStock !== undefined
    ? Boolean(rawEntry.inStock !== false)
    : (rawEntry.in_stock !== undefined ? Boolean(rawEntry.in_stock !== false) : true);

  return {
    key: canonicalKey,
    label: canonicalKey === 'half' ? 'Half' : 'Full',
    price,
    ...(originalPrice !== null ? { originalPrice } : {}),
    ...(cornerPrice !== undefined ? { cornerPrice, ownerMarkup: ownerMarkup || 0 } : {}),
    inStock
  };
}

function sanitizeLegacyDishSnapshot(dish) {
  if (!dish || typeof dish !== 'object') return null;
  const price = sanitizePositivePrice(dish.price, null);
  if (!dish.id || !dish.name || price === null) return null;
  const orig = sanitizePositivePrice(dish.originalPrice ?? dish.original_price, null);
  return {
    id: String(dish.id).trim(),
    name: String(dish.name).trim().slice(0, 140),
    category: String(dish.category || '').trim(),
    categoryName: String(dish.categoryName ?? dish.category_name ?? '').trim(),
    cornerId: (dish.cornerId ?? dish.corner_id) ? String(dish.cornerId ?? dish.corner_id).trim().toLowerCase() : null,
    price,
    originalPrice: (orig !== null && orig > price) ? orig : null,
    ...(dish.cornerPrice !== undefined || dish.corner_price !== undefined ? {
      cornerPrice: Math.max(0, Math.round(Number(dish.cornerPrice ?? dish.corner_price) || 0)),
      ownerMarkup: Math.max(0, Math.round(Number(dish.ownerMarkup ?? dish.owner_markup) || 0))
    } : {}),
    inStock: dish.rawInStock !== undefined ? dish.rawInStock !== false : (dish.inStock !== false && dish.in_stock !== false),
    stockOutDate: dish.stockOutDate ?? dish.stock_out_date ?? null,
    stockOutMode: dish.stockOutMode ?? dish.stock_out_mode ?? null,
    sortOrder: Number.isFinite(Number(dish.sortOrder ?? dish.sort_order)) ? Number(dish.sortOrder ?? dish.sort_order) : null,
    image: typeof dish.image === 'string' && !dish.image.startsWith('data:') ? dish.image.slice(0, 500) : '',
    r2Key: String(dish.r2Key ?? dish.r2_key ?? '').slice(0, 300),
    badge: String(dish.badge || '').slice(0, 60),
    time: String(dish.time || '').slice(0, 60),
    calories: String(dish.calories || '').slice(0, 60),
    diet: String(dish.diet || '').slice(0, 60),
    desc: String(dish.desc ?? dish.description ?? '').slice(0, 500),
    availableDays: Array.isArray(dish.availableDays ?? dish.available_days)
      ? (dish.availableDays ?? dish.available_days).map(d => String(d).toLowerCase()).slice(0, 7)
      : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    timeRestricted: Boolean(dish.timeRestricted ?? dish.time_restricted),
    availableFrom: String(dish.availableFrom ?? dish.available_from ?? '').slice(0, 16),
    availableTo: String(dish.availableTo ?? dish.available_to ?? '').slice(0, 16)
  };
}

export function normalizePortionVariants(rawInput) {
  if (!rawInput) return null;
  let parsed = rawInput;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed || trimmed === 'null') return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.enabled === false) return null;

  const entryMap = new Map();
  if (Array.isArray(parsed.portions)) {
    for (const item of parsed.portions) {
      if (!item || typeof item !== 'object') continue;
      const normalized = normalizePortionEntry(item.key ?? item.portion ?? item.label, item);
      if (normalized) entryMap.set(normalized.key, normalized);
    }
  } else {
    const halfSource = parsed.half ?? parsed.Half;
    const fullSource = parsed.full ?? parsed.Full;
    if (halfSource) {
      const h = normalizePortionEntry('half', halfSource);
      if (h) entryMap.set('half', h);
    }
    if (fullSource) {
      const f = normalizePortionEntry('full', fullSource);
      if (f) entryMap.set('full', f);
    }
  }

  const half = entryMap.get('half') || null;
  const full = entryMap.get('full') || null;
  if (!half || !full) return null;

  const rawDefault = normalizePortionKey(parsed.defaultPortion ?? parsed.default_portion);
  const defaultPortion = (rawDefault === 'half' || rawDefault === 'full') ? rawDefault : 'full';

  const rawBackup = parsed.legacyPairBackup;
  let legacyPairBackup;
  if (rawBackup && typeof rawBackup === 'object') {
    const halfSnap = sanitizeLegacyDishSnapshot(rawBackup.halfDish);
    const fullSnap = sanitizeLegacyDishSnapshot(rawBackup.fullDish);
    if (halfSnap && fullSnap) {
      legacyPairBackup = {
        mergedAt: rawBackup.mergedAt || new Date().toISOString(),
        halfDish: halfSnap,
        fullDish: fullSnap
      };
    }
  }

  return {
    enabled: true,
    defaultPortion,
    portions: [half, full],
    ...(legacyPairBackup ? { legacyPairBackup } : {})
  };
}

export function getDishPortions(dish) {
  const variants = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
  return variants ? variants.portions : [];
}

export function resolveDishPortion(dish, requestedPortionKey = '', requestedItemName = '', { preferInStock = false } = {}) {
  const variants = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
  if (!variants) return null;

  const half = variants.portions[0];
  const full = variants.portions[1];
  const rawExplicit = String(requestedPortionKey ?? '').trim();

  let targetKey = '';
  if (rawExplicit) {
    targetKey = normalizePortionKey(rawExplicit);
    if (!targetKey) {
      return {
        variants,
        invalid: true,
        requestedKey: rawExplicit,
        portion: null
      };
    }
  } else {
    targetKey = extractPortionKeyFromText(requestedItemName) || variants.defaultPortion || 'full';
  }

  let chosen = targetKey === 'half' ? half : full;
  if (preferInStock && !rawExplicit && chosen && chosen.inStock === false) {
    const alt = chosen.key === 'half' ? full : half;
    if (alt && alt.inStock !== false) {
      chosen = alt;
    }
  }

  return {
    variants,
    invalid: false,
    portion: chosen,
    formattedName: formatDishNameWithPortion(dish?.name, chosen.label)
  };
}

export function resolveDishDefaultPrice(dish) {
  const variants = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
  if (!variants) {
    return sanitizePositivePrice(dish?.price, 0) || 0;
  }
  const preferred = resolveDishPortion(dish, '', '', { preferInStock: true });
  return preferred?.portion?.price ?? variants.portions[1].price;
}

export function resolveEffectivePortionsInStock(dish, fallbackDishStock = true) {
  if (!fallbackDishStock) return false;
  const variants = normalizePortionVariants(dish?.portionVariants ?? dish?.portion_variants);
  if (!variants) return fallbackDishStock;
  return variants.portions.some(p => p.inStock !== false);
}

export function stripHalfFullFromDishName(rawName) {
  const original = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (!original) return { role: null, baseName: '', normalizedKey: '' };
  if (/\bhalf\s*(?:&|and|\/)\s*half\b/i.test(original)) {
    return { role: null, baseName: original, normalizedKey: original.toLowerCase() };
  }

  let role = null;
  let cleaned = original;

  const parenMatch = cleaned.match(/\(\s*(half|full)\s*\)/i);
  if (parenMatch) {
    role = parenMatch[1].toLowerCase();
    cleaned = cleaned.replace(/\s*\(\s*(?:half|full)\s*\)\s*/i, ' ').replace(/\s+/g, ' ').trim();
  } else {
    const suffixMatch = cleaned.match(/(?:^|[\s\-–/])(half|full)\s*$/i);
    if (suffixMatch) {
      role = suffixMatch[1].toLowerCase();
      cleaned = cleaned.replace(/[\s\-–/]+(?:half|full)\s*$/i, '').replace(/\s+/g, ' ').trim();
    }
  }

  const normalizedKey = cleaned
    .toLowerCase()
    .replace(/\bharyali\b/g, 'hariyali')
    .replace(/\bkabab\b/g, 'kebab')
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N}\s()]/gu, '')
    .trim();

  return { role, baseName: cleaned, normalizedKey };
}

function isDefaultPlaceholderDishImage(img) {
  const s = String(img || '').trim().toLowerCase();
  return !s ||
    s.includes('crispy-chicken.jpg') ||
    s.includes('unsplash.com') ||
    s.includes('biryani-plate-1.png');
}

export function detectHalfFullDishPairs(dishes = []) {
  if (!Array.isArray(dishes) || dishes.length === 0) return [];
  const buckets = new Map();

  for (const dish of dishes) {
    if (!dish || !dish.id || !dish.name) continue;
    if (normalizePortionVariants(dish.portionVariants ?? dish.portion_variants)) continue;
    if (dish.isCombo === true || dish.is_combo === true) continue;

    const info = stripHalfFullFromDishName(dish.name);
    if (!info.role || !info.normalizedKey) continue;

    const cornerId = String(dish.cornerId ?? dish.corner_id ?? '').trim().toLowerCase();
    const bucketKey = `${cornerId}::${info.normalizedKey}`;
    if (!buckets.has(bucketKey)) {
      buckets.set(bucketKey, { baseName: info.baseName, cornerId, halfs: [], fulls: [] });
    }
    const bucket = buckets.get(bucketKey);
    if (info.role === 'half') bucket.halfs.push(dish);
    if (info.role === 'full') bucket.fulls.push(dish);
    if (info.baseName.length > 0 && (!bucket.baseName || (info.role === 'full' && !/\bhariyali\b.*\bkebab\b/i.test(bucket.baseName)) || /\bhariyali\b.*\bkebab\b/i.test(info.baseName))) {
      bucket.baseName = info.baseName;
    }
  }

  const pairs = [];
  for (const bucket of buckets.values()) {
    if (bucket.halfs.length !== 1 || bucket.fulls.length !== 1) continue;
    const halfDish = bucket.halfs[0];
    const fullDish = bucket.fulls[0];
    const halfPrice = sanitizePositivePrice(halfDish.price, null);
    const fullPrice = sanitizePositivePrice(fullDish.price, null);
    if (!halfPrice || !fullPrice) continue;
    pairs.push({
      baseName: bucket.baseName,
      cornerId: bucket.cornerId || null,
      category: fullDish.category || halfDish.category,
      categoryName: fullDish.categoryName || fullDish.category_name || halfDish.categoryName || halfDish.category_name || '',
      halfDish,
      fullDish
    });
  }

  return pairs;
}

export function buildMergedHalfFullDish(halfDish, fullDish, cornerPricingMap = new Map()) {
  const halfInfo = stripHalfFullFromDishName(halfDish.name);
  const fullInfo = stripHalfFullFromDishName(fullDish.name);
  const preferHalfName = /\bhariyali\b.*\bkebab\b/i.test(halfInfo.baseName) && /\bharyali\b/i.test(fullInfo.baseName);
  const baseName = (preferHalfName ? halfInfo.baseName : fullInfo.baseName) || halfInfo.baseName || String(fullDish.name || '').trim();

  const halfPricingRow = cornerPricingMap.get(String(halfDish.id));
  const fullPricingRow = cornerPricingMap.get(String(fullDish.id));

  const resolveCornerFields = (dish, pricingRow) => {
    if (pricingRow) {
      const cp = Math.max(0, Math.round(Number(pricingRow.corner_price ?? pricingRow.cornerPrice ?? 0) || 0));
      const om = Math.max(0, Math.round(Number(pricingRow.owner_markup ?? pricingRow.ownerMarkup ?? 0) || 0));
      return cp > 0 ? { cornerPrice: cp, ownerMarkup: om, price: Math.max(1, cp + om) } : {};
    }
    if (dish.cornerPrice !== undefined || dish.corner_price !== undefined) {
      const cp = Math.max(0, Math.round(Number(dish.cornerPrice ?? dish.corner_price) || 0));
      const om = Math.max(0, Math.round(Number(dish.ownerMarkup ?? dish.owner_markup) || 0));
      return cp > 0 ? { cornerPrice: cp, ownerMarkup: om, price: Math.max(1, cp + om) } : {};
    }
    return {};
  };

  const halfCorner = resolveCornerFields(halfDish, halfPricingRow);
  const fullCorner = resolveCornerFields(fullDish, fullPricingRow);

  const halfPrice = halfCorner.price ?? sanitizePositivePrice(halfDish.price, 1);
  const fullPrice = fullCorner.price ?? sanitizePositivePrice(fullDish.price, 1);

  const halfOrig = sanitizePositivePrice(halfDish.originalPrice ?? halfDish.original_price, null);
  const fullOrig = sanitizePositivePrice(fullDish.originalPrice ?? fullDish.original_price, null);

  const halfInStock = halfDish.rawInStock !== undefined ? halfDish.rawInStock !== false : (halfDish.inStock !== false && halfDish.in_stock !== false);
  const fullInStock = fullDish.rawInStock !== undefined ? fullDish.rawInStock !== false : (fullDish.inStock !== false && fullDish.in_stock !== false);

  const chosenImageDish = !isDefaultPlaceholderDishImage(fullDish.image) ? fullDish : (!isDefaultPlaceholderDishImage(halfDish.image) ? halfDish : fullDish);
  const fullDesc = String(fullDish.desc ?? fullDish.description ?? '').trim();
  const halfDesc = String(halfDish.desc ?? halfDish.description ?? '').trim();
  const mergedDesc = (fullDesc && !/^\s*(?:half|full)\s+portion/i.test(fullDesc)) ? fullDesc : (halfDesc || fullDesc);

  const portionVariants = normalizePortionVariants({
    enabled: true,
    defaultPortion: 'full',
    portions: [
      {
        key: 'half',
        label: 'Half',
        price: halfPrice,
        ...(halfOrig && halfOrig > halfPrice ? { originalPrice: halfOrig } : {}),
        ...(halfCorner.cornerPrice !== undefined ? { cornerPrice: halfCorner.cornerPrice, ownerMarkup: halfCorner.ownerMarkup } : {}),
        inStock: halfInStock
      },
      {
        key: 'full',
        label: 'Full',
        price: fullPrice,
        ...(fullOrig && fullOrig > fullPrice ? { originalPrice: fullOrig } : {}),
        ...(fullCorner.cornerPrice !== undefined ? { cornerPrice: fullCorner.cornerPrice, ownerMarkup: fullCorner.ownerMarkup } : {}),
        inStock: fullInStock
      }
    ],
    legacyPairBackup: {
      mergedAt: new Date().toISOString(),
      halfDish: sanitizeLegacyDishSnapshot({ ...halfDish, ...halfCorner }),
      fullDish: sanitizeLegacyDishSnapshot({ ...fullDish, ...fullCorner })
    }
  });

  const mergedInStock = Boolean(halfInStock || fullInStock);

  return {
    survivingId: fullDish.id,
    removedId: halfDish.id,
    mergedDish: {
      ...fullDish,
      id: fullDish.id,
      name: baseName,
      price: fullPrice,
      originalPrice: (fullOrig && fullOrig > fullPrice) ? fullOrig : null,
      ...(fullCorner.cornerPrice !== undefined ? { cornerPrice: fullCorner.cornerPrice, ownerMarkup: fullCorner.ownerMarkup } : {}),
      image: chosenImageDish.image || fullDish.image,
      r2Key: chosenImageDish.r2Key ?? chosenImageDish.r2_key ?? '',
      desc: mergedDesc,
      inStock: mergedInStock,
      rawInStock: mergedInStock,
      stockOutDate: mergedInStock ? null : (fullDish.stockOutDate ?? fullDish.stock_out_date ?? null),
      stockOutMode: mergedInStock ? null : (fullDish.stockOutMode ?? fullDish.stock_out_mode ?? null),
      portionVariants
    }
  };
}

export function restoreLegacyHalfFullPair(mergedDish) {
  const variants = normalizePortionVariants(mergedDish?.portionVariants ?? mergedDish?.portion_variants);
  const backup = variants?.legacyPairBackup;
  if (!backup?.halfDish || !backup?.fullDish) return null;
  return {
    halfDish: {
      ...backup.halfDish,
      portionVariants: null,
      portion_variants: null
    },
    fullDish: {
      ...backup.fullDish,
      portionVariants: null,
      portion_variants: null
    }
  };
}
