/**
 * moid-api — one contract for the mot hub's answers to a key (Bearer mot_*).
 *
 * The use-moid CLI and @mo/frame render the same endpoints, so both read the same
 * parsers here instead of keeping two copies of the shapes. Every parser:
 *   - takes the parsed JSON body of the endpoint (never a string),
 *   - returns a typed view plus the raw body (`raw`), or throws ApiContractError
 *     when the shape is not the one the hub serves today.
 * Fields come from the hub's own SQL and routes:
 *   /v1/lines  -> m0s.lines_list (db/migrations/132: id, handle, display_name, status,
 *                 heartbeat_at, soul_version, pulse, key_prefix)
 *   /v1/keys   -> m0s.keys_list (132: root key only; prefix, never the key value)
 *   /v1/balance, /v1/usage, /v1/pricing -> billing routes as served today.
 *
 * The LEDGER rule holds across both consumers: /v1/keys carries names, prefixes, kinds
 * and states only. `parseKeys` withholds any value-carrying field before it leaves this
 * file and counts what it withheld, so a sabotaged answer cannot reach a screen.
 */

export class ApiContractError extends Error {
  constructor(endpoint, message) {
    super(`${endpoint}: ${message}`);
    this.name = 'ApiContractError';
    this.endpoint = endpoint;
  }
}

const bad = (endpoint, what) => {
  throw new ApiContractError(endpoint, what);
};

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const arr = (v) => (Array.isArray(v) ? v : null);
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const pick = (o, keys) => {
  for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k];
  return null;
};
const stamp = (iso) => String(iso).replace(/\.\d+/, '').replace(/\+00:00$/, 'Z');

/** The mail address of a mot: bare handle -> <handle>@mot.email; an address passes as it is. */
export function motAddress(handle) {
  const h = String(handle ?? '').trim();
  if (!h) return '';
  return h.includes('@') ? h : `${h}@mot.email`;
}

/** Hub-derived heartbeat state; falls back from the raw heartbeat when pulse is absent. */
function pulseOf(r) {
  const p = str(r.pulse);
  if (p) return p;
  return str(r.heartbeat_at) ? 'quiet' : 'offline';
}

// --- /v1/lines -----------------------------------------------------------------------------------

/**
 * The mots a key sees (its own, or the whole account for a root key).
 * Accepts `{ rows: [...] }` or a bare array; anything else is a contract error.
 */
export function parseLines(json) {
  const E = '/v1/lines';
  const rows = arr(json?.rows) ?? arr(json);
  if (!rows) return bad(E, 'expected { rows: [...] } or an array');
  const mots = rows.filter((r) => obj(r)).map((r) => ({
    id: String(r.id ?? ''),
    handle: str(r.handle) ?? '',
    address: motAddress(r.handle),
    displayName: str(r.display_name),
    status: str(r.status) ?? '',
    pulse: pulseOf(r),
    soulVersion: str(r.soul_version),
    keyPrefix: str(r.key_prefix),
  }));
  return { mots, raw: json };
}

// --- /v1/keys (LEDGER) ---------------------------------------------------------------------------

/** Fields that must never reach a screen, whatever the hub sends. */
const SECRET_FIELDS = ['key', 'plain', 'secret', 'token', 'value', 'hash'];
/** A full key value is long; the hub keeps only short prefixes, so anything longer is a leak. */
const KEY_VALUE_RE = /mot_[a-z]{2}_[A-Za-z0-9_]{20,}/g;

/**
 * LEDGER guard: withhold value-carrying fields before anything leaves this file.
 * Returns the clean rows and `withheld` — the count a consumer must show when > 0.
 */
export function stripSecretRows(rows) {
  let withheld = 0;
  const clean = (rows ?? []).map((r) => {
    if (!obj(r)) return r;
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      if (SECRET_FIELDS.includes(k) && v !== null && v !== undefined) {
        withheld += 1;
        continue;
      }
      out[k] = typeof v === 'string' ? v.replace(KEY_VALUE_RE, '<withheld>') : v;
    }
    return out;
  });
  return { rows: clean, withheld };
}

/**
 * The account's keys, guarded. Money stays out: spend/cap fields are not carried into
 * the view (they belong to the wallet commands), values are withheld and counted.
 */
export function parseKeys(json) {
  const E = '/v1/keys';
  const rows = arr(json?.rows);
  if (!rows) return bad(E, 'expected { rows: [...] }');
  const { rows: clean, withheld } = stripSecretRows(rows);
  const keys = clean.filter((r) => obj(r)).map((r) => ({
    id: String(r.id ?? ''),
    name: str(r.name) ?? '',
    prefix: str(r.prefix) ?? '',
    kind: str(r.kind) ?? '',
    line: str(r.line),
    status: r.revoked_at ? 'revoked' : str(r.expires_at) ? `expires ${stamp(r.expires_at).slice(0, 10)}` : 'active',
    lastUsed: str(r.last_used_at) ? stamp(r.last_used_at) : null,
  }));
  return { keys, withheld, measuredAt: str(json.measured_at) ? stamp(json.measured_at) : null, testCallsLimit: num(json.test_calls_limit), raw: json };
}

