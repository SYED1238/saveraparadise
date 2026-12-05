/**
 * Shared COD Customer Blocklist Helpers (Server-Side Only)
 * Authoritative access to public.cod_blocked_customers via service_role.
 * Never exposed directly to public/anon storefront browsers.
 */

const testCodBlocksMap = new Map();

export function resetTestCodBlocks() {
  testCodBlocksMap.clear();
}

export function normalizePhoneTenDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

export function sanitizeBlockUserId(userId) {
  const raw = String(userId || '').trim();
  if (!raw) return '';
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
}

export function buildCodBlockKey({ phone, userId } = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  if (cleanPhone) return cleanPhone;
  const cleanUid = sanitizeBlockUserId(userId);
  if (cleanUid) return `uid:${cleanUid}`;
  return '';
}

export function isMissingCodBlockTableError(err) {
  if (!err) return false;
  const code = String(err.code || '').trim();
  const msg = String(err.message || err.details || err.hint || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('cod_blocked_customers') && (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

export function mapCodBlockRow(row) {
  if (!row || typeof row !== 'object') return null;
  const blockKey = String(row.block_key ?? row.blockKey ?? '').trim();
  const phone = normalizePhoneTenDigits(row.phone) || (blockKey && /^\d{10}$/.test(blockKey) ? blockKey : null);
  const userId = sanitizeBlockUserId(row.user_id ?? row.userId) || null;
  return {
    blockKey: blockKey || buildCodBlockKey({ phone, userId }),
    phone,
    userId,
    customerName: String(row.customer_name ?? row.customerName ?? '').trim() || 'Customer',
    reason: String(row.reason || 'COD blocked by restaurant management').trim(),
    sourceOrderId: row.source_order_id ?? row.sourceOrderId ?? null,
    blockedByRole: String(row.blocked_by_role ?? row.blockedByRole ?? 'admin').trim() || 'admin',
    blockedAt: Number(row.blocked_at ?? row.blockedAt) || Date.now(),
    isActive: row.is_active !== undefined ? Boolean(row.is_active) : (row.isActive !== undefined ? Boolean(row.isActive) : true),
    unblockedByRole: row.unblocked_by_role ?? row.unblockedByRole ?? null,
    unblockedAt: (row.unblocked_at ?? row.unblockedAt) ? Number(row.unblocked_at ?? row.unblockedAt) : null
  };
}

function findActiveTestBlock({ phone, userId, blockKey } = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  const cleanUid = sanitizeBlockUserId(userId);
  const cleanKey = String(blockKey || '').trim();
  for (const row of testCodBlocksMap.values()) {
    if (!row || row.is_active === false) continue;
    if (cleanKey && row.block_key === cleanKey) return row;
    if (cleanPhone && row.phone === cleanPhone) return row;
    if (cleanUid && row.user_id === cleanUid) return row;
  }
  return null;
}

export async function checkCustomerCodBlocked(sb, { phone, userId, isTestEnv = false } = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  const cleanUid = sanitizeBlockUserId(userId);
  if (!cleanPhone && !cleanUid) {
    return { blocked: false, entry: null };
  }

  if (!sb) {
    if (isTestEnv) {
      const hit = findActiveTestBlock({ phone: cleanPhone, userId: cleanUid });
      return { blocked: Boolean(hit), entry: hit ? mapCodBlockRow(hit) : null };
    }
    return { blocked: false, entry: null };
  }

  try {
    let query = sb
      .from('cod_blocked_customers')
      .select('*')
      .eq('is_active', true);

    if (cleanPhone && cleanUid) {
      query = query.or(`phone.eq.${cleanPhone},user_id.eq.${cleanUid},block_key.eq.${cleanPhone}`);
    } else if (cleanPhone) {
      query = query.or(`phone.eq.${cleanPhone},block_key.eq.${cleanPhone}`);
    } else {
      query = query.or(`user_id.eq.${cleanUid},block_key.eq.uid:${cleanUid}`);
    }

    const { data, error } = await query.limit(1);
    if (error) {
      if (isMissingCodBlockTableError(error)) {
        return { blocked: false, entry: null, migrationRequired: true };
      }
      throw error;
    }
    const row = Array.isArray(data) && data.length > 0 ? data[0] : null;
    return { blocked: Boolean(row), entry: row ? mapCodBlockRow(row) : null };
  } catch (err) {
    if (isMissingCodBlockTableError(err)) {
      return { blocked: false, entry: null, migrationRequired: true };
    }
    console.warn('[CodBlock] checkCustomerCodBlocked lookup warning:', err?.message || err);
    return { blocked: false, entry: null };
  }
}

export async function checkCustomerCodBlockedRest({ supabaseUrl, serviceKey, phone, userId, isTestEnv = false } = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  const cleanUid = sanitizeBlockUserId(userId);
  if (!cleanPhone && !cleanUid) {
    return { blocked: false, entry: null };
  }

  if (!supabaseUrl || !serviceKey) {
    if (isTestEnv) {
      const hit = findActiveTestBlock({ phone: cleanPhone, userId: cleanUid });
      return { blocked: Boolean(hit), entry: hit ? mapCodBlockRow(hit) : null };
    }
    return { blocked: false, entry: null };
  }

  try {
    const cleanUrl = String(supabaseUrl).replace(/\/+$/, '');
    const orParts = [];
    if (cleanPhone) {
      orParts.push(`phone.eq.${cleanPhone}`, `block_key.eq.${cleanPhone}`);
    }
    if (cleanUid) {
      orParts.push(`user_id.eq.${cleanUid}`, `block_key.eq.uid:${cleanUid}`);
    }
    const qs = `is_active=eq.true&or=(${orParts.join(',')})&limit=1`;
    const res = await fetch(`${cleanUrl}/rest/v1/cod_blocked_customers?select=*&${qs}`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json'
      },
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(2500) : undefined
    });
    if (!res.ok) {
      return { blocked: false, entry: null };
    }
    const data = await res.json();
    const row = Array.isArray(data) && data.length > 0 ? data[0] : null;
    return { blocked: Boolean(row), entry: row ? mapCodBlockRow(row) : null };
  } catch {
    return { blocked: false, entry: null };
  }
}

export async function listCodBlocks(sb, { isTestEnv = false } = {}) {
  if (!sb) {
    if (isTestEnv) {
      const list = Array.from(testCodBlocksMap.values())
        .filter(r => r && r.is_active !== false)
        .sort((a, b) => (Number(b.blocked_at) || 0) - (Number(a.blocked_at) || 0))
        .map(mapCodBlockRow);
      return { blocks: list, migrationRequired: false };
    }
    return { blocks: [], migrationRequired: false };
  }

  const { data, error } = await sb
    .from('cod_blocked_customers')
    .select('*')
    .eq('is_active', true)
    .order('blocked_at', { ascending: false })
    .limit(500);

  if (error) {
    if (isMissingCodBlockTableError(error)) {
      return { blocks: [], migrationRequired: true };
    }
    throw error;
  }

  return {
    blocks: (data || []).map(mapCodBlockRow).filter(Boolean),
    migrationRequired: false
  };
}

export async function blockCustomerCod(sb, {
  phone = '',
  userId = '',
  customerName = '',
  orderId = '',
  reason = '',
  actorRole = 'admin',
  isTestEnv = false
} = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  const cleanUid = sanitizeBlockUserId(userId);
  const blockKey = buildCodBlockKey({ phone: cleanPhone, userId: cleanUid });
  if (!blockKey) {
    return { error: 'Customer phone number or user ID is required to block COD', status: 400 };
  }

  const normalizedRole = actorRole === 'owner' ? 'owner' : 'admin';
  const cleanReason = String(reason || '').trim().slice(0, 240) || 'COD blocked due to refused/returned order';
  const cleanName = String(customerName || '').trim().slice(0, 120) || 'Customer';
  const cleanOrder = orderId ? `#${String(orderId).trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_-]/g, '')}` : null;
  const nowTs = Date.now();

  const rowPayload = {
    block_key: blockKey,
    phone: cleanPhone || null,
    user_id: cleanUid || null,
    customer_name: cleanName,
    reason: cleanReason,
    source_order_id: cleanOrder,
    blocked_by_role: normalizedRole,
    blocked_at: nowTs,
    is_active: true,
    unblocked_by_role: null,
    unblocked_at: null,
    updated_at: new Date(nowTs).toISOString()
  };

  if (!sb) {
    if (isTestEnv) {
      testCodBlocksMap.set(blockKey, rowPayload);
      return { block: mapCodBlockRow(rowPayload) };
    }
    return { error: 'Database service credentials not configured on server', status: 503 };
  }

  const { data, error } = await sb
    .from('cod_blocked_customers')
    .upsert([rowPayload], { onConflict: 'block_key' })
    .select()
    .single();

  if (error) {
    if (isMissingCodBlockTableError(error)) {
      return {
        error: 'Database migration 22 (supabase_migration_22_cod_blocked_customers.sql) must be applied in Supabase before blocking COD.',
        status: 503,
        migrationRequired: true
      };
    }
    throw error;
  }

  return { block: mapCodBlockRow(data || rowPayload) };
}

export async function unblockCustomerCod(sb, {
  blockKey = '',
  phone = '',
  userId = '',
  actorRole = 'admin',
  isTestEnv = false
} = {}) {
  const cleanPhone = normalizePhoneTenDigits(phone);
  const cleanUid = sanitizeBlockUserId(userId);
  const cleanKey = String(blockKey || '').trim().replace(/[^a-zA-Z0-9_:-]/g, '') || buildCodBlockKey({ phone: cleanPhone, userId: cleanUid });
  if (!cleanKey && !cleanPhone && !cleanUid) {
    return { error: 'Customer phone, userId, or blockKey is required to unblock COD', status: 400 };
  }

  const normalizedRole = actorRole === 'owner' ? 'owner' : 'admin';
  const nowTs = Date.now();

  if (!sb) {
    if (isTestEnv) {
      let updatedCount = 0;
      for (const [k, row] of testCodBlocksMap.entries()) {
        if (!row || row.is_active === false) continue;
        if (
          (cleanKey && row.block_key === cleanKey) ||
          (cleanPhone && row.phone === cleanPhone) ||
          (cleanUid && row.user_id === cleanUid)
        ) {
          testCodBlocksMap.set(k, {
            ...row,
            is_active: false,
            unblocked_by_role: normalizedRole,
            unblocked_at: nowTs,
            updated_at: new Date(nowTs).toISOString()
          });
          updatedCount++;
        }
      }
      return { unblocked: true, updatedCount };
    }
    return { error: 'Database service credentials not configured on server', status: 503 };
  }

  const orConditions = [];
  if (cleanKey) orConditions.push(`block_key.eq.${cleanKey}`);
  if (cleanPhone) orConditions.push(`phone.eq.${cleanPhone}`, `block_key.eq.${cleanPhone}`);
  if (cleanUid) orConditions.push(`user_id.eq.${cleanUid}`, `block_key.eq.uid:${cleanUid}`);

  const { data, error } = await sb
    .from('cod_blocked_customers')
    .update({
      is_active: false,
      unblocked_by_role: normalizedRole,
      unblocked_at: nowTs,
      updated_at: new Date(nowTs).toISOString()
    })
    .eq('is_active', true)
    .or(Array.from(new Set(orConditions)).join(','))
    .select();

  if (error) {
    if (isMissingCodBlockTableError(error)) {
      return {
        error: 'Database migration 22 (supabase_migration_22_cod_blocked_customers.sql) must be applied in Supabase.',
        status: 503,
        migrationRequired: true
      };
    }
    throw error;
  }

  return { unblocked: true, updatedCount: Array.isArray(data) ? data.length : 0 };
}
