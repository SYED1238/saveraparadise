/**
 * Cloudflare R2 Integration Service
 * S3-compatible Object Storage for Savera Dish Photos & Menu Assets.
 * All privileged operations (upload, list, delete) route through serverless API endpoints (/api/r2-*)
 * so secret keys are never exposed in client-side JavaScript bundles.
 */

import { getAdminAuthHeaders, ensureAdminToken } from './securityUtils.js';

function normalizeRasterMimeType(rawMime) {
  const normalized = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (normalized === 'image/jpg') return 'image/jpeg';
  return normalized;
}

function detectRasterMimeFromBytes(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
    bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function notifyAdminAuthExpired(action) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('quickbite:auth-expired', {
      detail: { role: 'admin', action }
    }));
  }
}

async function extractR2ErrorMessage(res, fallbackMsg) {
  const errText = await res.text().catch(() => '');
  if (errText) {
    try {
      const parsed = JSON.parse(errText);
      if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {}
    if (errText.length < 220 && !errText.trim().startsWith('<')) {
      return errText.trim();
    }
  }
  return fallbackMsg;
}

export const R2_CONFIG = {
  ENDPOINT: (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_R2_ENDPOINT) || '',
  HOST: (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_R2_HOST) || '',
  BUCKET_NAME: (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_R2_BUCKET) || '',
  REGION: (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_R2_REGION) || 'auto',
  SERVICE: 's3',
  PUBLIC_DOMAIN: (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_R2_PUBLIC_DOMAIN) || (typeof localStorage !== 'undefined' && localStorage.getItem('quickbite_r2_public_domain')) || ''
};

class CloudflareR2Service {
  constructor() {
    this.endpoint = R2_CONFIG.ENDPOINT;
    this.host = R2_CONFIG.HOST;
    this.bucket = R2_CONFIG.BUCKET_NAME;
    this.region = R2_CONFIG.REGION;
    this.service = R2_CONFIG.SERVICE;
    this.publicDomain = R2_CONFIG.PUBLIC_DOMAIN;
  }

  setPublicDomain(domain) {
    this.publicDomain = domain ? domain.trim().replace(/\/$/, '') : '';
    if (typeof localStorage !== 'undefined') {
      if (this.publicDomain) {
        localStorage.setItem('quickbite_r2_public_domain', this.publicDomain);
      } else {
        localStorage.removeItem('quickbite_r2_public_domain');
      }
    }
  }

  /**
   * Generates a permanent URL for an R2 key.
   * If a custom public domain is configured, returns that; otherwise returns the permanent proxy endpoint.
   */
  async generatePresignedGetUrl(key) {
    if (this.publicDomain) {
      return `${this.publicDomain}/${encodeURIComponent(key).replace(/%2F/g, '/')}`;
    }
    return `/api/r2-image?key=${encodeURIComponent(key)}`;
  }

  async _fetchWithAdminAuth(url, buildOptions, actionName = 'r2') {
    let authHeaders = getAdminAuthHeaders();
    if (!authHeaders['Authorization']) {
      await ensureAdminToken();
      authHeaders = getAdminAuthHeaders();
    }
    if (!authHeaders['Authorization']) {
      notifyAdminAuthExpired(actionName);
      return { res: null, authExpired: true };
    }

    let res = await fetch(url, buildOptions(authHeaders));

    // If unauthorized, attempt one token refresh and retry
    if (res.status === 401) {
      console.info('[R2] Session token expired or missing, auto-refreshing admin token...');
      const refreshedToken = await ensureAdminToken('admin', true);
      if (refreshedToken) {
        res = await fetch(url, buildOptions(getAdminAuthHeaders()));
      }
      if (!refreshedToken || res.status === 401) {
        notifyAdminAuthExpired(actionName);
        return { res, authExpired: true };
      }
    }

    return { res, authExpired: false };
  }

  /**
   * Upload an image (File, Blob, or base64 Data URL) to Cloudflare R2 via authenticated server proxy
   * @param {File|Blob|string} fileOrDataUrl Image file or Base64 string
   * @param {string} originalFileName Original filename
   * @param {'dishes'|'categories'|'corners'} folder Subfolder/prefix
   * @param {{ signal?: AbortSignal }} [options] Optional request options
   */
  async uploadImage(fileOrDataUrl, originalFileName = 'dish_image.jpg', folder = 'dishes', options = {}) {
    let arrayBuffer;
    let mimeType = 'image/jpeg';
    let fileName = originalFileName;
    const lowerOrig = String(originalFileName || '').toLowerCase();
    const isCorner = folder === 'corners' || lowerOrig.startsWith('corner_') || lowerOrig.startsWith('main_corner_');
    const isCategory = !isCorner && (folder === 'categories' || lowerOrig.startsWith('category_'));
    const folderName = isCorner ? 'corners' : (isCategory ? 'categories' : 'dishes');
    const filePrefix = isCorner ? 'corner_' : (isCategory ? 'category_' : 'dish_');
    let key = '';

    try {
      if (typeof fileOrDataUrl === 'string') {
        const commaIdx = fileOrDataUrl.indexOf(',');
        const headerPart = commaIdx >= 0 ? fileOrDataUrl.slice(0, commaIdx) : '';
        const payloadPart = commaIdx >= 0 ? fileOrDataUrl.slice(commaIdx + 1).trim() : '';
        if (commaIdx <= 0 || !/;base64(?:$|;)/i.test(headerPart) || !payloadPart) {
          return {
            success: false,
            status: 415,
            error: 'Unsupported or unreadable image data. Please try a JPG, PNG, WebP, or GIF image.',
            key: '',
            url: null
          };
        }
        const mimeMatch = headerPart.match(/:([^;]+);/i);
        if (mimeMatch) mimeType = normalizeRasterMimeType(mimeMatch[1]);
        let binaryString;
        try {
          binaryString = atob(payloadPart.replace(/\s+/g, ''));
        } catch {
          return {
            success: false,
            status: 415,
            error: 'Unsupported or corrupted image data. Please try a JPG, PNG, WebP, or GIF image.',
            key: '',
            url: null
          };
        }
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
          bytes[i] = binaryString.charCodeAt(i);
        }
        const detectedMime = detectRasterMimeFromBytes(bytes);
        if (detectedMime) {
          mimeType = detectedMime;
        }
        arrayBuffer = bytes.buffer;
        const ext = (mimeType.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
        const cleanName = (originalFileName || '')
          .replace(/\.[^/.]+$/, '')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 45);
        fileName = cleanName
          ? `${filePrefix}${Date.now()}_${cleanName}.${ext}`
          : `${filePrefix}${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
      } else if (fileOrDataUrl && typeof fileOrDataUrl.arrayBuffer === 'function') {
        arrayBuffer = await fileOrDataUrl.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        const detectedMime = detectRasterMimeFromBytes(bytes);
        mimeType = detectedMime || normalizeRasterMimeType(fileOrDataUrl.type) || 'image/jpeg';
        const cleanName = (fileOrDataUrl.name || 'photo.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
        fileName = `${filePrefix}${Date.now()}_${cleanName}`;
      } else {
        return {
          success: false,
          status: 400,
          error: 'No image file provided.',
          key: '',
          url: null
        };
      }

      if (!arrayBuffer || arrayBuffer.byteLength === 0) {
        return {
          success: false,
          status: 400,
          error: 'Selected image file is empty.',
          key: '',
          url: null
        };
      }

      key = `${folderName}/${fileName}`;

      const { res, authExpired } = await this._fetchWithAdminAuth(
        '/api/r2-upload',
        (authHeaders) => ({
          method: 'POST',
          headers: {
            'Content-Type': mimeType,
            'x-filename': fileName,
            'x-key': key,
            ...authHeaders
          },
          body: arrayBuffer,
          ...(options?.signal ? { signal: options.signal } : {})
        }),
        'r2_upload'
      );

      if (authExpired) {
        return {
          success: false,
          status: 401,
          authExpired: true,
          error: 'Admin session expired. Please re-enter your PIN and retry.',
          key,
          url: null
        };
      }

      if (res && res.ok) {
        const data = await res.json();
        if (data && data.url) {
          return {
            success: true,
            key: data.key || key,
            url: data.url
          };
        }
        return {
          success: false,
          status: res.status,
          error: 'Cloud upload finished without an image URL. Please retry.',
          key,
          url: null
        };
      }

      if (res) {
        const errMsg = await extractR2ErrorMessage(res, `Image upload failed (HTTP ${res.status}).`);
        console.warn(`[R2] Upload responded with HTTP ${res.status}:`, errMsg);
        return {
          success: false,
          status: res.status,
          error: errMsg,
          key,
          url: null
        };
      }
    } catch (proxyErr) {
      const isAbort = proxyErr?.name === 'AbortError';
      console.warn('[R2] Server proxy upload unavailable:', proxyErr?.message || proxyErr);
      return {
        success: false,
        status: 0,
        networkError: true,
        timedOut: isAbort,
        error: isAbort
          ? 'Upload timed out. Please verify your connection and retry.'
          : (proxyErr?.message || 'Network error while uploading image.'),
        key,
        url: null
      };
    }

    return {
      success: false,
      error: 'Image upload failed. Please retry.',
      key,
      url: null
    };
  }

  /**
   * List uploaded dish images stored in the R2 bucket via server proxy
   */
  async listImages(prefix = 'dishes/') {
    try {
      const { res: response, authExpired } = await this._fetchWithAdminAuth(
        `/api/r2-list?prefix=${encodeURIComponent(prefix)}`,
        (authHeaders) => ({ headers: { ...authHeaders } }),
        'r2_list'
      );
      if (authExpired || !response || !response.ok) return [];
      const data = await response.json();
      return data.files || data.items || [];
    } catch (e) {
      console.warn('[Cloudflare R2] List error:', e.message);
      return [];
    }
  }

  /**
   * Delete an image from Cloudflare R2 bucket by key or proxy URL
   * @param {string} keyOrUrl - Object key or proxy URL
   * @returns {Promise<boolean>}
   */
  async deleteImage(keyOrUrl) {
    if (!keyOrUrl) return false;
    try {
      let key = keyOrUrl;
      if (keyOrUrl.includes('?key=')) {
        try {
          const u = new URL(keyOrUrl, window.location.origin);
          key = u.searchParams.get('key') || keyOrUrl;
        } catch {
          key = keyOrUrl.split('?key=')[1] || keyOrUrl;
        }
      } else if (/^https?:\/\//i.test(keyOrUrl)) {
        try {
          const u = new URL(keyOrUrl);
          key = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
        } catch {}
      }

      const { res: response, authExpired } = await this._fetchWithAdminAuth(
        '/api/r2-delete',
        (authHeaders) => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders
          },
          body: JSON.stringify({ key })
        }),
        'r2_delete'
      );
      if (authExpired || !response) return false;
      return response.ok;
    } catch (e) {
      console.warn('[Cloudflare R2] Delete error:', e.message);
      return false;
    }
  }
}

export const cloudflareR2Service = new CloudflareR2Service();
