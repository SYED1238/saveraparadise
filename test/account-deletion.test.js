import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import nodeDeleteHandler from '../api/delete-account.js';
import { onRequest as edgeDeleteHandler } from '../functions/api/delete-account.js';
import {
  resetTestAccountDeletionState as resetNodeDeletionState,
  getTestDeletionRequests as getNodeDeletionRequests,
  buildAnonymizedOrderPatch
} from '../api/_accountDeletion.js';
import {
  resetTestAccountDeletionState as resetEdgeDeletionState,
  getTestDeletionRequests as getEdgeDeletionRequests
} from '../functions/api/_accountDeletion.js';
import {
  resetTestEmailState as resetNodeEmailState,
  getTestEmailOutbox as getNodeEmailOutbox
} from '../api/_resend.js';
import {
  resetTestEmailState as resetEdgeEmailState,
  getTestEmailOutbox as getEdgeEmailOutbox
} from '../functions/api/_resend.js';
import { signPayload as signNodePayload } from '../api/_auth.js';
import { signPayload as signEdgePayload } from '../functions/api/_auth.js';

const ROOT_DIR = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.resolve(ROOT_DIR, relPath), 'utf8');
}

function createMockDeletionSupabase({
  authUsers = [],
  addresses = [],
  orders = [],
  emailLogs = [],
  codBlocks = [],
  deletionRequests = []
} = {}) {
  const db = {
    authUsers: new Map(authUsers.map(u => [u.id, { ...u }])),
    addresses: addresses.map(a => ({ ...a })),
    orders: orders.map(o => ({
      ...o,
      address_details: o.address_details && typeof o.address_details === 'object'
        ? { ...o.address_details }
        : o.address_details
    })),
    emailLogs: emailLogs.map(l => ({ ...l })),
    codBlocks: codBlocks.map(b => ({ ...b })),
    deletionRequests: deletionRequests.map(r => ({ ...r }))
  };

  function getTableArray(tableName) {
    switch (tableName) {
      case 'user_addresses': return db.addresses;
      case 'orders': return db.orders;
      case 'email_dispatch_log': return db.emailLogs;
      case 'cod_blocked_customers': return db.codBlocks;
      case 'account_deletion_requests': return db.deletionRequests;
      default: return null;
    }
  }

  function matchRows(rows, filters) {
    return rows.filter(row =>
      filters.every(f => {
        const val = row?.[f.col];
        if (f.op === 'eq') return String(val ?? '') === String(f.val ?? '');
        if (f.op === 'ilike') return String(val ?? '').toLowerCase() === String(f.val ?? '').toLowerCase();
        return true;
      })
    );
  }

  function makeQueryBuilder(tableName, mode = 'select', payload = null) {
    const filters = [];
    let selectedCols = null;

    const execute = async () => {
      const table = getTableArray(tableName);
      if (!table) {
        return { data: null, error: { code: '42P01', message: `relation "${tableName}" does not exist` } };
      }

      if (mode === 'insert') {
        const inserted = (Array.isArray(payload) ? payload : [payload]).map(r => ({ ...r }));
        table.push(...inserted);
        return { data: inserted, error: null };
      }

      const matched = matchRows(table, filters);

      if (mode === 'select') {
        return { data: matched.map(r => ({ ...r })), error: null };
      }

      if (mode === 'update') {
        const updated = [];
        for (let i = 0; i < table.length; i++) {
          if (matched.includes(table[i])) {
            table[i] = { ...table[i], ...payload };
            updated.push({ ...table[i] });
          }
        }
        return { data: updated, error: null };
      }

      if (mode === 'delete') {
        const removed = [];
        for (let i = table.length - 1; i >= 0; i--) {
          if (matched.includes(table[i])) {
            removed.push({ ...table[i] });
            table.splice(i, 1);
          }
        }
        return {
          data: selectedCols ? removed : null,
          error: null
        };
      }

      return { data: null, error: null };
    };

    const builder = {
      eq(col, val) {
        filters.push({ op: 'eq', col, val });
        return builder;
      },
      ilike(col, val) {
        filters.push({ op: 'ilike', col, val });
        return builder;
      },
      select(cols = '*') {
        selectedCols = cols;
        return builder;
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      }
    };

    return builder;
  }

  return {
    db,
    auth: {
      admin: {
        async listUsers({ page = 1, perPage = 200 } = {}) {
          const all = Array.from(db.authUsers.values());
          const start = (page - 1) * perPage;
          return { data: { users: all.slice(start, start + perPage) }, error: null };
        },
        async deleteUser(uid) {
          if (!db.authUsers.has(uid)) {
            return { data: null, error: { status: 404, message: 'User not found' } };
          }
          db.authUsers.delete(uid);
          return { data: { user: null }, error: null };
        }
      }
    },
    from(tableName) {
      return {
        select(cols) {
          return makeQueryBuilder(tableName, 'select').select(cols);
        },
        insert(rows) {
          return makeQueryBuilder(tableName, 'insert', rows);
        },
        update(patch) {
          return makeQueryBuilder(tableName, 'update', patch);
        },
        delete() {
          return makeQueryBuilder(tableName, 'delete');
        }
      };
    }
  };
}

