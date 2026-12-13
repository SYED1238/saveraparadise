/**
 * Shared Storefront & Checkout Maintenance Window Helper
 * Keep api/_maintenance.js and functions/api/_maintenance.js identical.
 */

export const MAINTENANCE_WINDOW = Object.freeze({
  enabled: true,
  startIso: '2026-12-13T10:30:00+05:30',
  untilIso: '2026-12-13T12:30:00+05:30',
  startMs: Date.UTC(2026, 11, 13, 5, 0, 0),
  untilMs: Date.UTC(2026, 11, 13, 7, 0, 0),
  untilLabel: '12:30 PM',
  headline: 'We Are Under Maintenance',
  heroTitleLine1: 'We Are Under',
  heroTitleLine2: 'Maintenance',
  shortNotice: 'Do not order till 12:30 PM',
  message: 'We are under maintenance. Please do not order till 12:30 PM.',
  subtext: 'You can browse our menu freely. Ordering resumes automatically at 12:30 PM IST.'
});

export function isRunningInNodeTestRunner() {
  return Boolean(
    typeof process !== 'undefined' &&
    process.env &&
    (
      process.env.NODE_ENV === 'test' ||
      typeof process.env.NODE_TEST_CONTEXT !== 'undefined' ||
      process.env.npm_lifecycle_event === 'test'
    )
  );
}

function resolveNowEpochMs(nowInput) {
  if (nowInput === null || nowInput === undefined) return Date.now();
  if (nowInput instanceof Date) return nowInput.getTime();
  if (typeof nowInput === 'number') return nowInput;
  if (typeof nowInput === 'string' && nowInput.trim()) return Date.parse(nowInput);
  return Date.now();
}

export function getMaintenanceState(nowInput = null, options = {}) {
  const enforceInTest = Boolean(options && options.enforceInTest);
  if (nowInput === null && isRunningInNodeTestRunner() && !enforceInTest) {
    return {
      active: false,
      ...MAINTENANCE_WINDOW,
      remainingMs: 0,
      remainingSeconds: 0,
      clockStr: '00:00',
      humanStr: '0m 0s',
      humanShort: '0m'
    };
  }

  const nowMs = resolveNowEpochMs(nowInput);
  const startMs = MAINTENANCE_WINDOW.startMs;
  const untilMs = MAINTENANCE_WINDOW.untilMs;
  const active = Boolean(
    MAINTENANCE_WINDOW.enabled &&
    Number.isFinite(nowMs) &&
    nowMs >= startMs &&
    nowMs < untilMs
  );

  const remainingMs = active ? Math.max(0, untilMs - nowMs) : 0;
  const remainingSeconds = active ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
  const hrs = Math.floor(remainingSeconds / 3600);
  const mins = Math.floor((remainingSeconds % 3600) / 60);
  const secs = remainingSeconds % 60;

  const clockStr = hrs > 0
    ? `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  const humanStr = hrs > 0 ? `${hrs}h ${mins}m ${secs}s` : `${mins}m ${secs}s`;
  const humanShort = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;

  return {
    active,
    ...MAINTENANCE_WINDOW,
    remainingMs,
    remainingSeconds,
    clockStr,
    humanStr,
    humanShort
  };
}

export function resolveServerMaintenanceState(body = null, allowTestOverrides = false) {
  const useOverride = Boolean(allowTestOverrides && body && typeof body === 'object');
  const nowInput = (useOverride && body.__testNowMs !== undefined) ? body.__testNowMs : null;
  const enforceInTest = Boolean(useOverride && body.__testEnforceMaintenance === true);
  return getMaintenanceState(nowInput, { enforceInTest });
}
