/**
 * Security Utilities
 * Defensive sanitation against XSS, script injection, and protocol manipulation,
 * plus cryptographic session authentication for Staff/Rider portals.
 */

const HTML_ENTITY_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#x60;'
};

/**
 * Escapes unsafe characters in a string to prevent Cross-Site Scripting (XSS).
 * Handles null, undefined, numbers, and strings gracefully.
 * @param {any} str Input to escape
 * @returns {string} Safe HTML string
 */
export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  if (typeof str !== 'string') {
    if (typeof str === 'number' || typeof str === 'boolean') return String(str);
    try {
      str = String(str);
    } catch {
      return '';
    }
  }
  return str.replace(/[&<>"'`]/g, char => HTML_ENTITY_MAP[char] || char);
}

/**
 * Validates and sanitizes URLs to prevent javascript:, vbscript:, and SVG data: XSS schemes.
 * @param {string} url
 * @param {string} fallback Safe fallback URL
 * @returns {string} Sanitized URL
 */
export function sanitizeUrl(url, fallback = '#') {
  if (!url || typeof url !== 'string') return fallback;
  const trimmed = url.trim();
  // Strip control characters, null bytes, and non-printable whitespace before validating protocol
  const normalized = trimmed.replace(/[\u0000-\u0020\u007F]+/g, '');
  // Disallow javascript:, vbscript:, and non-raster data: schemes
  if (/^(javascript|vbscript):/i.test(normalized)) return fallback;
  if (/^data:/i.test(normalized)) {
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(normalized)) {
      return fallback;
    }
  }
  return escapeHtml(trimmed);
}

/**
 * Sanitizes phone numbers strictly allowing digits and optional leading +.
 * @param {string} phone
 * @returns {string} Clean digits
 */
export function sanitizePhone(phone) {
  if (phone === null || phone === undefined) return '';
  const str = String(phone).trim();
  return str.replace(/[^0-9+]/g, '').slice(0, 16);
}

// ========================================================
// CRYPTOGRAPHIC PASSCODE & PORTAL ACCESS GUARDS
// ========================================================
// Note: Admin authentication is verified strictly server-side via /api/admin-auth.
export const DEFAULT_RIDER_PIN_HASHES = [
  'eee788b8ab81ff42dc330a2c98a6d3cf85c057bf04ede2b3a16338b2d89682d8',
  '012a6ee17e053a20580661118dc93699ac64b6cb392a7292c80fda18e355490d',
  '558d11bd0a2a64471d5705c01e28094283aeb0b4fcb5f36c1dbbc14aeb267fa6',
  '6110c9bd14ac3f6b91b8c4d77bfe65a3fb62105cf5664cb4cb2f2d03f43a41f1'
];
export const DEFAULT_RIDER_PIN_HASH = DEFAULT_RIDER_PIN_HASHES[0];

export const DEFAULT_OWNER_PIN_HASH = 'abcb00b12750a6e83eef857f2b2f5809864ced8e2b81cbfe784cba2a36e197e8';
export const DEFAULT_ADMIN_PIN_HASH = 'b513ba98b2877394828a995d6d969b6a0d525243714ddb1b78d6f1d2f1c2398e';

const STORAGE_KEYS = {
  ADMIN_AUTH: 'quickbite_admin_session_auth',
  RIDER_AUTH: 'quickbite_rider_session_auth',
  OWNER_AUTH: 'quickbite_owner_session_auth',
  CORNER_AUTH: 'quickbite_corner_session_auth',
  ADMIN_CUSTOM_HASH: 'quickbite_admin_custom_pin_hash',
  RIDER_CUSTOM_HASH: 'quickbite_rider_custom_pin_hash'
};

function getSessionAuthStorageKey(role) {
  if (role === 'admin') return STORAGE_KEYS.ADMIN_AUTH;
  if (role === 'rider') return STORAGE_KEYS.RIDER_AUTH;
  if (role === 'corner') return STORAGE_KEYS.CORNER_AUTH;
  return STORAGE_KEYS.OWNER_AUTH;
}