function createNodeResCapture() {
  const headers = new Map();
  let statusCode = 200;
  let body = null;
  let ended = false;
  return {
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), String(v));
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      ended = true;
      return this;
    },
    end() {
      ended = true;
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    get body() {
      return body;
    },
    get ended() {
      return ended;
    }
  };
}

async function invokeNodeDelete({ method = 'POST', headers = {}, body = {}, env = {}, sb = null } = {}) {
  const res = createNodeResCapture();
  const req = {
    method,
    headers: { ...headers },
    body,
    __testEnv: env,
    __testSupabaseClient: sb
  };
  await nodeDeleteHandler(req, res);
  return { status: res.statusCode, headers: res.headers, data: res.body };
}

async function invokeEdgeDelete({ method = 'POST', headers = {}, body = {}, env = {}, sb = null } = {}) {
  const req = new Request('https://saveraparadise.foodbliz.in/api/delete-account', {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') ? undefined : JSON.stringify(body)
  });
  const mergedEnv = {
    ...env,
    __testSupabaseClient: sb
  };
  const resp = await edgeDeleteHandler({ request: req, env: mergedEnv });
  const data = resp.status === 204 ? null : await resp.json().catch(() => null);
  return { status: resp.status, headers: resp.headers, data };
}

function buildBaseTestEnv(overrides = {}) {
  return {
    SESSION_SECRET: 'test_session_secret_32_characters_long_secure_key!',
    SUPABASE_URL: 'https://zrgkglwqkdxmwrgepnqh.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
    SUPABASE_ANON_KEY: 'anon-test-key',
    RESEND_API_KEY: 're_test_key_123',
    APP_BASE_URL: 'https://saveraparadise.foodbliz.in',
    ...overrides
  };
}

const ENV_KEYS_TO_SNAPSHOT = [
  'SESSION_SECRET',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'RESEND_API_KEY',
  'APP_BASE_URL',
  'PUBLIC_APP_URL',
  'NODE_ENV',
  'ENVIRONMENT'
];
let savedEnvSnapshot = {};

