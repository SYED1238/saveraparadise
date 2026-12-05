/**
 * Shared Resend Transactional Email Engine & Dispatch Ledger (Server-Side Only)
 *
 * Handles:
 * 1. Weekly Login Welcome Email (strict 7-day cooldown per email via public.email_dispatch_log)
 * 2. Order Confirmed Email (COD placement & Online Cashfree payment confirmation)
 * 3. Cashfree Payment Receipt Email (Storefront PG & Doorstep UPI)
 * 4. Delivered + Itemized Payment Invoice Email
 *
 * Strictly zero-dependency Web fetch() implementation compatible with both
 * Cloudflare Workers/Pages Functions (functions/api/*) and Node/Vercel (api/*).
 */

export const WEEKLY_WELCOME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const RESEND_API_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_FROM_EMAIL = 'Savera Paradise <orders@saveraparadise.foodbliz.in>';
const DEFAULT_REPLY_TO = 'abdulpeersab1979@gmail.com';
const DEFAULT_APP_URL = 'https://saveraparadise.foodbliz.in';

const PLACEHOLDER_EMAILS = new Set([
  'customer@saveraparadise.com',
  'foodie.google@gmail.com'
]);

const testEmailOutbox = [];
const testDispatchMap = new Map();
const fallbackDispatchMap = new Map();

export function resetTestEmailState() {
  testEmailOutbox.length = 0;
  testDispatchMap.clear();
  fallbackDispatchMap.clear();
}

export function getTestEmailOutbox() {
  return [...testEmailOutbox];
}

export function isResendTestEnv() {
  return Boolean(
    typeof process !== 'undefined' &&
    process.env &&
    (process.env.NODE_ENV === 'test' ||
      process.env.npm_lifecycle_event === 'test' ||
      (Array.isArray(process.argv) && process.argv.some(a => a.includes('test'))))
  );
}

export function getResendConfig(env = null) {
  const apiKey = String(
    (env && env.RESEND_API_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.RESEND_API_KEY) ||
    ''
  ).trim();
  const fromEmail = String(
    (env && env.RESEND_FROM_EMAIL) ||
    (typeof process !== 'undefined' && process.env && process.env.RESEND_FROM_EMAIL) ||
    DEFAULT_FROM_EMAIL
  ).trim() || DEFAULT_FROM_EMAIL;
  const replyTo = String(
    (env && env.RESEND_REPLY_TO) ||
    (typeof process !== 'undefined' && process.env && process.env.RESEND_REPLY_TO) ||
    DEFAULT_REPLY_TO
  ).trim() || DEFAULT_REPLY_TO;
  const rawAppUrl = String(
    (env && env.PUBLIC_APP_URL) ||
    (typeof process !== 'undefined' && process.env && process.env.PUBLIC_APP_URL) ||
    DEFAULT_APP_URL
  ).trim() || DEFAULT_APP_URL;
  const appUrl = rawAppUrl.replace(/\/+$/, '');

  return {
    apiKey,
    fromEmail,
    replyTo,
    appUrl,
    isConfigured: Boolean(apiKey && !apiKey.startsWith('your_'))
  };
}

export function getEmailSupabaseCreds(env = null) {
  const isTest = isResendTestEnv();
  const supabaseUrl = String(
    (env && (env.VITE_SUPABASE_URL || env.SUPABASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) ||
    ''
  ).trim();
  const serviceKey = String(
    (env && env.SUPABASE_SERVICE_ROLE_KEY) ||
    (typeof process !== 'undefined' && process.env && process.env.SUPABASE_SERVICE_ROLE_KEY) ||
    ''
  ).trim();
  const anonKey = String(
    (env && (env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY)) ||
    ''
  ).trim();

  if (isTest && (!supabaseUrl || !serviceKey)) {
    return { supabaseUrl: '', serviceKey: '', anonKey };
  }
  return { supabaseUrl, serviceKey, anonKey };
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeCustomerEmail(rawEmail) {
  const clean = String(rawEmail || '').trim().toLowerCase();
  if (!clean || clean.length > 254) return '';
  if (PLACEHOLDER_EMAILS.has(clean)) return '';
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(clean)) {
    return '';
  }
  return clean;
}

export function parseCurrencyAmount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (value === null || value === undefined) return 0;
  const cleaned = String(value).replace(/[^0-9.-]/g, '');
  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatInr(amount) {
  const num = Math.round(parseCurrencyAmount(amount));
  try {
    return `\u20B9${num.toLocaleString('en-IN')}`;
  } catch {
    return `\u20B9${num}`;
  }
}

export function formatIstDateTime(tsMs = Date.now()) {
  const ms = Number(tsMs) > 0 ? Number(tsMs) : Date.now();
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(new Date(ms));
    return `${formatted} IST`;
  } catch {
    return new Date(ms).toISOString();
  }
}

function normalizeOrderIdDisplay(orderId) {
  const raw = String(orderId || '').trim();
  if (!raw) return '#QB-ORDER';
  return raw.startsWith('#') ? raw : `#${raw}`;
}

