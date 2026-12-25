// moid-api contract tests: fixtures shaped 1:1 from the hub (m0s.lines_list, m0s.keys_list,
// the billing routes), sabotage on the LEDGER, and the refusals both consumers rely on.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiContractError,
  motAddress,
  parseLines,
  parseKeys,
  stripSecretRows,
  parseBalance,
  usageRange,
  parseUsage,
  parsePricing,
  usd,
} from '../contract.mjs';

const NOW = new Date('2026-12-12T01:50:00Z');

// --- /v1/lines -----------------------------------------------------------------------------------

const LINES = {
  rows: [
    { id: '11111111-1111-1111-1111-111111111111', handle: 'front', display_name: 'front@', status: 'active', heartbeat_at: '2026-12-12T01:49:00+00:00', pulse: 'live', soul_version: 's7', key_prefix: 'mot_lk_live_aaaa' },
    { id: '22222222-2222-2222-2222-222222222222', handle: 'backup@mosadd.com', display_name: null, status: 'active', heartbeat_at: null, pulse: 'offline', soul_version: null, key_prefix: null },
  ],
  madd: { state: 'soon' },
};

test('parseLines: handles, mot.email addresses, pulse; a bare array works too', () => {
  const { mots } = parseLines(LINES);
  assert.equal(mots.length, 2);
  assert.deepEqual(mots[0], {
    id: '11111111-1111-1111-1111-111111111111',
    handle: 'front',
    address: 'front@mot.email',
    displayName: 'front@',
    status: 'active',
    pulse: 'live',
    soulVersion: 's7',
    keyPrefix: 'mot_lk_live_aaaa',
  });
  assert.equal(mots[1].address, 'backup@mosadd.com', 'a handle that already carries @ stays as it is');
  assert.equal(mots[1].pulse, 'offline');
  assert.equal(parseLines(LINES.rows).mots.length, 2, 'a bare array passes');
});

test('parseLines: a quiet heartbeat maps to quiet, not live', () => {
  const { mots } = parseLines({ rows: [{ id: 'i', handle: 'h', status: 'active', heartbeat_at: '2026-12-12T01:00:00+00:00' }] });
  assert.equal(mots[0].pulse, 'quiet');
});

test('parseLines: a shape the hub never serves is a contract error', () => {
  assert.throws(() => parseLines({ mots: [] }), (e) => e instanceof ApiContractError && e.endpoint === '/v1/lines');
  assert.throws(() => parseLines('nope'), ApiContractError);
});

test('motAddress: bare handle gains mot.email, an address passes, empty stays empty', () => {
  assert.equal(motAddress('front'), 'front@mot.email');
  assert.equal(motAddress('front@mosadd.com'), 'front@mosadd.com');
  assert.equal(motAddress(''), '');
});

// --- /v1/keys (LEDGER) ---------------------------------------------------------------------------

const KEYS = {
  rows: [
    { id: 'k1', name: 'root', prefix: 'mot_sk_live_abcd', kind: 'root', line: null, scopes: null, spend_cap_daily_micros: 5000000, rpm_limit: 120, created_at: '2026-12-01T00:00:00+00:00', last_used_at: '2026-12-11T20:00:00+00:00', last_client: 'moid/0.2.0', last_country: 'PL', expires_at: null, revoked_at: null, spend_30d_micros: 123 },
    { id: 'k2', name: 'ci', prefix: 'mot_lk_live_bbcd', kind: 'line', line: 'general', expires_at: '2027-01-01T00:00:00+00:00', revoked_at: null },
    { id: 'k3', name: 'old', prefix: 'mot_tk_live_cccd', kind: 'test', line: null, revoked_at: '2026-11-01T00:00:00+00:00' },
  ],
  test_calls_limit: 300,
  measured_at: '2026-12-12T00:30:00+00:00',
};

test('parseKeys: names, prefixes, kinds and states; money never enters the view', () => {
  const { keys, withheld, measuredAt, testCallsLimit } = parseKeys(KEYS);
  assert.equal(withheld, 0);
  assert.equal(measuredAt, '2026-12-12T00:30:00Z');
  assert.equal(testCallsLimit, 300);
  assert.deepEqual(keys.map((k) => k.status), ['active', 'expires 2027-01-01', 'revoked']);
  assert.equal(keys[0].lastUsed, '2026-12-11T20:00:00Z');
  assert.ok(!JSON.stringify(keys).includes('spend'), 'amounts are not carried into the LEDGER view');
  assert.ok(!JSON.stringify(keys).includes('123'), 'the amounts of the raw rows are not carried either');
});