// --- /v1/balance ---------------------------------------------------------------------------------

/** One balance answer, in micro-dollars. Accepts the hub shape and the usual dollar aliases. */
export function parseBalance(json) {
  const E = '/v1/balance';
  for (const doc of [json, json?.data, json?.wallet, json?.balance]) {
    const d = obj(doc);
    if (!d) continue;
    const available = num(d.available_micros ?? d.availableMicros ?? d.balance_micros);
    if (available !== null) {
      return { balance: { availableMicros: available, heldMicros: num(d.held_micros ?? d.heldMicros) ?? 0, runwayDays: num(d.runway_days ?? d.runwayDays) }, raw: json };
    }
    const dollars = num(d.available ?? d.available_usd ?? d.balance ?? d.usd);
    if (dollars !== null) {
      return { balance: { availableMicros: Math.round(dollars * 1e6), heldMicros: Math.round((num(d.held ?? d.held_usd) ?? 0) * 1e6), runwayDays: num(d.runway_days ?? d.runwayDays) }, raw: json };
    }
  }
  return bad(E, 'no balance in a shape moid knows');
}

// --- /v1/usage -----------------------------------------------------------------------------------

/** The dates a consumer may ask for: YYYY-MM-DD, the last 30 days by default (UTC). */
export function usageRange({ from, to } = {}, now = new Date()) {
  const ok = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if (from !== undefined && !ok(from)) bad('/v1/usage', `--from must be a date as YYYY-MM-DD (got "${from}")`);
  if (to !== undefined && !ok(to)) bad('/v1/usage', `--to must be a date as YYYY-MM-DD (got "${to}")`);
  const end = to ?? new Date(now).toISOString().slice(0, 10);
  const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  if (end < start) bad('/v1/usage', `--to (${end}) is before --from (${start})`);
  return { from: start, to: end };
}

/** The rows of GET /v1/usage: { group_by, rows: [{ grp, quantity, amount_micros, events }] }. */
export function parseUsage(json) {
  const E = '/v1/usage';
  const rows = arr(json?.rows) ?? arr(json?.by_meter) ?? arr(json?.items) ?? arr(json);
  if (!rows) return bad(E, 'expected { rows: [...] } or an array');
  const out = rows.filter((r) => obj(r)).map((r) => {
    let amount = num(r.amount_micros ?? r.cost_micros ?? r.micros);
    if (amount === null) {
      const dollars = num(r.amount ?? r.cost ?? r.usd);
      amount = dollars === null ? null : Math.round(dollars * 1e6);
    }
    if (amount === null) return bad(E, 'a row carries no amount moid knows');
    return {
      id: String(pick(r, ['grp', 'meter_id', 'meter', 'label', 'name', 'key', 'line', 'day', 'id']) ?? ''),
      label: str(r.label),
      quantity: num(r.quantity ?? r.qty ?? r.count ?? r.units),
      amountMicros: amount,
    };
  });
  return { groupBy: str(json?.group_by) ?? str(json?.groupBy) ?? 'meter', from: str(json?.from), to: str(json?.to), rows: out, raw: json };
}

// --- /v1/pricing ---------------------------------------------------------------------------------

/** Every priced item: label, unit, state, price in micro-dollars (null when unpriced). */
export function parsePricing(json) {
  const E = '/v1/pricing';
  const items = [];
  const push = (r) => {
    if (!obj(r)) return;
    const per = num(r.per_units);
    const unitPrice = num(r.unit_price_micros);
    let price = num(r.display_price_micros ?? r.displayPriceMicros);
    if (price === null && unitPrice !== null && per > 0) price = (unitPrice * (num(r.display_per) ?? 1)) / per;
    items.push({
      label: str(r.label) ?? str(r.meter_id) ?? str(r.name) ?? str(r.id) ?? '',
      unit: str(r.unit) ?? str(r.meter_unit) ?? '',
      state: str(r.state) ?? (r.effective_from ? 'scheduled' : ''),
      priceMicros: price,
      meterId: str(r.meter_id),
      meterUnit: str(r.meter_unit),
    });
  };
  let found = false;
  for (const k of ['items', 'scheduled', 'unmeasured']) {
    if (Array.isArray(json?.[k])) {
      found = true;
      for (const r of json[k]) push(r);
    }
  }
  if (!found) {
    const list = arr(json) ?? Object.values(obj(json) ?? {}).find((v) => arr(v)?.length && arr(v).every((x) => obj(x)));
    if (!list) return bad(E, 'no priced items in a shape moid knows');
    for (const r of list) push(r);
  }
  return { currency: str(json?.currency) ?? 'USD', items, raw: json };
}

/** Micro-dollars as text: 100 -> $0.0001, 12000 -> $0.012, 1000000 -> $1.00 (both consumers). */
export function usd(micros) {
  return '$' + (Number(micros || 0) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}