function getTokenStorageKey(role) {
  if (role === 'owner') return 'quickbite_owner_token';
  if (role === 'rider') return 'quickbite_rider_token';
  if (role === 'corner') return 'quickbite_corner_token';
  return 'quickbite_admin_token';
}

/**
 * Pure JavaScript standard SHA-256 fallback implementation
 * Produces full 64-character NIST SHA-256 hex digest when crypto.subtle is unavailable
 */
function sha256PureJs(ascii) {
  function rightRotate(value, amount) {
    return (value >>> amount) | (value << (32 - amount));
  }
  const mathPow = Math.pow;
  const maxWord = mathPow(2, 32);
  const lengthProperty = 'length';
  let i, j;
  let result = '';
  const words = [];
  const asciiBitLength = ascii[lengthProperty] * 8;
  let hash = [];
  const k = [];
  let primeCounter = 0;
  const isComposite = {};
  for (let candidate = 2; primeCounter < 64; candidate++) {
    if (!isComposite[candidate]) {
      for (i = 0; i < 313; i += candidate) {
        isComposite[i] = candidate;
      }
      hash[primeCounter] = (mathPow(candidate, .5) * maxWord) | 0;
      k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
    }
  }
  hash = hash.slice(0, 8);
  ascii += '\x80';
  while (ascii[lengthProperty] % 64 - 56) ascii += '\x00';
  for (i = 0; i < ascii[lengthProperty]; i++) {
    j = ascii.charCodeAt(i);
    if (j >> 8) return '';
    words[i >> 2] |= j << ((3 - i) % 4) * 8;
  }
  words[words[lengthProperty]] = ((asciiBitLength / maxWord) | 0);
  words[words[lengthProperty]] = (asciiBitLength);
  for (j = 0; j < words[lengthProperty];) {
    const w = words.slice(j, j += 16);
    const oldHash = hash;
    hash = hash.slice(0, 8);
    for (i = 0; i < 64; i++) {
      const i2 = i + j;
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const temp1 = hash[7]
        + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
        + ((e & hash[5]) ^ ((~e) & hash[6]))
        + k[i]
        + (w[i] = (i < 16) ? w[i] : (
            w[i - 16]
            + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
            + w[i - 7]
            + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0
        );
      const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
        + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
      hash = [(temp1 + temp2) | 0].concat(hash);
      hash[4] = (hash[4] + temp1) | 0;
    }
    for (i = 0; i < 8; i++) {
      hash[i] = (hash[i] + oldHash[i]) | 0;
    }
  }
  for (i = 0; i < 8; i++) {
    for (j = 3; j + 1; j--) {
      const b = (hash[i] >> (j * 8)) & 255;
      result += ((b < 16) ? '0' : '') + b.toString(16);
    }
  }
  return result;
}

/**
 * Generates SHA-256 hash with a fixed salt for tamper-resistant PIN storage.
 * @param {string} pin
 * @returns {Promise<string>} Hex-encoded SHA-256 hash
 */
export async function hashPasscode(pin) {
  if (!pin || typeof pin !== 'string') return '';
  const trimmed = pin.trim();
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder();
    const data = enc.encode(`quickbite_salt_${trimmed}`);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // Standard 64-character SHA-256 fallback (never weak 32-bit FNV)
  return sha256PureJs(`quickbite_salt_${trimmed}`);
}

/**
 * Checks if the current browser session has unlocked the specified portal.
 * @param {'admin' | 'rider' | 'owner' | 'corner'} role
 * @returns {boolean}
 */
export function isStaffSessionActive(role) {
  try {
    const key = getSessionAuthStorageKey(role);
    let token = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    if (!token && (role === 'rider' || role === 'corner') && typeof localStorage !== 'undefined') {
      token = localStorage.getItem(key);
      if (token && typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(key, token);
      }
    }
    return Boolean(token && token.startsWith('qb_sess_') && token.length > 24);
  } catch {
    return false;
  }
}

/**
 * Returns authentication headers for protected Admin/Corner API routes.
 * Sends the server-verified signed bearer token.
 * @returns {Record<string, string>}
 */
export function getAdminAuthHeaders(role = 'admin') {
  let token = null;
  if (typeof sessionStorage !== 'undefined') {
    if (role === 'rider' || role === 'corner') {
      token = sessionStorage.getItem(getTokenStorageKey(role));
    } else if (role === 'owner') {
      token = sessionStorage.getItem('quickbite_owner_token') || sessionStorage.getItem('quickbite_admin_token');
    } else {
      token = sessionStorage.getItem('quickbite_admin_token') || sessionStorage.getItem('quickbite_owner_token');
    }
  }
  if (!token && (role === 'rider' || role === 'corner') && typeof localStorage !== 'undefined') {
    const storageKey = getTokenStorageKey(role);
    token = localStorage.getItem(storageKey);
    if (token && typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(storageKey, token);
    }
  }
  if (!token) return {};
  return {
    'Authorization': `Bearer ${token}`
  };
}

/**
 * Ensures a valid signed staff/corner session token is present in sessionStorage.
 * If token is missing or expired, fetches a fresh token via /api/admin-auth.
 * @returns {Promise<string|null>}
 */
export async function ensureAdminToken(requiredRole = 'admin', forceRefresh = false) {
  const tokenKey = getTokenStorageKey(requiredRole);
  let token = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(tokenKey) : null)
    || (requiredRole === 'admin' && typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_owner_token') : null)
    || (requiredRole !== 'rider' && requiredRole !== 'corner' && typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('quickbite_admin_token') : null);
  if (!token && (requiredRole === 'rider' || requiredRole === 'corner') && typeof localStorage !== 'undefined') {
    token = localStorage.getItem(tokenKey);
    if (token && typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(tokenKey, token);
    }
  }
  if (token && token.includes('.')) {
    try {
      const parts = token.split('.');
      if (parts.length === 2) {
        const base64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
        const padLen = (4 - (base64.length % 4)) % 4;
        const paddedBase64 = base64 + '='.repeat(padLen);
        const json = decodeURIComponent(atob(paddedBase64).split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join(''));
        const payload = JSON.parse(json);
        const hasRole = !requiredRole || requiredRole === 'admin' ? (payload.role === 'admin' || payload.role === 'owner') : payload.role === requiredRole;
        if (!forceRefresh && hasRole && payload.exp && (payload.exp - Date.now() > 60000)) {
          if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
            try { window.AndroidNative.setStaffAuthToken(token); } catch {}
          }
          if (payload.role === 'corner' && payload.cornerId && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setCornerId === 'function') {
            try { window.AndroidNative.setCornerId(payload.cornerId); } catch {}
          }
          return token;
        }
      }
    } catch {}
  }

  // Token is missing or expired. Attempt to refresh token via /api/admin-auth if staff session is active
  const isTargetStaffActive = requiredRole === 'owner'
    ? isStaffSessionActive('owner')
    : ((requiredRole === 'rider' || requiredRole === 'corner')
      ? isStaffSessionActive(requiredRole)
      : (isStaffSessionActive('admin') || isStaffSessionActive('owner')));
  if (isTargetStaffActive && typeof fetch !== 'undefined') {
    try {
      let res = null;
      if (token) {
        res = await fetch('/api/admin-auth', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          credentials: 'include',
          body: JSON.stringify({ action: 'refresh', token })
        });
      }
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.token) {
          const matchesRole = !requiredRole || requiredRole === 'admin'
            ? (data.role === 'admin' || data.role === 'owner')
            : (data.role === requiredRole);
          if (!matchesRole) {
            return null;
          }
          if (data.role === 'owner') {
            if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_owner_token', data.token);
          } else if (data.role === 'rider') {
            if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_rider_token', data.token);
            if (typeof localStorage !== 'undefined') localStorage.setItem('quickbite_rider_token', data.token);
          } else if (data.role === 'corner') {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem('quickbite_corner_token', data.token);
              if (data.cornerId) sessionStorage.setItem('quickbite_corner_id', data.cornerId);
              if (data.corner) sessionStorage.setItem('quickbite_corner_profile', JSON.stringify(data.corner));
            }
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('quickbite_corner_token', data.token);
              if (data.cornerId) localStorage.setItem('quickbite_corner_id', data.cornerId);
              if (data.corner) localStorage.setItem('quickbite_corner_profile', JSON.stringify(data.corner));
            }
            if (data.cornerId && typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setCornerId === 'function') {
              try { window.AndroidNative.setCornerId(data.cornerId); } catch {}
            }
          } else {
            if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('quickbite_admin_token', data.token);
          }
          if (typeof window !== 'undefined' && window.AndroidNative && typeof window.AndroidNative.setStaffAuthToken === 'function') {
            try { window.AndroidNative.setStaffAuthToken(data.token); } catch {}
          }
          return data.token;
        }
      }
    } catch (err) {
      console.warn('[Security] ensureAdminToken refresh error:', err);
    }
  }

  return null;
}

