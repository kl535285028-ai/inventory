/**
 * src/lib/settings.js
 * 阶段 1-A：app_settings 配置读取（对应迁移 0008）
 */

export const SETTING_DEFAULTS = {
  'app.timezone': 'Asia/Kuala_Lumpur',
  'app.currency': 'MYR',
  'tax.sst_enabled': true,
  'tax.sst_rate': 6,
  'tax.service_charge_enabled': false,
  'tax.service_charge_rate': 10,
  'tax.prices_include_tax': false,
  'tax.rounding_mode': 'nearest_5_sen',
  'reorder.auto_generate_enabled': true,
  'reorder.generate_hour': 6,
  'session.idle_timeout_minutes': 120,
  'session.absolute_timeout_hours': 12,
  'auth.max_failed_attempts': 5,
  'auth.lockout_minutes': 15,
};

const cache = new WeakMap();

function coerce(value, type) {
  switch (type) {
    case 'integer': {
      const n = parseInt(value, 10);
      return Number.isFinite(n) ? n : 0;
    }
    case 'decimal': {
      const n = parseFloat(value);
      return Number.isFinite(n) ? n : 0;
    }
    case 'boolean':
      return value === '1' || value === 'true' || value === true;
    case 'json':
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    default:
      return value;
  }
}

export async function getSettings(env) {
  if (cache.has(env)) return cache.get(env);

  const merged = { ...SETTING_DEFAULTS };

  try {
    const { results } = await env.DB.prepare(
      'SELECT key, value, value_type FROM app_settings'
    ).all();

    for (const row of results ?? []) {
      merged[row.key] = coerce(row.value, row.value_type);
    }
  } catch (err) {
    console.warn('[settings] fallback to defaults:', err?.message ?? err);
  }

  cache.set(env, merged);
  return merged;
}

export async function getSetting(env, key, fallback) {
  const all = await getSettings(env);
  return key in all ? all[key] : fallback;
}

export async function setSetting(env, key, value, userId = null) {
  const type =
    typeof value === 'boolean'
      ? 'boolean'
      : typeof value === 'number'
      ? Number.isInteger(value)
        ? 'integer'
        : 'decimal'
      : typeof value === 'object'
      ? 'json'
      : 'string';

  const stored = type === 'json' ? JSON.stringify(value) : String(value);

  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, value_type, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       value_type = excluded.value_type,
       updated_by = excluded.updated_by,
       updated_at = CURRENT_TIMESTAMP`
  )
    .bind(key, stored, type, userId)
    .run();

  cache.delete(env);
  return { key, value, type };
}

export function roundCents(cents, mode = 'nearest_5_sen') {
  if (mode !== 'nearest_5_sen') return Math.round(cents);
  return Math.round(cents / 5) * 5;
}

export function computeTotals({
  subtotalCents,
  sstRate = 0,
  serviceChargeRate = 0,
  sstEnabled = true,
  serviceChargeEnabled = false,
  pricesIncludeTax = false,
  roundingMode = 'nearest_5_sen',
}) {
  const serviceChargeCents = serviceChargeEnabled
    ? Math.round((subtotalCents * serviceChargeRate) / 100)
    : 0;

  const taxableBase = pricesIncludeTax
    ? subtotalCents - Math.round((subtotalCents * sstRate) / (100 + sstRate))
    : subtotalCents + serviceChargeCents;

  const taxCents = sstEnabled
    ? pricesIncludeTax
      ? subtotalCents - taxableBase
      : Math.round((taxableBase * sstRate) / 100)
    : 0;

  const grossCents = pricesIncludeTax
    ? subtotalCents + serviceChargeCents
    : subtotalCents + serviceChargeCents + taxCents;

  const roundedCents = roundCents(grossCents, roundingMode);

  return {
    subtotalCents,
    serviceChargeCents,
    taxCents,
    roundingCents: roundedCents - grossCents,
    totalCents: roundedCents,
  };
}
