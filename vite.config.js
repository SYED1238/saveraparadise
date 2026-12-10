import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import crypto from 'crypto';
import https from 'https';
import fs from 'fs';
import { verifyAdminToken, verifyAdminPin, createAdminToken, getPinRole, signData, safeEqual, authenticateCornerPin, verifyCornerSessionActive } from './api/_auth.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

const env = {
  ...loadEnv(process.env.NODE_ENV || 'development', process.cwd(), ''),
  ...loadEnv(process.env.NODE_ENV || 'development', __dirname, '')
};
Object.assign(process.env, env);

const R2_CONFIG = {
  ENDPOINT: env.R2_ENDPOINT || process.env.R2_ENDPOINT || '',
  HOST: env.R2_HOST || process.env.R2_HOST || '',
  BUCKET_NAME: env.R2_BUCKET_NAME || process.env.R2_BUCKET_NAME || '',
  ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID || '',
  SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY || '',
  REGION: env.R2_REGION || process.env.R2_REGION || 'auto',
  SERVICE: 's3'
};

function hmac(key, string) {
  return crypto.createHmac('sha256', key).update(string).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function getSigningKey(secretKey, dateStamp, region, service) {
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  return kSigning;
}

function awsUriEncode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%2F/g, '/');
}

function generatePresignedGetUrl(key) {
  if (R2_CONFIG.PUBLIC_DOMAIN) {
    return `${R2_CONFIG.PUBLIC_DOMAIN}/${awsUriEncode(key)}`;
  }
  return `/api/r2-image?key=${encodeURIComponent(key)}`;
}