/**
 * Stores an authenticated staff session token for this browser tab.
 * @param {'admin' | 'rider' | 'owner' | 'corner'} role
 */
export function setStaffSessionActive(role) {
  try {
    const key = getSessionAuthStorageKey(role);
    const arr = new Uint8Array(24);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < arr.length; i++) {
        arr[i] = Math.floor(Math.random() * 256);
      }
    }
    const token = 'qb_sess_' + Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(key, token);
    }
    if ((role === 'rider' || role === 'corner') && typeof localStorage !== 'undefined') {
      localStorage.setItem(key, token);
    }
  } catch {}
}

/**
 * Clears the authenticated staff session (locks portal).
 * @param {'admin' | 'rider' | 'owner' | 'corner'} role
 */
export function clearStaffSession(role) {
  try {
    if (typeof window !== 'undefined' && window.AndroidNative) {
      if (typeof window.AndroidNative.setStaffAuthToken === 'function') {
        try { window.AndroidNative.setStaffAuthToken(''); } catch {}
      }
      if (role === 'corner') {
        if (typeof window.AndroidNative.setCornerId === 'function') {
          try { window.AndroidNative.setCornerId(''); } catch {}
        }
        if (typeof window.AndroidNative.stopAlarm === 'function') {
          try { window.AndroidNative.stopAlarm(); } catch {}
        }
      }
    }
    const key = getSessionAuthStorageKey(role);
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(key);
      if (role === 'admin') {
        sessionStorage.removeItem('quickbite_admin_token');
      } else if (role === 'owner') {
        sessionStorage.removeItem('quickbite_owner_token');
        sessionStorage.removeItem('quickbite_admin_token');
      } else if (role === 'rider') {
        sessionStorage.removeItem('quickbite_rider_token');
      } else if (role === 'corner') {
        sessionStorage.removeItem('quickbite_corner_token');
        sessionStorage.removeItem('quickbite_corner_id');
        sessionStorage.removeItem('quickbite_corner_profile');
      }
    }
    if (typeof localStorage !== 'undefined') {
      if (role === 'rider') {
        localStorage.removeItem(key);
        localStorage.removeItem('quickbite_rider_token');
      } else if (role === 'corner') {
        localStorage.removeItem(key);
        localStorage.removeItem('quickbite_corner_token');
        localStorage.removeItem('quickbite_corner_id');
        localStorage.removeItem('quickbite_corner_profile');
      } else if (role === 'admin') {
        localStorage.removeItem('quickbite_admin_token');
      } else if (role === 'owner') {
        localStorage.removeItem('quickbite_owner_token');
        localStorage.removeItem('quickbite_admin_token');
      }
    }
  } catch {}
}

