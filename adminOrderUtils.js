import { getShiftStartTimeMs } from './dataService.js';

export const ADMIN_ORDER_STATUS_PRIORITY = Object.freeze({
  pending: 0,
  accepted: 1,
  cooking: 2,
  ready_for_pickup: 3,
  ready: 3,
  on_the_way: 4,
  delivered: 5,
  undelivered: 6,
  cancelled: 7
});

/**
 * Formats a Date or epoch timestamp into a local YYYY-MM-DD key.
 */
export function toAdminLocalDateKey(dateInput) {
  if (dateInput === null || dateInput === undefined || dateInput === '') return '';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Safely parses numeric epoch timestamps, numeric strings, or ISO dates; returns 0 when missing/invalid.
 */
export function parseAdminOrderTimestampMs(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  const str = String(val).trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Extracts the authoritative creation timestamp (ms) for an order.
 */
export function getAdminOrderCreatedMs(order) {
  if (!order || typeof order !== 'object') return 0;
  return (
    parseAdminOrderTimestampMs(order.createdAt ?? order.created_at) ||
    parseAdminOrderTimestampMs(order.updatedAt ?? order.updated_at) ||
    parseAdminOrderTimestampMs(order.deliveredAt ?? order.delivered_at) ||
    0
  );
}

/**
 * Extracts the numeric total amount (INR) from an order safely.
 */
export function getAdminOrderNumericTotal(order) {
  if (!order || typeof order !== 'object') return 0;
  if (typeof order.numericTotal === 'number' && Number.isFinite(order.numericTotal)) {
    return order.numericTotal;
  }
  if (typeof order.numeric_total === 'number' && Number.isFinite(order.numeric_total)) {
    return order.numeric_total;
  }
  const parsed = parseFloat(String(order.total ?? '0').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Resolves inclusive [startMs, endMs] window and human labels for an admin order date filter.
 * Default 'today' handles late-night operational rollover before 1:00 AM via getShiftStartTimeMs.
 */
export function getAdminOrderDateBounds(dateMode = 'today', customDateKey = '', refNow = Date.now()) {
  const safeNow = Number.isFinite(Number(refNow)) ? Number(refNow) : Date.now();
  const nowDate = new Date(safeNow);

  if (dateMode === 'all') {
    return {
      mode: 'all',
      dateKey: '',
      startMs: 0,
      endMs: Number.MAX_SAFE_INTEGER,
      shortLabel: 'All Dates',
      label: 'All Loaded Dates'
    };
  }

  if (dateMode === 'yesterday') {
    const yest = new Date(nowDate);
    yest.setDate(yest.getDate() - 1);
    const startMs = new Date(yest.getFullYear(), yest.getMonth(), yest.getDate(), 0, 0, 0, 0).getTime();
    const endMs = new Date(yest.getFullYear(), yest.getMonth(), yest.getDate(), 23, 59, 59, 999).getTime();
    const shortDate = yest.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    const fullDate = yest.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    return {
      mode: 'yesterday',
      dateKey: toAdminLocalDateKey(yest),
      startMs,
      endMs,
      shortLabel: `Yesterday (${shortDate})`,
      label: `Yesterday (${fullDate})`
    };
  }

  if (dateMode === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(String(customDateKey || '').trim())) {
    const [yyyy, mm, dd] = String(customDateKey).trim().split('-').map(Number);
    const target = new Date(yyyy, mm - 1, dd, 0, 0, 0, 0);
    if (!Number.isNaN(target.getTime()) && target.getFullYear() === yyyy && target.getMonth() === mm - 1 && target.getDate() === dd) {
      const startMs = target.getTime();
      const endMs = new Date(yyyy, mm - 1, dd, 23, 59, 59, 999).getTime();
      const shortDate = target.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      const fullDate = target.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      return {
        mode: 'custom',
        dateKey: `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`,
        startMs,
        endMs,
        shortLabel: shortDate,
        label: fullDate
      };
    }
  }

  // Default: 'today'
  const midnightMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0).getTime();
  const shiftStartMs = typeof getShiftStartTimeMs === 'function' ? getShiftStartTimeMs(safeNow) : midnightMs;
  const startMs = Math.min(midnightMs, shiftStartMs);
  const endMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 23, 59, 59, 999).getTime();
  const shortDate = nowDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const fullDate = nowDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  return {
    mode: 'today',
    dateKey: toAdminLocalDateKey(nowDate),
    startMs,
    endMs,
    shortLabel: `Today (${shortDate})`,
    label: `Today (${fullDate})`
  };
}

/**
 * Filters an order list to match the selected Admin date filter mode.
 */
export function filterOrdersByAdminDate(orders, dateMode = 'today', customDateKey = '', refNow = Date.now()) {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  if (dateMode === 'all') return list;
  const bounds = getAdminOrderDateBounds(dateMode, customDateKey, refNow);
  return list.filter(order => {
    const ts = getAdminOrderCreatedMs(order);
    if (!ts) return bounds.mode === 'today';
    return ts >= bounds.startMs && ts <= bounds.endMs;
  });
}

/**
 * Deterministically sorts an array of orders without mutating the source array.
 */
export function sortAdminOrders(orders, sortMode = 'newest') {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  const mode = ['newest', 'oldest', 'amount_desc', 'amount_asc', 'status'].includes(sortMode) ? sortMode : 'newest';

  return list.slice().sort((a, b) => {
    const tsA = getAdminOrderCreatedMs(a);
    const tsB = getAdminOrderCreatedMs(b);

    if (mode === 'oldest') {
      if (tsA !== tsB) return tsA - tsB;
    } else if (mode === 'amount_desc') {
      const amtDiff = getAdminOrderNumericTotal(b) - getAdminOrderNumericTotal(a);
      if (amtDiff !== 0) return amtDiff;
      if (tsB !== tsA) return tsB - tsA;
    } else if (mode === 'amount_asc') {
      const amtDiff = getAdminOrderNumericTotal(a) - getAdminOrderNumericTotal(b);
      if (amtDiff !== 0) return amtDiff;
      if (tsB !== tsA) return tsB - tsA;
    } else if (mode === 'status') {
      const stA = String(a.status || 'accepted').toLowerCase();
      const stB = String(b.status || 'accepted').toLowerCase();
      const rankA = ADMIN_ORDER_STATUS_PRIORITY[stA] ?? 99;
      const rankB = ADMIN_ORDER_STATUS_PRIORITY[stB] ?? 99;
      if (rankA !== rankB) return rankA - rankB;
      if (tsB !== tsA) return tsB - tsA;
    } else {
      // Default: 'newest'
      if (tsB !== tsA) return tsB - tsA;
    }

    return String(b.id || '').localeCompare(String(a.id || ''));
  });
}

/**
 * Formats an order timestamp into date & time strings for card badges and receipt modals.
 */
export function formatAdminOrderDateTime(timestamp, refNow = Date.now()) {
  const ts = parseAdminOrderTimestampMs(timestamp);
  if (!ts) {
    return {
      dateLabel: 'Just now',
      timeLabel: '',
      dateTimeCompact: 'Just now',
      fullLabel: 'Just now'
    };
  }
  const d = new Date(ts);
  const nowDate = new Date(Number.isFinite(Number(refNow)) ? Number(refNow) : Date.now());
  const sameYear = d.getFullYear() === nowDate.getFullYear();
  const dateLabel = d.toLocaleDateString('en-IN', sameYear
    ? { day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' }
  );
  const fullDateLabel = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  const timeLabel = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
  return {
    dateLabel,
    timeLabel,
    dateTimeCompact: `${dateLabel}, ${timeLabel}`,
    fullLabel: `${fullDateLabel}, ${timeLabel}`
  };
}