function r2DevMiddlewarePlugin() {
  return {
    name: 'r2-dev-middleware',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ? req.url.split('?')[0] : '';

        // Clean URL mapping for dev server (e.g. /owner -> /owner.html, /admin -> /admin.html)
        const cleanUrlMap = {
          '/admin': '/admin.html',
          '/owner': '/owner.html',
          '/delivery': '/delivery.html',
          '/corner': '/corner.html',
          '/about': '/about.html',
          '/contact': '/contact.html',
          '/pricing': '/pricing.html',
          '/terms': '/terms.html',
          '/privacy': '/privacy.html',
          '/refund': '/refund.html',
          '/shipping': '/shipping.html',
          '/delete-account': '/delete-account.html',
          '/poster': '/qr-standee.html',
          '/rider-qr': '/rider-qr-standee.html',
          '/rider-apk': '/rider-qr-standee.html'
        };
        const normalized = url.replace(/\/+$/, '') || '/';
        if (cleanUrlMap[normalized]) {
          const query = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
          req.url = cleanUrlMap[normalized] + query;
        }

        // Serve direct CSS stylesheet requests with authoritative text/css Content-Type only for <link> stylesheets (not JS imports)
        if (url.endsWith('.css') && !req.url.includes('import') && req.headers['sec-fetch-dest'] === 'style') {
          const cleanPath = url.replace(/^\/+/, '');
          const localPath = resolve(__dirname, cleanPath);
          const publicPath = resolve(__dirname, 'public', cleanPath);
          const targetPath = fs.existsSync(localPath) ? localPath : (fs.existsSync(publicPath) ? publicPath : null);
          if (targetPath) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/css; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            return res.end(fs.readFileSync(targetPath));
          }
        }

        // POST /api/admin-auth
        if (req.method === 'POST' && url === '/api/admin-auth') {
          const chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
              const isRefresh = body?.action === 'refresh' || Boolean(body?.refreshToken);
              if (isRefresh) {
                const rawToken = body?.token || body?.refreshToken || (req.headers['authorization']?.startsWith('Bearer ') ? req.headers['authorization'].slice(7) : null);
                if (rawToken && typeof rawToken === 'string' && rawToken.includes('.')) {
                  const parts = rawToken.split('.');
                  if (parts.length === 2) {
                    const [payloadB64, signature] = parts;
                    const expectedSignature = signData(payloadB64);
                    if (safeEqual(signature, expectedSignature)) {
                      try {
                        const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
                        if (payload && ['admin', 'owner', 'rider', 'corner'].includes(payload.role)) {
                          const maxRefreshAge = 24 * 60 * 60 * 1000;
                          if (payload.iat && (Date.now() - payload.iat < maxRefreshAge)) {
                            if (payload.role === 'rider' && payload.riderPin) {
                              const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
                              const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
                              if (supabaseUrl && serviceKey) {
                                try {
                                  const { createClient } = await import('@supabase/supabase-js');
                                  const sb = createClient(supabaseUrl, serviceKey);
                                  const { data: dbRider, error } = await sb
                                    .from('riders')
                                    .select('pin, status')
                                    .eq('pin', String(payload.riderPin).trim())
                                    .maybeSingle();
                                  if (error || !dbRider || dbRider.status === 'inactive') {
                                    res.statusCode = 401;
                                    res.setHeader('Content-Type', 'application/json');
                                    return res.end(JSON.stringify({ error: 'Rider account is deactivated or no longer exists' }));
                                  }
                                } catch {}
                              }
                            }
                            let refreshedCorner = null;
                            if (payload.role === 'corner') {
                              if (!payload.cornerId) {
                                res.statusCode = 401;
                                res.setHeader('Content-Type', 'application/json');
                                return res.end(JSON.stringify({ error: 'Corner session missing corner scope' }));
                              }
                              const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
                              const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
                              const cornerCheck = await verifyCornerSessionActive(payload.cornerId, {
                                supabaseUrl,
                                serviceKey,
                                cornersList: body?.simulateCorners
                              });
                              if (!cornerCheck.valid) {
                                res.statusCode = 401;
                                res.setHeader('Content-Type', 'application/json');
                                return res.end(JSON.stringify({ error: 'Corner counter is deactivated or no longer exists' }));
                              }
                              refreshedCorner = cornerCheck.corner;
                            }
                            const extraPayload = (payload.role === 'rider' && payload.riderPin)
                              ? { riderPin: payload.riderPin }
                              : ((payload.role === 'corner' && payload.cornerId) ? { cornerId: payload.cornerId } : {});
                            const refreshedToken = createAdminToken(undefined, payload.role, extraPayload);
                            res.statusCode = 200;
                            res.setHeader('Content-Type', 'application/json');
                            return res.end(JSON.stringify({
                              success: true,
                              token: refreshedToken,
                              role: payload.role,
                              ...(payload.riderPin ? { riderPin: payload.riderPin } : {}),
                              ...(payload.role === 'corner' && payload.cornerId ? { cornerId: payload.cornerId, ...(refreshedCorner ? { corner: refreshedCorner } : {}) } : {}),
                              expiresIn: 43200
                            }));
                          }
                        }
                      } catch {}
                    }
                  }
                }
                res.statusCode = 401;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'Invalid or expired session. Please re-authenticate.' }));
              }

              const DEFAULT_RIDER_AVATAR_URL = '/api/r2-image?key=profile%2Fmale%2F3D_Cowboy_Male_Avatar_Icon___Minimalist_Round_Profile_Picture-removebg-preview.png';
              const DEFAULT_RIDER_PROFILES = {
                '2233': { name: 'Zaid Khan', phone: '+91 98451 22334', vehicle: '🏍️ Honda Activa 6G', avatar: '🏍️', avatarImg: DEFAULT_RIDER_AVATAR_URL, maxActiveOrders: 1 },
                '4422': { name: 'Tanveer Ahmed', phone: '+91 97777 66666', vehicle: '🏍️ Bajaj Pulsar 150', avatar: '🏍️', avatarImg: DEFAULT_RIDER_AVATAR_URL, maxActiveOrders: 1 },
                '4455': { name: 'Salman Ahmed', phone: '+91 96666 55555', vehicle: '🛵 TVS Jupiter', avatar: '🛵', avatarImg: DEFAULT_RIDER_AVATAR_URL, maxActiveOrders: 1 },
                '8811': { name: 'Arif Khan', phone: '+91 95555 44444', vehicle: '⚡ Ather 450X EV', avatar: '⚡', avatarImg: DEFAULT_RIDER_AVATAR_URL, maxActiveOrders: 1 }
              };

              const pin = body.pin;
              const portalHint = String(body?.portal || '').trim().toLowerCase();
              const requestedCornerId = body?.cornerId ? String(body.cornerId).trim().toLowerCase() : null;
              let role = portalHint === 'corner' ? null : getPinRole(pin);
              let dynamicRider = null;
              let dynamicCorner = null;

              if (portalHint !== 'corner') {
                if (!role || role === 'rider') {
                const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
                const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
                if (supabaseUrl && serviceKey) {
                  try {
                    const { createClient } = await import('@supabase/supabase-js');
                    const sb = createClient(supabaseUrl, serviceKey);
                    const { data: dbRider, error } = await sb
                      .from('riders')
                      .select('pin, name, phone, vehicle, status, avatar, avatar_img, max_active_orders, cash_settled_at, payout_paid_at, payout_amount_paid, trips, earnings, cash_handover_status, cash_handover_amount, cash_handover_requested_at')
                      .eq('pin', String(pin).trim())
                      .maybeSingle();

                    if (dbRider && dbRider.status === 'inactive') {
                      res.statusCode = 401;
                      res.setHeader('Content-Type', 'application/json');
                      return res.end(JSON.stringify({
                        error: 'Account is deactivated. Please contact restaurant management.',
                        inactive: true
                      }));
                    }

                    if (!error && dbRider && dbRider.status !== 'inactive') {
                      role = 'rider';
                      dynamicRider = dbRider;
                    }
                  } catch (sbErr) {
                    console.warn('[Vite Dev] Supabase rider query error:', sbErr?.message);
                  }
                } else if (body?.simulateDynamicRiders) {
                  const dynamicList = body.simulateDynamicRiders;
                  const matched = Array.isArray(dynamicList) ? dynamicList.find(r => String(r.pin).trim() === String(pin).trim()) : null;
                  if (matched) {
                    if (matched.status === 'inactive') {
                      res.statusCode = 401;
                      res.setHeader('Content-Type', 'application/json');
                      return res.end(JSON.stringify({
                        error: 'Account is deactivated. Please contact restaurant management.',
                        inactive: true
                      }));
                    }
                    role = 'rider';
                    dynamicRider = matched;
                  }
                }
                }
              }

              if (portalHint === 'corner' || !role) {
                const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
                const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
                const cornerAuth = await authenticateCornerPin(pin, {
                  cornerId: requestedCornerId,
                  supabaseUrl,
                  serviceKey,
                  cornersList: body?.simulateCorners
                });
                if (cornerAuth.matched && cornerAuth.corner) {
                  role = 'corner';
                  dynamicCorner = cornerAuth.corner;
                }
              }

              if (role) {
                const cleanPinStr = String(pin).trim();
                const extraPayload = role === 'rider'
                  ? { riderPin: cleanPinStr }
                  : (role === 'corner' && dynamicCorner?.id ? { cornerId: dynamicCorner.id } : {});
                const token = createAdminToken(undefined, role, extraPayload);
                let safeRiderProfile = null;
                if (role === 'rider') {
                  const fallbackProfile = DEFAULT_RIDER_PROFILES[cleanPinStr] || {};
                  safeRiderProfile = {
                    pin: cleanPinStr,
                    name: dynamicRider?.name || fallbackProfile.name || 'Delivery Partner',
                    phone: dynamicRider?.phone || fallbackProfile.phone || '',
                    vehicle: dynamicRider?.vehicle || fallbackProfile.vehicle || '🏍️ Bike',
                    status: dynamicRider?.status || 'online'
                  };
                  if (dynamicRider?.avatar || fallbackProfile.avatar) safeRiderProfile.avatar = dynamicRider?.avatar || fallbackProfile.avatar;
                  if (dynamicRider?.avatar_img || dynamicRider?.avatarImg || fallbackProfile.avatarImg) {
                    safeRiderProfile.avatarImg = dynamicRider?.avatar_img || dynamicRider?.avatarImg || fallbackProfile.avatarImg;
                  }
                  const maxActive = dynamicRider?.max_active_orders ?? dynamicRider?.maxActiveOrders ?? fallbackProfile.maxActiveOrders;
                  if (maxActive !== undefined) safeRiderProfile.maxActiveOrders = maxActive;
                  if (dynamicRider?.cash_settled_at !== undefined) safeRiderProfile.cashSettledAt = dynamicRider.cash_settled_at;
                  if (dynamicRider?.payout_paid_at !== undefined) safeRiderProfile.payoutPaidAt = dynamicRider.payout_paid_at;
                  if (dynamicRider?.payout_amount_paid !== undefined) safeRiderProfile.payoutAmountPaid = dynamicRider.payout_amount_paid;
                  if (dynamicRider?.trips !== undefined) safeRiderProfile.trips = dynamicRider.trips;
                  if (dynamicRider?.earnings !== undefined) safeRiderProfile.earnings = dynamicRider.earnings;
                  if (dynamicRider?.cash_handover_status) safeRiderProfile.cashHandoverStatus = dynamicRider.cash_handover_status;
                  if (dynamicRider?.cash_handover_amount !== undefined) safeRiderProfile.cashHandoverAmount = dynamicRider.cash_handover_amount;
                  if (dynamicRider?.cash_handover_requested_at) safeRiderProfile.cashHandoverRequestedAt = dynamicRider.cash_handover_requested_at;
                }
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({
                  success: true,
                  token,
                  role,
                  ...(role === 'rider' ? {
                    riderPin: cleanPinStr,
                    rider: safeRiderProfile
                  } : {}),
                  ...(role === 'corner' && dynamicCorner ? {
                    cornerId: dynamicCorner.id,
                    corner: dynamicCorner
                  } : {}),
                  expiresIn: 43200
                }));
              }
              res.statusCode = 401;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Invalid manager passcode' }));
            } catch (err) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Malformed JSON payload' }));
            }
          });
          return;
        }

        // 0. GET/HEAD /api/r2-image?key=dishes/...
        if ((req.method === 'GET' || req.method === 'HEAD') && url === '/api/r2-image') {
          const searchParams = new URL(req.url, 'http://localhost').searchParams;
          const key = searchParams.get('key');
          const cleanKey = key ? key.replace(/^\/+/, '') : '';
          const ALLOWED_EXPLICIT_IMAGE_KEYS = new Set(['34c6514b-d98d-4f05-8f42-baf71d9c49c4.webp']);
          const isAllowedFolder = cleanKey.startsWith('dishes/') || cleanKey.startsWith('categories/') || cleanKey.startsWith('corners/') || cleanKey.startsWith('profile/') || cleanKey.startsWith('homepage/');
          const isAllowedExplicit = ALLOWED_EXPLICIT_IMAGE_KEYS.has(cleanKey);
          if (!cleanKey || (!isAllowedFolder && !isAllowedExplicit) || cleanKey.includes('..') || !/^[a-zA-Z0-9_\-./() %]+$/.test(cleanKey)) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Invalid or missing image key' }));
          }

          // Local file fallback for static assets
          const localImgPath = resolve(__dirname, 'public/images', cleanKey.replace(/^dishes\//, ''));
          if (fs.existsSync(localImgPath) && fs.statSync(localImgPath).isFile()) {
            const mime = localImgPath.endsWith('.png') ? 'image/png' : 'image/jpeg';
            res.setHeader('Content-Type', mime);
            res.setHeader('Cache-Control', 'public, max-age=604800');
            return fs.createReadStream(localImgPath).pipe(res);
          }

          if (!R2_CONFIG.ACCESS_KEY_ID || !R2_CONFIG.SECRET_ACCESS_KEY) {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Storage credentials not configured in .env.local' }));
          }

          const date = new Date();
          const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
          const dateStamp = amzDate.substring(0, 8);
          const credentialScope = `${dateStamp}/${R2_CONFIG.REGION}/${R2_CONFIG.SERVICE}/aws4_request`;

          const canonicalUri = `/${R2_CONFIG.BUCKET_NAME}/${awsUriEncode(cleanKey)}`;
          const payloadHash = sha256Hex('');

          const canonicalHeaders = `host:${R2_CONFIG.HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
          const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

          const canonicalRequest = `GET\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
          const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

          const signingKey = getSigningKey(R2_CONFIG.SECRET_ACCESS_KEY, dateStamp, R2_CONFIG.REGION, R2_CONFIG.SERVICE);
          const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

          const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${R2_CONFIG.ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

          const getOptions = {
            hostname: R2_CONFIG.HOST,
            path: canonicalUri,
            method: 'GET',
            headers: {
              'host': R2_CONFIG.HOST,
              'x-amz-date': amzDate,
              'x-amz-content-sha256': payloadHash,
              'Authorization': authorizationHeader
            }
          };

          const r2Req = https.request(getOptions, (r2Res) => {
            if (r2Res.statusCode >= 200 && r2Res.statusCode < 300) {
              res.setHeader('Content-Type', r2Res.headers['content-type'] || 'image/jpeg');
              res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
              res.statusCode = r2Res.statusCode;
              r2Res.pipe(res);
            } else {
              res.statusCode = r2Res.statusCode || 404;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Image not found' }));
            }
          });

          r2Req.on('error', (err) => {
            res.statusCode = 502;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message }));
          });

          r2Req.end();
          return;
        }

        // 0b. GET/HEAD /api/r2-video
        if ((req.method === 'GET' || req.method === 'HEAD') && url === '/api/r2-video') {
          const defaultKey = 'Untitled design (17).mp4';
          const query = new URL(req.url, 'http://localhost').searchParams;
          let videoKey = query.get('key') || defaultKey;
          const cleanKey = videoKey.replace(/^\/+/, '');
          if (cleanKey.includes('..') || (!cleanKey.endsWith('.mp4') && !cleanKey.endsWith('.webm'))) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Invalid video key' }));
            return;
          }
          if (!R2_CONFIG.ACCESS_KEY_ID || !R2_CONFIG.SECRET_ACCESS_KEY) {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Storage credentials not configured in .env.local' }));
            return;
          }

          const rangeHeader = req.headers['range'] || null;
          const date = new Date();
          const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
          const dateStamp = amzDate.substring(0, 8);
          const credentialScope = `${dateStamp}/${R2_CONFIG.REGION}/${R2_CONFIG.SERVICE}/aws4_request`;
          const canonicalUri = `/${R2_CONFIG.BUCKET_NAME}/${awsUriEncode(cleanKey)}`;
          const payloadHash = sha256Hex('');

          let canonicalHeaders = `host:${R2_CONFIG.HOST}\n`;
          let signedHeaders = 'host';

          if (rangeHeader) {
            canonicalHeaders += `range:${rangeHeader}\n`;
            signedHeaders += ';range';
          }

          canonicalHeaders += `x-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
          signedHeaders += ';x-amz-content-sha256;x-amz-date';

          const canonicalRequest = `GET\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
          const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

          const signingKey = getSigningKey(R2_CONFIG.SECRET_ACCESS_KEY, dateStamp, R2_CONFIG.REGION, R2_CONFIG.SERVICE);
          const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

          const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${R2_CONFIG.ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

          const upstreamHeaders = {
            'host': R2_CONFIG.HOST,
            'x-amz-date': amzDate,
            'x-amz-content-sha256': payloadHash,
            'Authorization': authorizationHeader
          };
          if (rangeHeader) {
            upstreamHeaders['range'] = rangeHeader;
          }

          const getOptions = {
            hostname: R2_CONFIG.HOST,
            path: canonicalUri,
            method: 'GET',
            headers: upstreamHeaders
          };

          const r2Req = https.request(getOptions, (r2Res) => {
            r2Req.setTimeout(0);
            const status = r2Res.statusCode;
            try {
              if (status === 200 || status === 206) {
                if (!res.headersSent && !res.writableEnded) {
                  res.setHeader('Content-Type', r2Res.headers['content-type'] || 'video/mp4');
                  res.setHeader('Accept-Ranges', 'bytes');
                  if (r2Res.headers['content-range']) {
                    res.setHeader('Content-Range', r2Res.headers['content-range']);
                  }
                  if (r2Res.headers['content-length']) {
                    res.setHeader('Content-Length', r2Res.headers['content-length']);
                  }
                  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                  res.statusCode = status;
                }
                r2Res.pipe(res);
              } else {
                r2Res.resume();
                if (!res.headersSent && !res.writableEnded) {
                  res.statusCode = status || 404;
                  res.setHeader('Content-Type', 'application/json');
                  res.end(JSON.stringify({ error: 'Video not found' }));
                }
              }
            } catch (e) {}
          });

          r2Req.setTimeout(12000, () => {
            r2Req.destroy(new Error('R2 timeout'));
          });

          r2Req.on('error', (err) => {
            try {
              if (!res.headersSent && !res.writableEnded) {
                res.statusCode = 502;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: err.message }));
              }
            } catch {}
          });

          req.on('close', () => {
            r2Req.destroy();
          });

          r2Req.end();
          return;
        }

        // 1. POST /api/r2-upload
        if (req.method === 'POST' && url === '/api/r2-upload') {
          const auth = verifyAdminToken(req);
          if (!auth.valid) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: auth.error || 'Unauthorized: Admin session required' }));
          }

          const chunks = [];
          req.on('data', chunk => chunks.push(chunk));
          req.on('end', async () => {
            try {
              if (!R2_CONFIG.ACCESS_KEY_ID || !R2_CONFIG.SECRET_ACCESS_KEY) {
                res.statusCode = 503;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'R2 credentials not configured in .env.local' }));
              }
              const buffer = Buffer.concat(chunks);
              const rawMime = (req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
              const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
              const mimeType = allowedMimes.includes(rawMime) ? rawMime : 'image/jpeg';
              const rawKey = String(req.headers['x-key'] || `dishes/dish_${Date.now()}.jpg`).trim();
              const folder = rawKey.startsWith('categories/') ? 'categories' : (rawKey.startsWith('corners/') ? 'corners' : 'dishes');
              const sanitizedFilename = rawKey.split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '_');
              const key = `${folder}/${sanitizedFilename || `${folder}_${Date.now()}.jpg`}`;

              const date = new Date();
              const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
              const dateStamp = amzDate.substring(0, 8);
              const credentialScope = `${dateStamp}/${R2_CONFIG.REGION}/${R2_CONFIG.SERVICE}/aws4_request`;

              const canonicalUri = `/${R2_CONFIG.BUCKET_NAME}/${awsUriEncode(key)}`;
              const payloadHash = sha256Hex(buffer);

              const canonicalHeaders = `content-type:${mimeType}\nhost:${R2_CONFIG.HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
              const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

              const canonicalRequest = `PUT\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
              const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

              const signingKey = getSigningKey(R2_CONFIG.SECRET_ACCESS_KEY, dateStamp, R2_CONFIG.REGION, R2_CONFIG.SERVICE);
              const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

              const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${R2_CONFIG.ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

              const putOptions = {
                hostname: R2_CONFIG.HOST,
                path: canonicalUri,
                method: 'PUT',
                headers: {
                  'host': R2_CONFIG.HOST,
                  'content-type': mimeType,
                  'x-amz-date': amzDate,
                  'x-amz-content-sha256': payloadHash,
                  'Authorization': authorizationHeader,
                  'Content-Length': buffer.length
                }
              };

              const r2Req = https.request(putOptions, (r2Res) => {
                let r2Body = '';
                r2Res.on('data', c => r2Body += c);
                r2Res.on('end', () => {
                  if (r2Res.statusCode >= 200 && r2Res.statusCode < 300) {
                    const permanentUrl = generatePresignedGetUrl(key);
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify({ success: true, key, url: permanentUrl, directUrl: permanentUrl }));
                  } else {
                    res.statusCode = r2Res.statusCode || 500;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify({ error: r2Body || 'R2 upload failed' }));
                  }
                });
              });

              r2Req.on('error', (err) => {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: err.message }));
              });

              r2Req.write(buffer);
              r2Req.end();
            } catch (err) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // 2. GET /api/r2-list
        if (req.method === 'GET' && url === '/api/r2-list') {
          const auth = verifyAdminToken(req);
          if (!auth.valid) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: auth.error || 'Unauthorized: Admin session required to list storage objects' }));
          }
          try {
            const searchParams = new URL(req.url, 'http://localhost').searchParams;
            const requestedPrefix = searchParams.get('prefix') || 'dishes/';
            let sanitizedPrefix = String(requestedPrefix).trim().replace(/[^a-zA-Z0-9_\-\/]/g, '').replace(/^\/+/, '');
            if (!sanitizedPrefix) {
              sanitizedPrefix = 'dishes/';
            } else if (!sanitizedPrefix.endsWith('/')) {
              sanitizedPrefix += '/';
            }

            const date = new Date();
            const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
            const dateStamp = amzDate.substring(0, 8);
            const credentialScope = `${dateStamp}/${R2_CONFIG.REGION}/${R2_CONFIG.SERVICE}/aws4_request`;

            const canonicalUri = `/${R2_CONFIG.BUCKET_NAME}`;
            const canonicalQueryString = `list-type=2&prefix=${encodeURIComponent(sanitizedPrefix)}`;
            const payloadHash = sha256Hex('');

            const canonicalHeaders = `host:${R2_CONFIG.HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
            const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

            const canonicalRequest = `GET\n${canonicalUri}\n${canonicalQueryString}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
            const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

            const signingKey = getSigningKey(R2_CONFIG.SECRET_ACCESS_KEY, dateStamp, R2_CONFIG.REGION, R2_CONFIG.SERVICE);
            const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

            const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${R2_CONFIG.ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

            const listOptions = {
              hostname: R2_CONFIG.HOST,
              path: `${canonicalUri}?${canonicalQueryString}`,
              method: 'GET',
              headers: {
                'host': R2_CONFIG.HOST,
                'x-amz-date': amzDate,
                'x-amz-content-sha256': payloadHash,
                'Authorization': authorizationHeader
              }
            };

            const r2Req = https.request(listOptions, (r2Res) => {
              let body = '';
              r2Res.on('data', c => body += c);
              r2Res.on('end', () => {
                const keys = [];
                const regex = /<Key>([^<]+)<\/Key>/g;
                let match;
                while ((match = regex.exec(body)) !== null) {
                  const k = match[1];
                  if (k.startsWith(sanitizedPrefix)) {
                    keys.push(k);
                  }
                }

                const files = keys.map(k => ({
                  name: k.split('/').pop(),
                  key: k,
                  url: generatePresignedGetUrl(k),
                  directUrl: generatePresignedGetUrl(k)
                }));

                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ files }));
              });
            });

            r2Req.on('error', (err) => {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: err.message }));
            });

            r2Req.end();
          } catch (err) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }

        // 3. POST /api/r2-delete
        if (req.method === 'POST' && url === '/api/r2-delete') {
          const auth = verifyAdminToken(req);
          if (!auth.valid) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: auth.error || 'Unauthorized: Admin session required' }));
          }

          const chunks = [];
          req.on('data', chunk => chunks.push(chunk));
          req.on('end', async () => {
            try {
              const bodyStr = Buffer.concat(chunks).toString();
              let bodyJson = {};
              try { bodyJson = JSON.parse(bodyStr); } catch {}
              const rawKey = bodyJson.key;
              if (!rawKey || typeof rawKey !== 'string') {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'Image key is required' }));
              }
              const cleanKey = rawKey.trim();
              if ((!cleanKey.startsWith('dishes/') && !cleanKey.startsWith('categories/') && !cleanKey.startsWith('corners/')) || cleanKey.includes('..')) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'Invalid key: restricted to dishes/, categories/, and corners/' }));
              }

              const date = new Date();
              const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
              const dateStamp = amzDate.substring(0, 8);
              const credentialScope = `${dateStamp}/${R2_CONFIG.REGION}/${R2_CONFIG.SERVICE}/aws4_request`;

              const canonicalUri = `/${R2_CONFIG.BUCKET_NAME}/${awsUriEncode(cleanKey)}`;
              const payloadHash = sha256Hex('');

              const canonicalHeaders = `host:${R2_CONFIG.HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
              const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

              const canonicalRequest = `DELETE\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
              const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

              const signingKey = getSigningKey(R2_CONFIG.SECRET_ACCESS_KEY, dateStamp, R2_CONFIG.REGION, R2_CONFIG.SERVICE);
              const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

              const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${R2_CONFIG.ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

              const deleteOptions = {
                hostname: R2_CONFIG.HOST,
                path: canonicalUri,
                method: 'DELETE',
                headers: {
                  'host': R2_CONFIG.HOST,
                  'x-amz-date': amzDate,
                  'x-amz-content-sha256': payloadHash,
                  'Authorization': authorizationHeader
                }
              };

              const r2Req = https.request(deleteOptions, (r2Res) => {
                res.setHeader('Content-Type', 'application/json');
                if (r2Res.statusCode >= 200 && r2Res.statusCode < 300) {
                  res.end(JSON.stringify({ success: true, deletedKey: cleanKey }));
                } else {
                  res.statusCode = r2Res.statusCode || 500;
                  res.end(JSON.stringify({ error: 'Delete failed' }));
                }
              });

              r2Req.on('error', (err) => {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: err.message }));
              });

              r2Req.end();
            } catch (err) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        // 4. GET /api/ola-maps (Local dev proxy for Ola Maps API)
        if (req.method === 'GET' && url === '/api/ola-maps') {
          const searchParams = new URL(req.url, 'http://localhost').searchParams;
          const action = searchParams.get('action');
          const lat = searchParams.get('lat');
          const lng = searchParams.get('lng');
          const input = searchParams.get('input');
          const z = searchParams.get('z');
          const x = searchParams.get('x');
          const y = searchParams.get('y');
          const apiKey = process.env.OLA_MAPS_API_KEY || '';

          if (action === 'tile') {
            const parsedZ = parseInt(z, 10);
            const parsedX = parseInt(x, 10);
            const parsedY = parseInt(y, 10);
            if (isNaN(parsedZ) || isNaN(parsedX) || isNaN(parsedY) || parsedZ < 0 || parsedZ > 22 || parsedX < 0 || parsedY < 0) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Invalid tile coordinates' }));
            }
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
            res.setHeader('X-Content-Type-Options', 'nosniff');

            if (apiKey) {
              try {
                const tileUrl = `https://api.olamaps.io/tiles/vector/v1/styles/default-light-standard/${parsedZ}/${parsedX}/${parsedY}.png?api_key=${encodeURIComponent(apiKey)}`;
                const resp = await fetch(tileUrl, { headers: { 'Accept': 'image/png' }, signal: AbortSignal.timeout(5000) });
                if (resp.ok) {
                  const buf = Buffer.from(await resp.arrayBuffer());
                  res.statusCode = 200;
                  return res.end(buf);
                }
              } catch (tErr) {}
            }

            // Fallback to OSM if Ola Maps tile fails
            try {
              const fb = await fetch(`https://tile.openstreetmap.org/${parsedZ}/${parsedX}/${parsedY}.png`, { headers: { 'User-Agent': 'SaveraParadise/1.0' }, signal: AbortSignal.timeout(4000) });
              if (fb.ok) {
                const fbBuf = Buffer.from(await fb.arrayBuffer());
                res.statusCode = 200;
                return res.end(fbBuf);
              }
            } catch (e) {}

            res.statusCode = 502;
            return res.end();
          }

          if (!apiKey) {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Ola Maps API key not configured' }));
          }

          try {
            if (action === 'reverse') {
              const parsedLat = parseFloat(lat);
              const parsedLng = parseFloat(lng);
              if (isNaN(parsedLat) || isNaN(parsedLng)) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'Invalid coordinates' }));
              }
              const fetchUrl = `https://api.olamaps.io/places/v1/reverse-geocode?latlng=${parsedLat},${parsedLng}&api_key=${encodeURIComponent(apiKey)}`;
              const resp = await fetch(fetchUrl, { headers: { 'Accept': 'application/json' } });
              const data = await resp.json();
              res.statusCode = resp.status;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify(data));
            } else if (action === 'autocomplete') {
              if (!input || !input.trim()) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                return res.end(JSON.stringify({ error: 'Search input is required' }));
              }
              const fetchUrl = `https://api.olamaps.io/places/v1/autocomplete?input=${encodeURIComponent(input.trim())}&api_key=${encodeURIComponent(apiKey)}`;
              const resp = await fetch(fetchUrl, { headers: { 'Accept': 'application/json' } });
              const data = await resp.json();
              res.statusCode = resp.status;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify(data));
            } else {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              return res.end(JSON.stringify({ error: 'Unsupported action' }));
            }
          } catch (err) {
            res.statusCode = 502;
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify({ error: 'Ola Maps dev proxy failed: ' + err.message }));
          }
        }

        // 5. Local Dev Proxy for Serverless API Handlers (/api/checkout, /api/cashfree-*)
        const devServerlessRoutes = {
          '/api/checkout': './api/checkout.js',
          '/api/cashfree-generate-qr': './api/cashfree-generate-qr.js',
          '/api/cashfree-create-order': './api/cashfree-create-order.js',
          '/api/cashfree-payout': './api/cashfree-payout.js',
          '/api/admin-store': './api/admin-store.js',
          '/api/order-action': './api/order-action.js',
          '/api/customer-email': './api/customer-email.js',
          '/api/delete-account': './api/delete-account.js',
          '/api/push-subscribe': './api/push-subscribe.js'
        };

        if (devServerlessRoutes[url]) {
          const chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', async () => {
            try {
              const rawBody = Buffer.concat(chunks).toString();
              req.body = rawBody ? JSON.parse(rawBody) : {};
            } catch {
              req.body = {};
            }

            const parsedUrl = new URL(req.url, 'http://localhost');
            req.query = Object.fromEntries(parsedUrl.searchParams.entries());

            res.status = (code) => {
              res.statusCode = code;
              return res;
            };
            res.json = (data) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(data));
              return res;
            };
            res.send = (data) => {
              res.end(data);
              return res;
            };

            try {
              const routePath = resolve(__dirname, devServerlessRoutes[url]);
              const module = await import(pathToFileURL(routePath).href);
              const handler = module.default || module;
              await handler(req, res);
            } catch (err) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Dev serverless handler error: ' + err.message }));
            }
          });
          return;
        }

        next();
      });
    }
  };
}