/**
 * Verifies if entered PIN matches the configured server-side credentials.
 * @param {'admin' | 'rider' | 'corner'} role
 * @param {string} inputPin
 * @param {object} [options] Optional parameters (e.g. { cornerId })
 * @returns {Promise<boolean>}
 */
export async function verifyStaffPin(role, inputPin, options = {}) {
  if (!inputPin) return false;
  const cleanPin = String(inputPin).trim();
  if (!cleanPin || !/^\d{4,8}$/.test(cleanPin)) return false;

  // 1. Admin verification (strictly via server-side verification and signed session token)
  if (role === 'admin') {
    if (!/^\d{4}$/.test(cleanPin)) return false;
    try {
      const res = await fetch('/api/admin-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ pin: cleanPin })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.token && (data.role === 'admin' || data.role === 'owner')) {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem('quickbite_admin_token', data.token);
            if (data.role === 'owner') {
              sessionStorage.setItem('quickbite_owner_token', data.token);
            }
          }
          setStaffSessionActive('admin');
          return true;
        }
      }
    } catch (e) {
      console.warn('[Security] Admin server auth request failed:', e);
    }
    return false;
  }

  // 2. Outside Corner verification (strictly server-verified; never falls back locally)
  if (role === 'corner') {
    if (typeof fetch === 'undefined') return false;
    try {
      const bodyPayload = {
        pin: cleanPin,
        portal: 'corner',
        ...(options?.cornerId ? { cornerId: String(options.cornerId).trim().toLowerCase() } : {})
      };
      const res = await fetch('/api/admin-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(bodyPayload)
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (data && data.token && data.role === 'corner' && data.cornerId) {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('quickbite_corner_token', data.token);
          sessionStorage.setItem('quickbite_corner_id', data.cornerId);
          if (data.corner) sessionStorage.setItem('quickbite_corner_profile', JSON.stringify(data.corner));
        }
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('quickbite_corner_token', data.token);
          localStorage.setItem('quickbite_corner_id', data.cornerId);
          if (data.corner) localStorage.setItem('quickbite_corner_profile', JSON.stringify(data.corner));
        }
        setStaffSessionActive('corner');
        if (typeof window !== 'undefined' && window.AndroidNative) {
          if (typeof window.AndroidNative.setCornerId === 'function') {
            try { window.AndroidNative.setCornerId(data.cornerId); } catch {}
          }
          if (typeof window.AndroidNative.setStaffAuthToken === 'function') {
            try { window.AndroidNative.setStaffAuthToken(data.token); } catch {}
          }
        }
        return true;
      }
    } catch (e) {
      console.warn('[Security] Corner server auth request failed:', e?.message || e);
    }
    return false;
  }

  // 3. Rider verification (strictly registered riders created by Admin or default fleet)
  if (role === 'rider') {
    if (!/^\d{4,6}$/.test(cleanPin)) return false;
    if (typeof fetch !== 'undefined') {
      try {
        const res = await fetch('/api/admin-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ pin: cleanPin })
        });
        if (res.status === 401 || res.status === 403) {
          // Server explicitly rejected or deactivated this rider
          return false;
        }
        if (res.ok) {
          const data = await res.json();
          if (data && data.token && (data.role === 'rider' || data.role === 'admin' || data.role === 'owner')) {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem('quickbite_rider_token', data.token);
            }
            setStaffSessionActive('rider');
            return true;
          }
          return false;
        }
      } catch (e) {
        // Fall back to local admin-registered rider roster only when network is completely unreachable
        // (e.g. offline PWA or unit test mock environment). DEFAULT_RIDER_PIN_HASHES is strictly revoked.
        if (typeof localStorage !== 'undefined') {
          try {
            const rawRiders = localStorage.getItem('quickbite_riders');
            if (rawRiders) {
              const riders = JSON.parse(rawRiders);
              if (Array.isArray(riders) && riders.some(r => r && String(r.pin).trim() === cleanPin)) {
                setStaffSessionActive('rider');
                return true;
              }
            }
          } catch {}
        }
        console.warn('[Security] Rider server auth request failed:', e?.message || e);
        return false;
      }
    }

    return false;
  }

  return false;
}

/**
 * Signals to the inline HTML boot-recovery watchdog that the portal ES module booted cleanly,
 * clears any stale _fresh query parameter, and resets boot recovery retry counters.
 */
export function markPortalAppBooted() {
  if (typeof window === 'undefined') return;
  window.__saveraAppBooted = true;
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.add('savera-booted');
      document.documentElement.classList.remove('savera-boot-fallback');
    }
    const cleanParams = new URLSearchParams(window.location.search);
    if (cleanParams.has('_fresh')) {
      cleanParams.delete('_fresh');
      const nextSearch = cleanParams.toString();
      const cleanUrl = window.location.pathname + (nextSearch ? `?${nextSearch}` : '') + (window.location.hash || '');
      window.history.replaceState(window.history.state, '', cleanUrl);
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('savera_boot_recovery_state');
    }
  } catch {}
}