test('LEDGER sabotage: a hub answer carrying key values and amounts leaves nothing in the view', () => {
  const sabotaged = {
    rows: [
      { id: 'k1', name: 'root', prefix: 'mot_sk_live_abcd', kind: 'root', key: `mot_lk_live_${'z'.repeat(40)}`, plain: 'hunter2', value: 42, spend_30d_micros: 999, revoked_at: null },
    ],
    measured_at: '2026-12-12T00:30:00+00:00',
  };
  const { keys, withheld } = parseKeys(sabotaged);
  const text = JSON.stringify(keys);
  assert.ok(!text.includes('z'.repeat(40)), 'the key value never survives');
  assert.ok(!text.includes('hunter2') && !text.includes('42') && !text.includes('999'), 'secrets and amounts never survive');
  assert.equal(withheld, 3, 'key + plain + value counted as withheld');
  assert.equal(keys[0].name, 'root');
  assert.equal(keys[0].prefix, 'mot_sk_live_abcd', 'the short prefix stays');
  assert.equal(keys[0].status, 'active');
});

test('stripSecretRows: the long-value rewrite keeps short prefixes readable', () => {
  const { rows, withheld } = stripSecretRows([{ prefix: 'mot_lk_live_aaaa', token: 'tok' }]);
  assert.equal(rows[0].prefix, 'mot_lk_live_aaaa');
  assert.equal(rows[0].token, undefined);
  assert.equal(withheld, 1);
});

test('parseKeys: no rows, no contract', () => {
  assert.throws(() => parseKeys({ keys: [] }), (e) => e instanceof ApiContractError && e.endpoint === '/v1/keys');
});

// --- /v1/balance ---------------------------------------------------------------------------------

test('parseBalance: micros, then the dollar aliases, in data/wallet wrappers too', () => {
  assert.deepEqual(parseBalance({ available_micros: 12345678, held_micros: 10000, runway_days: 40 }).balance, { availableMicros: 12345678, heldMicros: 10000, runwayDays: 40 });
  assert.deepEqual(parseBalance({ data: { available_usd: 12.5, held_usd: 0.01 } }).balance, { availableMicros: 12500000, heldMicros: 10000, runwayDays: null });
  assert.deepEqual(parseBalance({ wallet: { balance: 3 } }).balance.availableMicros, 3000000);
  assert.throws(() => parseBalance({ items: [] }), (e) => e instanceof ApiContractError && e.endpoint === '/v1/balance');
});

// --- /v1/usage -----------------------------------------------------------------------------------

test('usageRange: defaults to the last 30 days, refuses dates and an inverted range', () => {
  assert.deepEqual(usageRange({}, NOW), { from: '2026-11-13', to: '2026-12-12' });
  assert.deepEqual(usageRange({ from: '2026-12-01', to: '2026-12-02' }, NOW), { from: '2026-12-01', to: '2026-12-02' });
  assert.throws(() => usageRange({ from: '12/01/2026' }, NOW), /YYYY-MM-DD/);
  assert.throws(() => usageRange({ from: '2026-12-02', to: '2026-12-01' }, NOW), /before --from/);
});

test('parseUsage: the hub shape with grp/quantity/amount_micros; a dollar alias is carried as micros', () => {
  const u = parseUsage({ group_by: 'meter', from: '2026-12-01', to: '2026-12-12', rows: [
    { grp: 'chat', quantity: 12, amount_micros: 3000, events: 12 },
    { grp: 'ptt', quantity: 1.5, amount: 0.012 },
  ] });
  assert.equal(u.groupBy, 'meter');
  assert.deepEqual(u.rows, [
    { id: 'chat', label: null, quantity: 12, amountMicros: 3000 },
    { id: 'ptt', label: null, quantity: 1.5, amountMicros: 12000 },
  ]);
  assert.throws(() => parseUsage({ group_by: 'meter', rows: [{ grp: 'x', quantity: 1 }] }), /no amount/);
  assert.throws(() => parseUsage({ something: 'else' }), (e) => e instanceof ApiContractError && e.endpoint === '/v1/usage');
});

// --- /v1/pricing ---------------------------------------------------------------------------------

test('parsePricing: items keep label, unit, state and micro price; scheduled items are marked', () => {
  const p = parsePricing({ currency: 'USD', items: [
    { label: 'MCP tool call', unit: 'call', state: 'live', display_price_micros: 100, meter_id: 'call', meter_unit: 'call' },
    { label: 'Memory: ingest with graph', unit: '1M characters', state: 'soon', unit_price_micros: 400, per_units: 1000000, display_per: 1000000, effective_from: '2026-12-20T00:00:00+00:00' },
  ] });
  assert.equal(p.currency, 'USD');
  assert.deepEqual(p.items[0], { label: 'MCP tool call', unit: 'call', state: 'live', priceMicros: 100, meterId: 'call', meterUnit: 'call' });
  assert.equal(p.items[1].priceMicros, 400, 'unit price folded through display_per');
  assert.throws(() => parsePricing({ nope: true }), ApiContractError);
});

// --- shared --------------------------------------------------------------------------------------

test('usd formats micro-dollars for both consumers', () => {
  assert.equal(usd(100), '$0.0001');
  assert.equal(usd(12000), '$0.012');
  assert.equal(usd(1000000), '$1.00');
  assert.equal(usd(0), '$0.00');
});