function normalizeOrderIdKey(orderId) {
  return String(orderId || '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function parseAddressDetails(order) {
  const raw = order?.address_details ?? order?.addressDetails;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseOrderItems(order) {
  let raw = order?.items;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(Boolean)
    .map(item => {
      const qty = Math.max(1, Math.round(Number(item.quantity || item.qty || 1)));
      const unitPrice = parseCurrencyAmount(item.price ?? item.unitPrice ?? 0);
      const lineTotal = item.total !== undefined ? parseCurrencyAmount(item.total) : (unitPrice * qty);
      return {
        name: String(item.name || 'Dish').trim().slice(0, 120),
        quantity: qty,
        unitPrice: unitPrice > 0 ? unitPrice : (qty > 0 ? Math.round(lineTotal / qty) : 0),
        lineTotal: Math.max(0, Math.round(lineTotal)),
        spice: String(item.spice || '').trim(),
        sauce: String(item.sauce || '').trim(),
        comboItems: Array.isArray(item.comboItems) ? item.comboItems : []
      };
    });
}

function extractOrderFinancials(order) {
  const addr = parseAddressDetails(order);
  const items = parseOrderItems(order);
  const computedItemsSubtotal = items.reduce((sum, it) => sum + it.lineTotal, 0);
  const subtotal = Math.round(
    parseCurrencyAmount(order?.subtotal ?? addr.subtotal) || computedItemsSubtotal
  );
  const discount = Math.max(0, Math.round(
    parseCurrencyAmount(order?.discount ?? order?.discountAmount ?? addr.discount ?? 0)
  ));
  const deliveryFee = Math.max(0, Math.round(
    parseCurrencyAmount(order?.deliveryFee ?? order?.delivery_fee ?? addr.deliveryFee ?? 0)
  ));
  const platformFee = Math.max(0, Math.round(
    parseCurrencyAmount(order?.platformFee ?? order?.platform_fee ?? addr.platformFee ?? 0)
  ));
  const tipAmount = Math.max(0, Math.round(
    parseCurrencyAmount(order?.tip_amount ?? order?.tipAmount ?? 0)
  ));
  const orderTotal = Math.max(0, Math.round(
    parseCurrencyAmount(order?.numeric_total ?? order?.numericTotal ?? addr.numericTotal ?? order?.total) ||
    Math.max(0, subtotal - discount + deliveryFee + platformFee)
  ));
  const cashCollected = Math.max(0, Math.round(
    parseCurrencyAmount(order?.cash_collected ?? order?.cashCollected ?? 0)
  ));
  const effectiveTip = tipAmount > 0
    ? tipAmount
    : (cashCollected > orderTotal && orderTotal > 0 ? cashCollected - orderTotal : 0);
  const totalPaid = cashCollected > 0
    ? cashCollected
    : (orderTotal + effectiveTip);
  const promoCode = String(order?.appliedPromo ?? order?.promoCode ?? addr.appliedPromo ?? '').trim();

  return {
    addr,
    items,
    subtotal: subtotal > 0 ? subtotal : Math.max(0, orderTotal + discount - deliveryFee - platformFee),
    discount,
    deliveryFee,
    platformFee,
    tipAmount: effectiveTip,
    orderTotal,
    totalPaid,
    promoCode
  };
}

function buildItemsRowsHtml(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return `
      <tr>
        <td colspan="3" style="padding:12px 0;color:#64748b;font-size:14px;border-bottom:1px solid #e2e8f0;">
          Order items recorded with kitchen
        </td>
      </tr>
    `;
  }
  return items.map(item => {
    const metaParts = [];
    if (item.spice && item.spice !== 'Medium') metaParts.push(`Spice: ${item.spice}`);
    if (item.sauce && item.sauce !== 'Mint Chutney') metaParts.push(`Dip: ${item.sauce}`);
    if (Array.isArray(item.comboItems) && item.comboItems.length > 0) {
      metaParts.push(`Includes: ${item.comboItems.slice(0, 5).join(', ')}`);
    }
    const metaHtml = metaParts.length > 0
      ? `<div style="margin-top:3px;font-size:12px;color:#64748b;">${escapeHtml(metaParts.join(' • '))}</div>`
      : '';
    return `
      <tr>
        <td style="padding:10px 8px 10px 0;border-bottom:1px solid #f1f5f9;font-size:14px;color:#0f172a;vertical-align:top;">
          <div style="font-weight:600;">${escapeHtml(item.name)}</div>
          ${metaHtml}
        </td>
        <td style="padding:10px 8px;border-bottom:1px solid #f1f5f9;font-size:14px;color:#475569;text-align:center;vertical-align:top;white-space:nowrap;">
          &times;${item.quantity}
        </td>
        <td style="padding:10px 0 10px 8px;border-bottom:1px solid #f1f5f9;font-size:14px;font-weight:600;color:#0f172a;text-align:right;vertical-align:top;white-space:nowrap;">
          ${escapeHtml(formatInr(item.lineTotal))}
        </td>
      </tr>
    `;
  }).join('');
}

function buildFinancialSummaryHtml(fin, { totalLabel = 'Order Total', totalAmount = fin.orderTotal } = {}) {
  const rows = [];
  rows.push(`
    <tr>
      <td style="padding:5px 0;font-size:13px;color:#475569;">Item Subtotal</td>
      <td style="padding:5px 0;font-size:13px;color:#0f172a;text-align:right;">${escapeHtml(formatInr(fin.subtotal))}</td>
    </tr>
  `);
  if (fin.discount > 0) {
    const promoTag = fin.promoCode ? ` (${escapeHtml(fin.promoCode)})` : '';
    rows.push(`
      <tr>
        <td style="padding:5px 0;font-size:13px;color:#16a34a;">Discount${promoTag}</td>
        <td style="padding:5px 0;font-size:13px;color:#16a34a;font-weight:600;text-align:right;">-${escapeHtml(formatInr(fin.discount))}</td>
      </tr>
    `);
  }
  rows.push(`
    <tr>
      <td style="padding:5px 0;font-size:13px;color:#475569;">Delivery Fee</td>
      <td style="padding:5px 0;font-size:13px;color:${fin.deliveryFee === 0 ? '#16a34a' : '#0f172a'};font-weight:${fin.deliveryFee === 0 ? '600' : '400'};text-align:right;">
        ${fin.deliveryFee === 0 ? 'FREE' : escapeHtml(formatInr(fin.deliveryFee))}
      </td>
    </tr>
  `);
  if (fin.platformFee > 0) {
    rows.push(`
      <tr>
        <td style="padding:5px 0;font-size:13px;color:#475569;">Packaging &amp; Platform Fee</td>
        <td style="padding:5px 0;font-size:13px;color:#0f172a;text-align:right;">${escapeHtml(formatInr(fin.platformFee))}</td>
      </tr>
    `);
  }
  if (fin.tipAmount > 0) {
    rows.push(`
      <tr>
        <td style="padding:5px 0;font-size:13px;color:#475569;">Rider Tip / Extra</td>
        <td style="padding:5px 0;font-size:13px;color:#0f172a;text-align:right;">${escapeHtml(formatInr(fin.tipAmount))}</td>
      </tr>
    `);
  }
  rows.push(`
    <tr>
      <td style="padding:12px 0 4px;border-top:2px solid #e2e8f0;font-size:16px;font-weight:800;color:#0f172a;">${escapeHtml(totalLabel)}</td>
      <td style="padding:12px 0 4px;border-top:2px solid #e2e8f0;font-size:16px;font-weight:800;color:#ea580c;text-align:right;">${escapeHtml(formatInr(totalAmount))}</td>
    </tr>
  `);
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:8px;">${rows.join('')}</table>`;
}

function wrapBrandLayout({ title, preheader, badgeText, badgeBg = '#fff7ed', badgeColor = '#c2410c', bodyHtml, appUrl = DEFAULT_APP_URL }) {
  const safeUrl = escapeHtml(appUrl || DEFAULT_APP_URL);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader || title)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 4px 18px rgba(15,23,42,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);padding:24px 28px;text-align:left;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="font-size:21px;font-weight:800;color:#ffffff;letter-spacing:-0.3px;">&#127831; Savera Paradise</div>
                    <div style="font-size:12px;color:#cbd5e1;margin-top:3px;">Fresh Kitchen &bull; Fast Delivery &bull; Ramanagara</div>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:6px 12px;border-radius:999px;background-color:${escapeHtml(badgeBg)};color:${escapeHtml(badgeColor)};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;">
                      ${escapeHtml(badgeText)}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background-color:#f8fafc;padding:20px 28px;border-top:1px solid #e2e8f0;">
              <div style="font-size:12px;font-weight:700;color:#334155;">Savera Paradise (Proprietor: ABDUL PEER SAB)</div>
              <div style="font-size:11px;color:#64748b;margin-top:4px;line-height:1.5;">
                AGA Building, Railway Station Main Road, Ramanagara, Karnataka 562159, India<br />
                Helpline: <a href="tel:+919742924237" style="color:#ea580c;text-decoration:none;font-weight:600;">+91 9742924237</a> &bull;
                Support: <a href="mailto:abdulpeersab1979@gmail.com" style="color:#ea580c;text-decoration:none;font-weight:600;">abdulpeersab1979@gmail.com</a>
              </div>
              <div style="font-size:11px;color:#94a3b8;margin-top:8px;">
                <a href="${safeUrl}" style="color:#64748b;text-decoration:underline;">Visit Savera Paradise</a> &bull;
                <a href="${safeUrl}/contact.html" style="color:#64748b;text-decoration:underline;">Contact &amp; Support</a> &bull;
                <a href="${safeUrl}/refund.html" style="color:#64748b;text-decoration:underline;">Refund Policy</a>
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function buildWelcomeEmail({ customerName = 'Foodie', recipientEmail = '', appUrl = DEFAULT_APP_URL } = {}) {
  const cleanName = String(customerName || '').trim() || 'Foodie';
  const firstName = cleanName.split(/\s+/)[0] || 'Foodie';
  const safeAppUrl = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '');
  const subject = `Welcome to Savera Paradise, ${firstName}!`;

  const bodyHtml = `
    <h1 style="margin:0 0 10px;font-size:22px;font-weight:800;color:#0f172a;">Welcome back, ${escapeHtml(firstName)}! &#128075;</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155;">
      You&rsquo;re signed in to <strong>Savera Paradise</strong> with <strong>${escapeHtml(recipientEmail || 'your account')}</strong>.
      Our kitchen is ready with fresh biryani, tandoor specials, and fast local delivery straight to your door.
    </p>
    <div style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:16px 18px;margin:18px 0;">
      <div style="font-size:13px;font-weight:700;color:#9a3412;margin-bottom:8px;">What you get with your account:</div>
      <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.7;color:#7c2d12;">
        <li>Live real-time order tracking from kitchen to doorstep</li>
        <li>Instant Cashfree UPI / Card receipts &amp; official delivery invoices</li>
        <li>Saved delivery addresses &amp; faster 1-tap checkout</li>
      </ul>
    </div>
    <div style="margin:24px 0 8px;text-align:center;">
      <a href="${escapeHtml(safeAppUrl)}" style="display:inline-block;background-color:#ea580c;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;padding:13px 28px;border-radius:10px;">
        Explore Menu &amp; Order Now
      </a>
    </div>
  `;

  const html = wrapBrandLayout({
    title: subject,
    preheader: `Good food, good mood — order fresh dishes from Savera Paradise.`,
    badgeText: 'Welcome',
    badgeBg: '#fff7ed',
    badgeColor: '#c2410c',
    bodyHtml,
    appUrl: safeAppUrl
  });

  const text = `Welcome to Savera Paradise, ${firstName}!\n\nYou are signed in (${recipientEmail}). Order fresh food with live delivery tracking and instant receipts at ${safeAppUrl}.\n\nNeed help? Call +91 9742924237 or email abdulpeersab1979@gmail.com.`;
  return { subject, html, text };
}