describe('GOOGLE PLAY ACCOUNT DELETION COMPLIANCE SUITE', () => {
  beforeEach(() => {
    savedEnvSnapshot = {};
    for (const key of ENV_KEYS_TO_SNAPSHOT) {
      savedEnvSnapshot[key] = process.env[key];
    }
    resetNodeDeletionState();
    resetEdgeDeletionState();
    resetNodeEmailState();
    resetEdgeEmailState();
  });

  afterEach(() => {
    for (const key of ENV_KEYS_TO_SNAPSHOT) {
      if (savedEnvSnapshot[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnvSnapshot[key];
      }
    }
  });

  describe('1. Dual-API Parity, Worker/Vite/Vercel Routing & SQL Migration', () => {
    it('keeps api/_accountDeletion.js and functions/api/_accountDeletion.js byte-for-byte identical', () => {
      const apiSrc = readProjectFile('api/_accountDeletion.js');
      const fnSrc = readProjectFile('functions/api/_accountDeletion.js');
      assert.equal(apiSrc, fnSrc, 'Shared deletion helper must be byte-for-byte identical across api/ and functions/api/');
    });

    it('wires /api/delete-account and /delete-account cleanly in worker.js, vite.config.js, and vercel.json', async () => {
      const workerSrc = readProjectFile('worker.js');
      assert.ok(workerSrc.includes("import { onRequest as deleteAccountHandler } from './functions/api/delete-account.js';"));
      assert.ok(workerSrc.includes("'/api/delete-account': deleteAccountHandler"));
      assert.ok(workerSrc.includes("'/delete-account': '/delete-account.html'"));

      const viteSrc = readProjectFile('vite.config.js');
      assert.ok(viteSrc.includes("'/delete-account': '/delete-account.html'"));
      assert.ok(viteSrc.includes("'/api/delete-account': './api/delete-account.js'"));

      const vercelJson = JSON.parse(readProjectFile('vercel.json'));
      const rewrite = (vercelJson.rewrites || []).find(r => r.source === '/delete-account');
      assert.ok(rewrite && rewrite.destination === '/delete-account.html');

      const workerModule = (await import('../worker.js')).default;
      let rewrittenAssetUrl = '';
      const rewriteRes = await workerModule.fetch(new Request('https://saveraparadise.foodbliz.in/delete-account'), {
        ...buildBaseTestEnv(),
        ASSETS: {
          fetch: async (req) => {
            rewrittenAssetUrl = req.url;
            return new Response('ok', { status: 200 });
          }
        }
      });
      assert.equal(rewriteRes.status, 200);
      assert.ok(rewrittenAssetUrl.endsWith('/delete-account.html'));

      const methodRes = await workerModule.fetch(
        new Request('https://saveraparadise.foodbliz.in/api/delete-account', { method: 'GET' }),
        buildBaseTestEnv()
      );
      assert.equal(methodRes.status, 405);
    });

    it('includes strict RLS and rollback script in Migration 26', () => {
      const migSql = readProjectFile('supabase_migration_26_account_deletion_requests.sql');
      assert.match(migSql, /CREATE TABLE IF NOT EXISTS public\.account_deletion_requests/i);
      assert.match(migSql, /ENABLE ROW LEVEL SECURITY/i);
      assert.match(migSql, /REVOKE ALL ON TABLE public\.account_deletion_requests FROM anon/i);
      assert.match(migSql, /REVOKE ALL ON TABLE public\.account_deletion_requests FROM authenticated/i);
      assert.match(migSql, /REVOKE ALL ON TABLE public\.account_deletion_requests FROM public/i);
      assert.match(migSql, /TO service_role/i);

      const rbSql = readProjectFile('supabase_rollback_26_account_deletion_requests.sql');
      assert.match(rbSql, /DROP POLICY IF EXISTS .* ON public\.account_deletion_requests/i);
      assert.match(rbSql, /DROP TABLE IF EXISTS public\.account_deletion_requests/i);
    });
  });

  describe('2. Public Compliance Page & In-App UI Wiring', () => {
    it('public/delete-account.html satisfies Google Play requirements and contains zero hardcoded phone numbers', () => {
      const html = readProjectFile('public/delete-account.html');
      assert.ok(html.includes('Savera Paradise'), 'Must explicitly reference Savera Paradise');
      assert.ok(html.includes('motionauralis@gmail.com'), 'Must display support email motionauralis@gmail.com');
      assert.ok(html.includes('Profile') && html.includes('Delete Account'), 'Must document step-by-step in-app deletion');
      assert.ok(html.includes('id="web-deletion-form"'), 'Must include working web deletion request form');
      assert.ok(html.includes('id="del-email"'));
      assert.ok(html.includes('id="del-phone"'));
      assert.ok(html.includes('id="del-confirm-checkbox"'));
      assert.ok(html.includes('web_request'));
      assert.ok(html.includes('confirm_web_deletion'));
      assert.ok(/permanently deleted/i.test(html));
      assert.ok(/saved delivery addresses/i.test(html));
      assert.ok(/GST|tax|accounting/i.test(html));
      assert.ok(/anonymized/i.test(html));

      // Verify zero personal Indian phone numbers (+91xxxxxxxxxx or 10-digit mobile starting 6-9) exist anywhere in the page
      const phoneMatches = html.match(/(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g);
      assert.equal(phoneMatches, null, `public/delete-account.html must NOT hardcode personal phone numbers, found: ${phoneMatches}`);
    });

    it('links /delete-account.html from index.html and privacy.html and renders in-app Delete Account modal', () => {
      const privacyHtml = readProjectFile('privacy.html');
      assert.ok(privacyHtml.includes('/delete-account.html'));

      const indexHtml = readProjectFile('index.html');
      assert.ok(indexHtml.includes('/delete-account.html'));
      assert.ok(indexHtml.includes('id="btn-open-delete-account"'));
      assert.ok(indexHtml.includes('id="delete-account-modal-backdrop"'));
      assert.ok(indexHtml.includes('id="delete-account-confirm-checkbox"'));
      assert.ok(indexHtml.includes('id="btn-confirm-delete-account"'));
      assert.ok(indexHtml.includes('id="btn-cancel-delete-account"'));
      assert.ok(indexHtml.includes('id="delete-account-modal-error"'));
      assert.ok(indexHtml.includes('motionauralis@gmail.com'));

      const mainJs = readProjectFile('main.js');
      assert.ok(mainJs.includes("fetch('/api/delete-account'"));
      assert.ok(mainJs.includes("action: 'delete_authenticated_account'"));
      assert.ok(mainJs.includes('clearCustomerSessionAndStorage'));
      assert.ok(mainJs.includes("supabase.auth.signOut({ scope: 'local' })"));
      assert.ok(mainJs.includes("quickbite_user_addresses"));
      assert.ok(mainJs.includes("quickbite_custom_user"));
      // Ensure delete-account modal fallback checker is registered before auth-modal fallback checker
      const delIdx = mainJs.indexOf("isOpen: () => deleteAccountModalBackdrop && deleteAccountModalBackdrop.classList.contains('open')");
      const authIdx = mainJs.indexOf("isOpen: () => authModalBackdrop && authModalBackdrop.classList.contains('open')");
      assert.ok(delIdx > 0 && authIdx > delIdx, 'deleteAccountModalBackdrop backNav fallback must precede authModalBackdrop');

      const styleCss = readProjectFile('style.css');
      assert.ok(styleCss.includes('.profile-delete-account-btn'));
      assert.ok(styleCss.includes('.delete-account-modal-backdrop'));
      assert.ok(styleCss.includes('.delete-account-modal-open'));
    });
  });

  describe('3. Authenticated Account Deletion Endpoint Parity (api/ & functions/api/)', () => {
    for (const [label, invoke] of [['Node api/', invokeNodeDelete], ['Cloudflare functions/api/', invokeEdgeDelete]]) {
      it(`${label}: handles CORS preflight OPTIONS, rejects GET with 405, and rejects unknown action with 400`, async () => {
        const optRes = await invoke({
          method: 'OPTIONS',
          headers: { origin: 'https://saveraparadise.foodbliz.in' },
          env: buildBaseTestEnv()
        });
        assert.equal(optRes.status, 204);
        assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://saveraparadise.foodbliz.in');

        const getRes = await invoke({ method: 'GET', env: buildBaseTestEnv() });
        assert.equal(getRes.status, 405);

        const badAction = await invoke({
          body: { action: 'unknown_action' },
          env: buildBaseTestEnv()
        });
        assert.equal(badAction.status, 400);
      });

      it(`${label}: enforces Bearer JWT verification, confirmation flag, and explicit production credential check`, async () => {
        const missingAuth = await invoke({
          body: { confirm: true },
          env: buildBaseTestEnv()
        });
        assert.equal(missingAuth.status, 401);

        const invalidSession = await invoke({
          headers: { Authorization: 'Bearer invalid_session_token_value_123456' },
          body: { confirm: true },
          env: buildBaseTestEnv({
            __testVerifySupabaseUser: async () => ({ valid: false, error: 'Invalid customer JWT' })
          })
        });
        assert.equal(invalidSession.status, 401);

        const unconfirmed = await invoke({
          headers: { Authorization: 'Bearer valid_jwt_token_1234567890' },
          body: { confirm: false },
          env: buildBaseTestEnv({
            __testVerifySupabaseUser: async () => ({ valid: true, user: { id: 'usr_123', email: 'priya@example.com' } })
          })
        });
        assert.equal(unconfirmed.status, 400);

        for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']) {
          delete process.env[key];
        }
        const prodMissingCreds = await invoke({
          headers: { Authorization: 'Bearer valid_jwt_token_1234567890' },
          body: { confirm: true },
          env: {
            NODE_ENV: 'production',
            ENVIRONMENT: 'production',
            __testVerifySupabaseUser: async () => ({ valid: true, user: { id: 'usr_123', email: 'priya@example.com' } })
          }
        });
        assert.equal(prodMissingCreds.status, 503);
      });

      it(`${label}: permanently deletes user addresses/auth/logs and anonymizes orders without touching financials or other customers`, async () => {
        const mockSb = createMockDeletionSupabase({
          authUsers: [
            { id: 'usr_del_1', email: 'priya@example.com', phone: '9876543210' },
            { id: 'usr_keep_2', email: 'arjun@example.com', phone: '9123456789' }
          ],
          addresses: [
            { id: 'addr_1', user_id: 'usr_del_1', user_email: 'priya@example.com', phone: '9876543210', details: '12 MG Road' },
            { id: 'addr_2', user_id: null, user_email: 'PRIYA@example.com', phone: '9876543210', details: 'Office Annex' },
            { id: 'addr_keep', user_id: 'usr_keep_2', user_email: 'arjun@example.com', phone: '9123456789', details: '99 Lake View' }
          ],
          orders: [
            {
              id: 'ORD-1001',
              user_id: 'usr_del_1',
              customer_name: 'Priya Sharma',
              customer_email: 'priya@example.com',
              customer_phone: '9876543210',
              delivery_address: '12 MG Road, Adoni',
              lat: 15.628,
              lng: 77.275,
              status: 'delivered',
              items: [{ id: 1, name: 'Chicken Dum Biryani', qty: 2, price: 240 }],
              total: 515,
              cf_payment_id: 'cf_pay_9911',
              cash_collected: false,
              address_details: {
                name: 'Priya Sharma',
                phone: '9876543210',
                customerEmail: 'priya@example.com',
                flatNo: '3B',
                street: 'MG Road',
                lat: 15.628,
                lng: 77.275,
                distanceKm: 2.4,
                subtotal: 480,
                deliveryFee: 30,
                platformFee: 5,
                discount: 0,
                numericTotal: 515,
                appliedPromo: null,
                orderScope: 'main',
                cornerAccounting: { mainGross: 480 }
              }
            },
            {
              id: 'ORD-KEEP-2002',
              user_id: 'usr_keep_2',
              customer_name: 'Arjun',
              customer_email: 'arjun@example.com',
              customer_phone: '9123456789',
              delivery_address: '99 Lake View',
              status: 'delivered',
              total: 320,
              address_details: { name: 'Arjun', subtotal: 320 }
            }
          ],
          emailLogs: [
            { id: 1, dispatch_key: 'welcome:usr_del_1:1', user_id: 'usr_del_1', recipient_email: 'priya@example.com' },
            { id: 2, dispatch_key: 'welcome:usr_keep_2:1', user_id: 'usr_keep_2', recipient_email: 'arjun@example.com' }
          ],
          codBlocks: [
            { block_key: 'uid:usr_del_1', user_id: 'usr_del_1', customer_name: 'Priya Sharma' },
            { block_key: 'phone:9876543210', user_id: 'usr_del_1', customer_name: 'Priya Sharma' },
            { block_key: 'uid:usr_keep_2', user_id: 'usr_keep_2', customer_name: 'Arjun' }
          ]
        });

        const res = await invoke({
          headers: { Authorization: 'Bearer valid_priya_jwt_1234567890' },
          body: { action: 'delete_authenticated_account', confirm: true },
          sb: mockSb,
          env: buildBaseTestEnv({
            __testVerifySupabaseUser: async (tok) => {
              assert.equal(tok, 'valid_priya_jwt_1234567890');
              return {
                valid: true,
                user: { id: 'usr_del_1', email: 'priya@example.com', phone: '9876543210' }
              };
            }
          })
        });

        assert.equal(res.status, 200);
        assert.equal(res.data.success, true);
        assert.equal(res.data.deleted, true);
        assert.equal(res.data.deletedAddressesCount, 2);
        assert.equal(res.data.anonymizedOrdersCount, 1);
        assert.equal(res.data.authUserDeleted, true);
        assert.equal(res.data.confirmationEmailSent, true);

        // Auth user permanently deleted; other user preserved
        assert.equal(mockSb.db.authUsers.has('usr_del_1'), false);
        assert.equal(mockSb.db.authUsers.has('usr_keep_2'), true);

        // Saved addresses deleted; other user's address preserved
        assert.deepEqual(mockSb.db.addresses.map(a => a.id), ['addr_keep']);

        // Email dispatch logs deleted; other user's logs preserved
        assert.deepEqual(mockSb.db.emailLogs.map(l => l.user_id), ['usr_keep_2']);

        // COD UID block removed and user-linked block anonymized
        assert.equal(mockSb.db.codBlocks.some(b => b.block_key === 'uid:usr_del_1'), false);
        const scrubbedPhoneBlock = mockSb.db.codBlocks.find(b => b.block_key === 'phone:9876543210');
        assert.equal(scrubbedPhoneBlock.user_id, null);
        assert.equal(scrubbedPhoneBlock.customer_name, 'Deleted Customer');
        assert.equal(mockSb.db.codBlocks.find(b => b.block_key === 'uid:usr_keep_2')?.customer_name, 'Arjun');

        // Order row retained for GST compliance, PII scrubbed, financials preserved
        const anonOrder = mockSb.db.orders.find(o => o.id === 'ORD-1001');
        assert.ok(anonOrder, 'Order row must NOT be deleted');
        assert.equal(anonOrder.user_id, null);
        assert.equal(anonOrder.customer_name, 'Deleted Customer');
        assert.equal(anonOrder.customer_email, null);
        assert.equal(anonOrder.customer_phone, null);
        assert.equal(anonOrder.delivery_address, 'Address removed (Account Deleted)');
        assert.equal(anonOrder.lat, null);
        assert.equal(anonOrder.lng, null);
        assert.equal(anonOrder.status, 'delivered');
        assert.equal(anonOrder.total, 515);
        assert.equal(anonOrder.cf_payment_id, 'cf_pay_9911');
        assert.equal(anonOrder.cash_collected, false);
        assert.equal(anonOrder.items.length, 1);
        assert.equal(anonOrder.address_details.accountDeleted, true);
        assert.equal(anonOrder.address_details.name, undefined);
        assert.equal(anonOrder.address_details.phone, undefined);
        assert.equal(anonOrder.address_details.flatNo, undefined);
        assert.equal(anonOrder.address_details.street, undefined);
        assert.equal(anonOrder.address_details.distanceKm, 2.4);
        assert.equal(anonOrder.address_details.subtotal, 480);
        assert.equal(anonOrder.address_details.deliveryFee, 30);
        assert.equal(anonOrder.address_details.platformFee, 5);
        assert.equal(anonOrder.address_details.numericTotal, 515);
        assert.deepEqual(anonOrder.address_details.cornerAccounting, { mainGross: 480 });

        // Unrelated order untouched
        const keptOrder = mockSb.db.orders.find(o => o.id === 'ORD-KEEP-2002');
        assert.equal(keptOrder.customer_name, 'Arjun');
        assert.equal(keptOrder.customer_email, 'arjun@example.com');
      });
    }

    it('buildAnonymizedOrderPatch handles JSON-string address_details safely while preserving financial totals', () => {
      const patched = buildAnonymizedOrderPatch({
        address_details: JSON.stringify({
          name: 'Ravi',
          phone: '9988776655',
          landmark: 'Near Clock Tower',
          subtotal: 350,
          deliveryFee: 25,
          platformFee: 5,
          numericTotal: 380,
          distanceKm: 3.1
        })
      });
      assert.equal(patched.customer_name, 'Deleted Customer');
      assert.equal(patched.address_details.name, undefined);
      assert.equal(patched.address_details.landmark, undefined);
      assert.equal(patched.address_details.subtotal, 350);
      assert.equal(patched.address_details.numericTotal, 380);
      assert.equal(patched.address_details.distanceKm, 3.1);
      assert.equal(patched.address_details.accountDeleted, true);
    });
  });

  describe('4. Web Deletion Request Form & Email Verification Completion (web_request + confirm_web_deletion)', () => {
    for (const [label, invoke, getOutbox, getReqs, signWithSecret] of [
      ['Node api/', invokeNodeDelete, getNodeEmailOutbox, getNodeDeletionRequests, signNodePayload],
      ['Cloudflare functions/api/', invokeEdgeDelete, getEdgeEmailOutbox, getEdgeDeletionRequests, signEdgePayload]
    ]) {
      it(`${label}: validates confirmation checkbox, email format, and Indian phone numbers`, async () => {
        const noConfirm = await invoke({
          body: { action: 'web_request', email: 'user@example.com', confirm: false },
          env: buildBaseTestEnv()
        });
        assert.equal(noConfirm.status, 400);

        const emptyContact = await invoke({
          body: { action: 'web_request', confirm: true },
          env: buildBaseTestEnv()
        });
        assert.equal(emptyContact.status, 400);

        const badEmail = await invoke({
          body: { action: 'web_request', email: 'not-an-email', confirm: true },
          env: buildBaseTestEnv()
        });
        assert.equal(badEmail.status, 400);

        const badPhone = await invoke({
          body: { action: 'web_request', phone: '12345', confirm: true },
          env: buildBaseTestEnv()
        });
        assert.equal(badPhone.status, 400);
      });

      it(`${label}: enforces per-IP rate limiting (HTTP 429 on 6th request)`, async () => {
        const env = buildBaseTestEnv();
        const mockSb = createMockDeletionSupabase();
        const ipHeaders = { 'x-forwarded-for': '203.0.113.77' };
        for (let i = 0; i < 5; i++) {
          const okRes = await invoke({
            headers: ipHeaders,
            body: { action: 'web_request', email: `u${i}@example.com`, confirm: true },
            sb: mockSb,
            env
          });
          assert.equal(okRes.status, 200);
        }
        const blockedRes = await invoke({
          headers: ipHeaders,
          body: { action: 'web_request', email: 'u5@example.com', confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(blockedRes.status, 429);
        assert.ok(blockedRes.headers.get('retry-after'));
      });

      it(`${label}: sends verification link on email request, supports phone-only review, and executes deletion on valid token`, async () => {
        const env = buildBaseTestEnv();
        const mockSb = createMockDeletionSupabase({
          authUsers: [
            { id: 'usr_web_1', email: 'uninstalled.user@example.com', phone: '9876501234' }
          ],
          addresses: [
            { id: 'addr_web_1', user_id: 'usr_web_1', user_email: 'uninstalled.user@example.com', details: 'Flat 101' }
          ],
          orders: [
            {
              id: 'ORD-WEB-55',
              user_id: 'usr_web_1',
              customer_name: 'Uninstalled User',
              customer_email: 'uninstalled.user@example.com',
              customer_phone: '9876501234',
              delivery_address: 'Flat 101, Main St',
              status: 'delivered',
              total: 260,
              address_details: { name: 'Uninstalled User', subtotal: 230, deliveryFee: 30, numericTotal: 260 }
            }
          ]
        });

        // 1. Phone-only web request
        const phoneReq = await invoke({
          headers: { 'x-forwarded-for': '198.51.100.11' },
          body: { action: 'web_request', phone: '+91 98765 01234', reason: 'No longer ordering', confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(phoneReq.status, 200);
        assert.equal(phoneReq.data.requestStatus, 'pending_support_review');
        assert.equal(phoneReq.data.verificationEmailSent, false);
        assert.match(phoneReq.data.requestId, /^DEL-/);

        // 2. Email web request issues signed verification token & notifies motionauralis@gmail.com
        const emailReq = await invoke({
          headers: { 'x-forwarded-for': '198.51.100.12' },
          body: { action: 'web_request', email: 'uninstalled.user@example.com', confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(emailReq.status, 200);
        assert.equal(emailReq.data.requestStatus, 'pending_verification');
        assert.equal(emailReq.data.verificationEmailSent, true);
        assert.ok(emailReq.data.testVerificationToken);

        const outbox = getOutbox();
        assert.ok(outbox.some(m => m.to === 'uninstalled.user@example.com' && m.html.includes('verify_token=')));
        assert.ok(outbox.some(m => m.to === 'motionauralis@gmail.com' && m.subject.includes(emailReq.data.requestId)));

        // 3. Reject invalid/tampered/expired token on confirm_web_deletion
        const badTokenRes = await invoke({
          body: { action: 'confirm_web_deletion', token: 'tampered.token.value', confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(badTokenRes.status, 401);

        const expiredToken = signWithSecret({
          purpose: 'web_account_deletion',
          requestId: 'DEL-EXPIRED',
          email: 'uninstalled.user@example.com',
          exp: Date.now() - 5000
        }, env);
        const expiredRes = await invoke({
          body: { action: 'confirm_web_deletion', token: expiredToken, confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(expiredRes.status, 401);

        // 4. Confirm deletion with valid verification token
        const confirmRes = await invoke({
          body: { action: 'confirm_web_deletion', token: emailReq.data.testVerificationToken, confirm: true },
          sb: mockSb,
          env
        });
        assert.equal(confirmRes.status, 200);
        assert.equal(confirmRes.data.success, true);
        assert.equal(confirmRes.data.deleted, true);
        assert.equal(confirmRes.data.authUserDeleted, true);
        assert.equal(confirmRes.data.deletedAddressesCount, 1);
        assert.equal(confirmRes.data.anonymizedOrdersCount, 1);
        assert.equal(mockSb.db.authUsers.has('usr_web_1'), false);
        assert.equal(mockSb.db.addresses.length, 0);

        const reqRecord = mockSb.db.deletionRequests.find(r => r.request_id === emailReq.data.requestId);
        assert.equal(reqRecord.status, 'completed');
        assert.equal(reqRecord.email, null);
        assert.equal(reqRecord.phone, null);
        assert.equal(getReqs().length >= 0, true);
      });
    }
  });
});