function appVersionManifestPlugin() {
  const buildId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const builtAt = new Date().toISOString();
  return {
    name: 'app-version-manifest',
    config(_cfg, { command }) {
      if (command === 'build') {
        return {
          define: {
            __APP_BUILD_ID__: JSON.stringify(buildId)
          }
        };
      }
      return {};
    },
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ buildId: 'dev', builtAt }));
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildId, builtAt })
      });
    }
  };
}

export default defineConfig({
  server: {
    host: true,
    port: 5173
  },
  plugins: [r2DevMiddlewarePlugin(), appVersionManifestPlugin()],
  envPrefix: ['VITE_'],
  build: {
    target: ['es2019', 'chrome70'],
    cssTarget: 'chrome70',
    sourcemap: false,
    minify: 'oxc',
    rolldownOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        admin: resolve(__dirname, 'admin.html'),
        delivery: resolve(__dirname, 'delivery.html'),
        owner: resolve(__dirname, 'owner.html'),
        corner: resolve(__dirname, 'corner.html'),
        contact: resolve(__dirname, 'contact.html'),
        pricing: resolve(__dirname, 'pricing.html'),
        terms: resolve(__dirname, 'terms.html'),
        privacy: resolve(__dirname, 'privacy.html'),
        refund: resolve(__dirname, 'refund.html'),
        shipping: resolve(__dirname, 'shipping.html'),
        about: resolve(__dirname, 'about.html')
      },
      output: {
        minify: {
          compress: {
            dropDebugger: true,
            treeshake: {
              manualPureFunctions: ['console.log', 'console.debug']
            }
          },
          mangle: true
        },
        comments: false
      }
    }
  }
});