export function buildOrderConfirmedEmail({ order = {}, appUrl = DEFAULT_APP_URL, isCashfreePaidReceipt = false } = {}) {
  const safeAppUrl = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '');
  const orderId = normalizeOrderIdDisplay(order.id);
  const customerName = String(order.customer_name || order.customerName || 'Valued Customer').trim();
  const eta = String(order.eta || '25 - 35 Minutes').trim();
  const address = String(order.delivery_address || order.deliveryAddress || 'Express Delivery').trim();
  const pickupCode = String(order.pickup_code || order.pickupCode || '').trim();
  const createdAtStr = formatIstDateTime(order.created_at || order.createdAt || Date.now());
  const fin = extractOrderFinancials(order);
  const isCornerPending = String(order.status || '') === 'pending';
  const cfPaymentId = String(order.cf_payment_id || order.cfPaymentId || '').trim();
  const cfOrderId = String(order.cf_order_id || order.cfOrderId || '').trim();

  const subject = isCashfreePaidReceipt
    ? `Order Confirmed & Cashfree Receipt ${orderId} — Savera Paradise`
    : `Order Confirmed ${orderId} — Savera Paradise`;

  const paymentBoxHtml = isCashfreePaidReceipt
    ? `
      <div style="background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:16px;margin:18px 0;">
        <div style="font-size:13px;font-weight:800;color:#166534;margin-bottom:8px;">&#9989; Cashfree Online Payment Receipt</div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;color:#14532d;">
          <tr>
            <td style="padding:3px 0;">Payment Status:</td>
            <td style="padding:3px 0;text-align:right;font-weight:700;">PAID</td>
          </tr>
          <tr>
            <td style="padding:3px 0;">Amount Paid:</td>
            <td style="padding:3px 0;text-align:right;font-weight:700;">${escapeHtml(formatInr(fin.orderTotal))}</td>
          </tr>
          <tr>
            <td style="padding:3px 0;">Payment Gateway:</td>
            <td style="padding:3px 0;text-align:right;">Cashfree Payments</td>
          </tr>
          ${cfPaymentId ? `<tr><td style="padding:3px 0;">Cashfree Payment ID:</td><td style="padding:3px 0;text-align:right;font-family:monospace;">${escapeHtml(cfPaymentId)}</td></tr>` : ''}
          ${cfOrderId ? `<tr><td style="padding:3px 0;">Gateway Order Ref:</td><td style="padding:3px 0;text-align:right;font-family:monospace;">${escapeHtml(cfOrderId)}</td></tr>` : ''}
        </table>
      </div>
    `
    : `
      <div style="background-color:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:14px 16px;margin:18px 0;">
        <div style="font-size:13px;font-weight:700;color:#92400e;">&#128181; Payment Method: ${escapeHtml(order.payment_method || order.paymentMethod || 'Cash on Delivery (COD)')}</div>
        <div style="font-size:13px;color:#78350f;margin-top:4px;">Pay <strong>${escapeHtml(formatInr(fin.orderTotal))}</strong> via Cash or Doorstep UPI QR when your order arrives.</div>
      </div>
    `;

  const bodyHtml = `
    <h1 style="margin:0 0 8px;font-size:21px;font-weight:800;color:#0f172a;">
      ${isCashfreePaidReceipt ? 'Payment Received &amp; Order Confirmed!' : 'Your Order is Confirmed!'} &#127881;
    </h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569;">
      Hi <strong>${escapeHtml(customerName)}</strong>, ${isCornerPending ? 'we have received your order and sent it to the partner corner for acceptance.' : 'our kitchen has received your order and is preparing your food fresh!'}
    </p>

    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:18px;font-size:13px;">
      <tr>
        <td style="padding:4px 0;color:#64748b;">Order ID</td>
        <td style="padding:4px 0;text-align:right;font-weight:800;color:#0f172a;">${escapeHtml(orderId)}</td>
      </tr>
      <tr>
        <td style="padding:4px 0;color:#64748b;">Order Time</td>
        <td style="padding:4px 0;text-align:right;color:#0f172a;">${escapeHtml(createdAtStr)}</td>
      </tr>
      <tr>
        <td style="padding:4px 0;color:#64748b;">Estimated Delivery</td>
        <td style="padding:4px 0;text-align:right;font-weight:700;color:#ea580c;">${escapeHtml(eta)}</td>
      </tr>
      ${pickupCode ? `<tr><td style="padding:4px 0;color:#64748b;">Order Code</td><td style="padding:4px 0;text-align:right;font-weight:700;color:#0f172a;">#${escapeHtml(pickupCode)}</td></tr>` : ''}
      <tr>
        <td style="padding:6px 0 2px;color:#64748b;vertical-align:top;">Deliver To</td>
        <td style="padding:6px 0 2px;text-align:right;color:#0f172a;max-width:340px;">${escapeHtml(address)}</td>
      </tr>
    </table>

    ${paymentBoxHtml}

    <div style="font-size:14px;font-weight:800;color:#0f172a;margin:18px 0 6px;">Order Summary</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      ${buildItemsRowsHtml(fin.items)}
    </table>

    ${buildFinancialSummaryHtml(fin, {
      totalLabel: isCashfreePaidReceipt ? 'Total Paid' : 'Payable Total',
      totalAmount: fin.orderTotal
    })}

    <div style="margin:24px 0 6px;text-align:center;">
      <a href="${escapeHtml(safeAppUrl)}" style="display:inline-block;background-color:#0f172a;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:10px;">
        Track Live Order
      </a>
    </div>
  `;

  const html = wrapBrandLayout({
    title: subject,
    preheader: `Order ${orderId} confirmed (${formatInr(fin.orderTotal)}) — ETA ${eta}.`,
    badgeText: isCashfreePaidReceipt ? 'Paid & Confirmed' : 'Confirmed',
    badgeBg: isCashfreePaidReceipt ? '#dcfce7' : '#fff7ed',
    badgeColor: isCashfreePaidReceipt ? '#166534' : '#c2410c',
    bodyHtml,
    appUrl: safeAppUrl
  });

  const itemText = fin.items.map(i => `${i.quantity}x ${i.name} (${formatInr(i.lineTotal)})`).join(', ');
  const text = `${isCashfreePaidReceipt ? 'Payment Received & Order Confirmed' : 'Order Confirmed'}: ${orderId}\nAmount: ${formatInr(fin.orderTotal)}${cfPaymentId ? `\nCashfree Payment ID: ${cfPaymentId}` : ''}\nETA: ${eta}\nItems: ${itemText}\nDeliver To: ${address}\n\nTrack your order at ${safeAppUrl}`;
  return { subject, html, text };
}

export function buildPaymentReceiptEmail({ order = {}, appUrl = DEFAULT_APP_URL } = {}) {
  const safeAppUrl = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '');
  const orderId = normalizeOrderIdDisplay(order.id);
  const customerName = String(order.customer_name || order.customerName || 'Valued Customer').trim();
  const fin = extractOrderFinancials(order);
  const cfPaymentId = String(order.cf_payment_id || order.cfPaymentId || '').trim();
  const cfOrderId = String(order.cf_order_id || order.cfOrderId || '').trim();
  const isDoorstep = Boolean(order.doorstep_upi || order.doorstepUpi || String(order.payment_method || '').toLowerCase() === 'doorstep_upi');
  const paidAtStr = formatIstDateTime(Date.now());
  const subject = `Cashfree Payment Receipt ${orderId} — Savera Paradise`;

  const bodyHtml = `
    <h1 style="margin:0 0 8px;font-size:21px;font-weight:800;color:#0f172a;">Payment Receipt Confirmed &#9989;</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569;">
      Hi <strong>${escapeHtml(customerName)}</strong>, we received your ${isDoorstep ? 'Doorstep UPI' : 'Online'} payment for order <strong>${escapeHtml(orderId)}</strong>.
    </p>
    <div style="background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:16px;margin:16px 0;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;color:#14532d;">
        <tr>
          <td style="padding:4px 0;">Order ID</td>
          <td style="padding:4px 0;text-align:right;font-weight:700;">${escapeHtml(orderId)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;">Payment Status</td>
          <td style="padding:4px 0;text-align:right;font-weight:800;color:#15803d;">PAID</td>
        </tr>
        <tr>
          <td style="padding:4px 0;">Payment Mode</td>
          <td style="padding:4px 0;text-align:right;">${isDoorstep ? 'Doorstep UPI (Cashfree)' : 'Online (Cashfree PG)'}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;">Amount Paid</td>
          <td style="padding:4px 0;text-align:right;font-weight:800;">${escapeHtml(formatInr(fin.orderTotal))}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;">Payment Time</td>
          <td style="padding:4px 0;text-align:right;">${escapeHtml(paidAtStr)}</td>
        </tr>
        ${cfPaymentId ? `<tr><td style="padding:4px 0;">Cashfree Payment ID</td><td style="padding:4px 0;text-align:right;font-family:monospace;">${escapeHtml(cfPaymentId)}</td></tr>` : ''}
        ${cfOrderId ? `<tr><td style="padding:4px 0;">Cashfree Order Ref</td><td style="padding:4px 0;text-align:right;font-family:monospace;">${escapeHtml(cfOrderId)}</td></tr>` : ''}
      </table>
    </div>
  `;

  const html = wrapBrandLayout({
    title: subject,
    preheader: `Cashfree payment of ${formatInr(fin.orderTotal)} received for ${orderId}.`,
    badgeText: 'Paid Receipt',
    badgeBg: '#dcfce7',
    badgeColor: '#166534',
    bodyHtml,
    appUrl: safeAppUrl
  });

  const text = `Cashfree Payment Receipt for ${orderId}\nStatus: PAID\nAmount: ${formatInr(fin.orderTotal)}${cfPaymentId ? `\nCashfree Payment ID: ${cfPaymentId}` : ''}\nPaid at: ${paidAtStr}`;
  return { subject, html, text };
}

export function buildDeliveredInvoiceEmail({ order = {}, appUrl = DEFAULT_APP_URL } = {}) {
  const safeAppUrl = String(appUrl || DEFAULT_APP_URL).replace(/\/+$/, '');
  const orderId = normalizeOrderIdDisplay(order.id);
  const cleanKey = normalizeOrderIdKey(order.id) || 'ORDER';
  const invoiceNo = `INV-${cleanKey}`;
  const customerName = String(order.customer_name || order.customerName || 'Valued Customer').trim();
  const customerPhone = String(order.customer_phone || order.customerPhone || '').trim();
  const address = String(order.delivery_address || order.deliveryAddress || 'Express Delivery').trim();
  const deliveredAtStr = formatIstDateTime(order.delivered_at || order.deliveredAt || Date.now());
  const fin = extractOrderFinancials(order);

  const isDoorstepUpi = Boolean(order.doorstep_upi || order.doorstepUpi || String(order.payment_method || '').toLowerCase() === 'doorstep_upi');
  const isOnlinePaid = Boolean(order.is_paid_online || order.isPaidOnline) && !isDoorstepUpi;
  const paymentModeLabel = isDoorstepUpi
    ? 'Doorstep UPI (Cashfree QR)'
    : (isOnlinePaid ? 'Online (Cashfree Payment Gateway)' : 'Cash on Delivery (COD)');
  const cfPaymentId = String(order.cf_payment_id || order.cfPaymentId || '').trim();
  const cfOrderId = String(order.cf_order_id || order.cfOrderId || '').trim();

  const subject = `Order Delivered & Payment Invoice ${orderId} — Savera Paradise`;

  const bodyHtml = `
    <h1 style="margin:0 0 8px;font-size:21px;font-weight:800;color:#0f172a;">Order Delivered! Enjoy Your Meal &#127869;&#65039;</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569;">
      Hi <strong>${escapeHtml(customerName)}</strong>, your order <strong>${escapeHtml(orderId)}</strong> has been delivered. Below is your official payment invoice for your records.
    </p>

    <div style="border:1px solid #cbd5e1;border-radius:12px;overflow:hidden;margin-bottom:20px;">
      <div style="background-color:#0f172a;color:#ffffff;padding:12px 16px;font-size:13px;font-weight:700;">
        OFFICIAL PAYMENT INVOICE &bull; ${escapeHtml(invoiceNo)}
      </div>
      <div style="padding:16px;background-color:#ffffff;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;margin-bottom:14px;">
          <tr>
            <td style="padding:3px 0;color:#64748b;">Invoice Number</td>
            <td style="padding:3px 0;text-align:right;font-weight:700;color:#0f172a;">${escapeHtml(invoiceNo)}</td>
          </tr>
          <tr>
            <td style="padding:3px 0;color:#64748b;">Order ID</td>
            <td style="padding:3px 0;text-align:right;font-weight:700;color:#0f172a;">${escapeHtml(orderId)}</td>
          </tr>
          <tr>
            <td style="padding:3px 0;color:#64748b;">Delivered On</td>
            <td style="padding:3px 0;text-align:right;color:#0f172a;">${escapeHtml(deliveredAtStr)}</td>
          </tr>
          <tr>
            <td style="padding:3px 0;color:#64748b;">Billed To</td>
            <td style="padding:3px 0;text-align:right;color:#0f172a;">${escapeHtml(customerName)}${customerPhone ? ` (${escapeHtml(customerPhone)})` : ''}</td>
          </tr>
          <tr>
            <td style="padding:3px 0;color:#64748b;vertical-align:top;">Delivery Address</td>
            <td style="padding:3px 0;text-align:right;color:#0f172a;max-width:340px;">${escapeHtml(address)}</td>
          </tr>
        </table>

        <div style="border-top:1px solid #e2e8f0;padding-top:10px;font-size:13px;font-weight:800;color:#0f172a;">Itemized Bill</div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
          ${buildItemsRowsHtml(fin.items)}
        </table>

        ${buildFinancialSummaryHtml(fin, {
          totalLabel: 'Total Paid',
          totalAmount: fin.totalPaid
        })}

        <div style="margin-top:14px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 14px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:12px;color:#14532d;">
            <tr>
              <td style="padding:2px 0;font-weight:700;">Payment Status</td>
              <td style="padding:2px 0;text-align:right;font-weight:800;color:#15803d;">PAID</td>
            </tr>
            <tr>
              <td style="padding:2px 0;">Payment Method</td>
              <td style="padding:2px 0;text-align:right;font-weight:600;">${escapeHtml(paymentModeLabel)}</td>
            </tr>
            ${cfPaymentId ? `<tr><td style="padding:2px 0;">Cashfree Payment ID</td><td style="padding:2px 0;text-align:right;font-family:monospace;">${escapeHtml(cfPaymentId)}</td></tr>` : ''}
            ${cfOrderId ? `<tr><td style="padding:2px 0;">Gateway Order Ref</td><td style="padding:2px 0;text-align:right;font-family:monospace;">${escapeHtml(cfOrderId)}</td></tr>` : ''}
          </table>
        </div>
      </div>
    </div>

    <div style="text-align:center;">
      <a href="${escapeHtml(safeAppUrl)}" style="display:inline-block;background-color:#ea580c;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:10px;">
        Order Again from Savera Paradise
      </a>
    </div>
  `;

  const html = wrapBrandLayout({
    title: subject,
    preheader: `Invoice ${invoiceNo} — ${formatInr(fin.totalPaid)} paid (${paymentModeLabel}).`,
    badgeText: 'Delivered & Paid',
    badgeBg: '#dcfce7',
    badgeColor: '#166534',
    bodyHtml,
    appUrl: safeAppUrl
  });

  const itemText = fin.items.map(i => `${i.quantity}x ${i.name} = ${formatInr(i.lineTotal)}`).join('\n');
  const text = `Savera Paradise — Delivered & Payment Invoice (${invoiceNo})\nOrder ID: ${orderId}\nDelivered: ${deliveredAtStr}\nCustomer: ${customerName}\n\nItems:\n${itemText}\n\nSubtotal: ${formatInr(fin.subtotal)}\nDiscount: -${formatInr(fin.discount)}\nDelivery Fee: ${fin.deliveryFee === 0 ? 'FREE' : formatInr(fin.deliveryFee)}\nTotal Paid: ${formatInr(fin.totalPaid)} (${paymentModeLabel})${cfPaymentId ? `\nCashfree Payment ID: ${cfPaymentId}` : ''}`;
  return { subject, html, text };
}

function isMissingEmailLogTableError(err) {
  if (!err) return false;
  const code = String(err.code || '').trim();
  const msg = String(err.message || err.details || err.hint || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('email_dispatch_log') && (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

async function resolveSupabaseClient(env = null, providedSb = null) {
  if (providedSb) return providedSb;
  const { supabaseUrl, serviceKey } = getEmailSupabaseCreds(env);
  if (!supabaseUrl || !serviceKey) return null;
  const { createClient } = await import('@supabase/supabase-js');
  return createClient(supabaseUrl, serviceKey);
}

async function acquireDispatchSlot(sb, {
  dispatchKey,
  emailType,
  recipientEmail,
  userId = null,
  orderId = null,
  cooldownMs = 0,
  nowMs = Date.now(),
  isTest = isResendTestEnv()
}) {
  const now = Number(nowMs) || Date.now();

  const tryMemorySlot = (store) => {
    const existing = store.get(dispatchKey);
    if (existing) {
      if (cooldownMs <= 0) {
        return { acquired: false, reason: 'already_sent', nextEligibleAt: null };
      }
      const elapsed = now - Number(existing.last_sent_at || 0);
      if (elapsed < cooldownMs) {
        return { acquired: false, reason: 'weekly_cooldown', nextEligibleAt: Number(existing.last_sent_at) + cooldownMs };
      }
      const nextRow = {
        ...existing,
        last_sent_at: now,
        send_count: (Number(existing.send_count) || 1) + 1
      };
      store.set(dispatchKey, nextRow);
      return { acquired: true, mode: 'memory', previousRow: existing, now, store };
    }
    store.set(dispatchKey, {
      dispatch_key: dispatchKey,
      email_type: emailType,
      recipient_email: recipientEmail,
      user_id: userId,
      order_id: orderId,
      last_sent_at: now,
      send_count: 1
    });
    return { acquired: true, mode: 'memory_insert', previousRow: null, now, store };
  };

  if (!sb) {
    const store = isTest ? testDispatchMap : fallbackDispatchMap;
    return tryMemorySlot(store);
  }

  try {
    const { data: existing, error: fetchErr } = await sb
      .from('email_dispatch_log')
      .select('dispatch_key, last_sent_at, send_count, user_id')
      .eq('dispatch_key', dispatchKey)
      .maybeSingle();

    if (fetchErr) {
      if (isMissingEmailLogTableError(fetchErr)) {
        return tryMemorySlot(isTest ? testDispatchMap : fallbackDispatchMap);
      }
      throw fetchErr;
    }

    if (!existing) {
      const { error: insertErr } = await sb
        .from('email_dispatch_log')
        .insert([{
          dispatch_key: dispatchKey,
          email_type: emailType,
          recipient_email: recipientEmail,
          user_id: userId || null,
          order_id: orderId || null,
          send_count: 1,
          last_sent_at: now,
          updated_at: new Date(now).toISOString()
        }]);

      if (insertErr) {
        if (insertErr.code === '23505' || String(insertErr.message || '').includes('duplicate key')) {
          return { acquired: false, reason: cooldownMs > 0 ? 'weekly_cooldown' : 'already_sent' };
        }
        if (isMissingEmailLogTableError(insertErr)) {
          return tryMemorySlot(isTest ? testDispatchMap : fallbackDispatchMap);
        }
        throw insertErr;
      }
      return { acquired: true, mode: 'inserted', previousRow: null, now };
    }

    if (cooldownMs <= 0) {
      return { acquired: false, reason: 'already_sent' };
    }

    const lastSent = Number(existing.last_sent_at || 0);
    if ((now - lastSent) < cooldownMs) {
      return {
        acquired: false,
        reason: 'weekly_cooldown',
        nextEligibleAt: lastSent + cooldownMs
      };
    }

    const nextCount = (Number(existing.send_count) || 1) + 1;
    const { data: updatedRows, error: updErr } = await sb
      .from('email_dispatch_log')
      .update({
        last_sent_at: now,
        send_count: nextCount,
        user_id: userId || existing.user_id || null,
        updated_at: new Date(now).toISOString()
      })
      .eq('dispatch_key', dispatchKey)
      .eq('last_sent_at', existing.last_sent_at)
      .select('dispatch_key');

    if (updErr) {
      if (isMissingEmailLogTableError(updErr)) {
        return tryMemorySlot(isTest ? testDispatchMap : fallbackDispatchMap);
      }
      throw updErr;
    }

    if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      return { acquired: false, reason: 'weekly_cooldown' };
    }

    return { acquired: true, mode: 'updated', previousRow: existing, now };
  } catch (err) {
    console.warn('[Resend] Dispatch slot check fallback:', err?.message || err);
    return tryMemorySlot(isTest ? testDispatchMap : fallbackDispatchMap);
  }
}

async function finalizeDispatchSlot(sb, slot, { dispatchKey, resendEmailId = null, metadata = {} }) {
  if (!slot || !slot.acquired) return;
  if (slot.store) {
    const cur = slot.store.get(dispatchKey);
    if (cur) {
      slot.store.set(dispatchKey, { ...cur, resend_email_id: resendEmailId, metadata });
    }
    return;
  }
  if (!sb) return;
  try {
    await sb
      .from('email_dispatch_log')
      .update({
        resend_email_id: resendEmailId,
        metadata: metadata || {},
        updated_at: new Date().toISOString()
      })
      .eq('dispatch_key', dispatchKey);
  } catch {}
}

async function releaseDispatchSlot(sb, slot, { dispatchKey }) {
  if (!slot || !slot.acquired) return;
  if (slot.store) {
    if (slot.mode === 'memory_insert') {
      slot.store.delete(dispatchKey);
    } else if (slot.previousRow) {
      slot.store.set(dispatchKey, slot.previousRow);
    }
    return;
  }
  if (!sb) return;
  try {
    if (slot.mode === 'inserted') {
      await sb
        .from('email_dispatch_log')
        .delete()
        .eq('dispatch_key', dispatchKey)
        .eq('last_sent_at', slot.now);
    } else if (slot.mode === 'updated' && slot.previousRow) {
      await sb
        .from('email_dispatch_log')
        .update({
          last_sent_at: slot.previousRow.last_sent_at,
          send_count: slot.previousRow.send_count
        })
        .eq('dispatch_key', dispatchKey)
        .eq('last_sent_at', slot.now);
    }
  } catch {}
}

export async function sendViaResend({
  to,
  subject,
  html,
  text = '',
  idempotencyKey = '',
  tags = [],
  env = null,
  fetchFn = null,
  allowTestSend = false
} = {}) {
  const cleanTo = normalizeCustomerEmail(to);
  if (!cleanTo) {
    return { success: false, skipped: true, reason: 'invalid_or_placeholder_email' };
  }

  const cfg = getResendConfig(env);
  const isTest = isResendTestEnv();

  if (isTest && typeof fetchFn !== 'function' && !allowTestSend) {
    const mockId = `mock_resend_${Date.now()}_${testEmailOutbox.length + 1}`;
    testEmailOutbox.push({
      id: mockId,
      from: cfg.fromEmail,
      to: cleanTo,
      subject,
      html,
      text,
      idempotencyKey,
      tags,
      createdAt: Date.now()
    });
    return { success: true, id: mockId, mock: true };
  }

  if (!cfg.isConfigured) {
    return { success: false, skipped: true, reason: 'resend_not_configured' };
  }

  const sender = typeof fetchFn === 'function' ? fetchFn : fetch;
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json'
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 256);
  }

  const payload = {
    from: cfg.fromEmail,
    to: [cleanTo],
    subject: String(subject || '').slice(0, 200),
    html: String(html || ''),
    ...(text ? { text: String(text) } : {}),
    ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
    ...(Array.isArray(tags) && tags.length > 0 ? { tags } : {})
  };

  try {
    const resp = await sender(RESEND_API_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(6000) : undefined
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const errMsg = data?.message || data?.error || `Resend HTTP ${resp.status}`;
      console.warn('[Resend] Email send rejected:', resp.status, errMsg);
      return { success: false, status: resp.status, error: errMsg };
    }

    return { success: true, id: data?.id || null };
  } catch (err) {
    console.warn('[Resend] Network error sending email:', err?.message || err);
    return { success: false, error: err?.message || 'Network error calling Resend API' };
  }
}

async function sendDeduplicatedEmail({
  dispatchKey,
  emailType,
  recipientEmail,
  userId = null,
  orderId = null,
  cooldownMs = 0,
  buildPayload,
  metadata = {},
  env = null,
  sb = null,
  fetchFn = null,
  nowMs = Date.now(),
  allowTestSend = false
}) {
  const cleanEmail = normalizeCustomerEmail(recipientEmail);
  if (!cleanEmail) {
    return { success: true, sent: false, skipped: true, reason: 'no_valid_email' };
  }

  const cfg = getResendConfig(env);
  const isTest = isResendTestEnv();
  if (!cfg.isConfigured && !(isTest && (typeof fetchFn === 'function' || allowTestSend)) && !isTest) {
    return { success: true, sent: false, skipped: true, reason: 'resend_not_configured' };
  }

  const client = await resolveSupabaseClient(env, sb);
  const slot = await acquireDispatchSlot(client, {
    dispatchKey,
    emailType,
    recipientEmail: cleanEmail,
    userId,
    orderId,
    cooldownMs,
    nowMs,
    isTest
  });

  if (!slot.acquired) {
    return {
      success: true,
      sent: false,
      throttled: slot.reason === 'weekly_cooldown',
      idempotent: slot.reason === 'already_sent',
      reason: slot.reason,
      ...(slot.nextEligibleAt ? { nextEligibleAt: slot.nextEligibleAt } : {})
    };
  }

  const emailContent = buildPayload({ cfg, cleanEmail });
  const sendRes = await sendViaResend({
    to: cleanEmail,
    subject: emailContent.subject,
    html: emailContent.html,
    text: emailContent.text,
    idempotencyKey: `${dispatchKey}:${slot.now}`,
    tags: [
      { name: 'type', value: emailType },
      ...(orderId ? [{ name: 'order_id', value: normalizeOrderIdKey(orderId) || 'order' }] : [])
    ],
    env,
    fetchFn,
    allowTestSend
  });

  if (!sendRes.success) {
    await releaseDispatchSlot(client, slot, { dispatchKey });
    return {
      success: false,
      sent: false,
      skipped: Boolean(sendRes.skipped),
      reason: sendRes.reason || sendRes.error || 'send_failed',
      error: sendRes.error
    };
  }

  await finalizeDispatchSlot(client, slot, {
    dispatchKey,
    resendEmailId: sendRes.id || null,
    metadata
  });

  return {
    success: true,
    sent: true,
    id: sendRes.id || null,
    mock: Boolean(sendRes.mock),
    recipientEmail: cleanEmail
  };
}

export async function sendWelcomeEmailIfEligible({
  email,
  userId = null,
  customerName = 'Foodie',
  env = null,
  sb = null,
  fetchFn = null,
  nowMs = Date.now(),
  allowTestSend = false
} = {}) {
  const cleanEmail = normalizeCustomerEmail(email);
  if (!cleanEmail) {
    return { success: true, sent: false, skipped: true, reason: 'no_valid_email' };
  }
  const dispatchKey = `welcome:${cleanEmail}`;
  return sendDeduplicatedEmail({
    dispatchKey,
    emailType: 'welcome',
    recipientEmail: cleanEmail,
    userId,
    cooldownMs: WEEKLY_WELCOME_COOLDOWN_MS,
    buildPayload: ({ cfg }) => buildWelcomeEmail({
      customerName,
      recipientEmail: cleanEmail,
      appUrl: cfg.appUrl
    }),
    metadata: { customerName },
    env,
    sb,
    fetchFn,
    nowMs,
    allowTestSend
  });
}

export async function sendOrderConfirmedEmail({
  order = {},
  isCashfreePaidReceipt = false,
  env = null,
  sb = null,
  fetchFn = null,
  nowMs = Date.now(),
  allowTestSend = false
} = {}) {
  const cleanEmail = normalizeCustomerEmail(order?.customer_email || order?.customerEmail);
  const cleanOrderKey = normalizeOrderIdKey(order?.id);
  if (!cleanEmail || !cleanOrderKey) {
    return { success: true, sent: false, skipped: true, reason: !cleanEmail ? 'no_valid_email' : 'missing_order_id' };
  }
  const dispatchKey = `order_confirmed:${cleanOrderKey}`;
  return sendDeduplicatedEmail({
    dispatchKey,
    emailType: 'order_confirmed',
    recipientEmail: cleanEmail,
    userId: order?.user_id || order?.userId || null,
    orderId: normalizeOrderIdDisplay(order.id),
    cooldownMs: 0,
    buildPayload: ({ cfg }) => buildOrderConfirmedEmail({
      order,
      appUrl: cfg.appUrl,
      isCashfreePaidReceipt
    }),
    metadata: {
      isCashfreePaidReceipt: Boolean(isCashfreePaidReceipt),
      total: order?.total || null
    },
    env,
    sb,
    fetchFn,
    nowMs,
    allowTestSend
  });
}

export async function sendCashfreeReceiptEmail({
  order = {},
  env = null,
  sb = null,
  fetchFn = null,
  nowMs = Date.now(),
  allowTestSend = false
} = {}) {
  const cleanEmail = normalizeCustomerEmail(order?.customer_email || order?.customerEmail);
  const cleanOrderKey = normalizeOrderIdKey(order?.id);
  if (!cleanEmail || !cleanOrderKey) {
    return { success: true, sent: false, skipped: true, reason: !cleanEmail ? 'no_valid_email' : 'missing_order_id' };
  }
  const dispatchKey = `payment_receipt:${cleanOrderKey}`;
  return sendDeduplicatedEmail({
    dispatchKey,
    emailType: 'payment_receipt',
    recipientEmail: cleanEmail,
    userId: order?.user_id || order?.userId || null,
    orderId: normalizeOrderIdDisplay(order.id),
    cooldownMs: 0,
    buildPayload: ({ cfg }) => buildPaymentReceiptEmail({
      order,
      appUrl: cfg.appUrl
    }),
    metadata: {
      cfPaymentId: order?.cf_payment_id || order?.cfPaymentId || null,
      total: order?.total || null
    },
    env,
    sb,
    fetchFn,
    nowMs,
    allowTestSend
  });
}

export async function sendOrderDeliveredInvoiceEmail({
  order = {},
  env = null,
  sb = null,
  fetchFn = null,
  nowMs = Date.now(),
  allowTestSend = false
} = {}) {
  const cleanEmail = normalizeCustomerEmail(order?.customer_email || order?.customerEmail);
  const cleanOrderKey = normalizeOrderIdKey(order?.id);
  if (!cleanEmail || !cleanOrderKey) {
    return { success: true, sent: false, skipped: true, reason: !cleanEmail ? 'no_valid_email' : 'missing_order_id' };
  }
  const dispatchKey = `order_delivered_invoice:${cleanOrderKey}`;
  return sendDeduplicatedEmail({
    dispatchKey,
    emailType: 'order_delivered_invoice',
    recipientEmail: cleanEmail,
    userId: order?.user_id || order?.userId || null,
    orderId: normalizeOrderIdDisplay(order.id),
    cooldownMs: 0,
    buildPayload: ({ cfg }) => buildDeliveredInvoiceEmail({
      order,
      appUrl: cfg.appUrl
    }),
    metadata: {
      total: order?.total || null,
      cashCollected: order?.cash_collected ?? order?.cashCollected ?? 0,
      cfPaymentId: order?.cf_payment_id || order?.cfPaymentId || null
    },
    env,
    sb,
    fetchFn,
    nowMs,
    allowTestSend
  });
}

export async function dispatchEmailTask(context, taskPromise) {
  if (!taskPromise) return null;
  const safePromise = Promise.resolve(taskPromise).catch((err) => {
    console.warn('[Resend] Background email task warning:', err?.message || err);
    return null;
  });

  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(safePromise);
    return null;
  }

  let timer = null;
  try {
    return await Promise.race([
      safePromise,
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ timedOut: true }), 4500);
        if (typeof timer?.unref === 'function') timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
