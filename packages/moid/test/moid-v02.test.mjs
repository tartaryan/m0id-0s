// use-moid v0.2 — tests for the account commands: whoami, mots, keys (LEDGER guard sabotage),
// mom (REST -> MCP gate fallback and the stub hint), `mcp` config blocks, logout, --json.
// The API is a stub fetch that records every call, exactly like the 0.1 suite does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';

import {
  VERSION,
  KEY_ENV,
  MCP_ENV,
  DEFAULT_API,
  DEFAULT_MCP,
  loadKey,
  saveKey,
  envPaths,
  keyFile,
  parseArgs,
  readMots,
  readKeys,
  stripSecretRows,
  motAddress,
  motsLines,
  keysLines,
  whoamiLines,
  momSearch,
  momAdd,
  mcpConfigBlocks,
  mcpCallTool,
  MOM_SEARCH_PATH,
  MOM_INGEST_PATH,
  MOM_MCP_SEARCH_TOOL,
  MOM_MCP_INGEST_TOOL,
  main,
} from '../moid.mjs';

const KEY = `mot_lk_live_${'a'.repeat(64)}`;
const ROOT = `mot_sk_live_${'b'.repeat(64)}`;

/** One temp MOID_USER_HOME per test; nothing touches the real home. */
function tempHome(t) {
  const home = join(tmpdir(), `moid-test-v02-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { MOID_USER_HOME: home };
  return { home, env };
}

const json = (status, body, headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

/** A stub hub: routes are matched by `host path` (method GET/POST); calls are recorded. */
function hub(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ host: u.host, path: u.pathname, method: init.method ?? 'GET', body: init.body, headers: init.headers ?? {}, redirect: init.redirect });
    const key = `${u.host} ${init.method ?? 'GET'} ${u.pathname}`;
    const hit = routes[key] ?? routes[`${u.host} ${u.pathname}`];
    if (!hit) return json(404, { error: { status: 404, reason: 'no_route', message: key } });
    return typeof hit === 'function' ? hit(init) : hit;
  };
  return { calls, fetchImpl };
}

const LINES_OK = {
  rows: [
    { id: '11111111-1111-1111-1111-111111111111', handle: 'front', display_name: 'front@', status: 'active', heartbeat_at: new Date().toISOString(), pulse: 'live', soul_version: 's7', key_prefix: 'mot_lk_live_aaaa' },
    { id: '22222222-2222-2222-2222-222222222222', handle: 'backup', display_name: 'backup@', status: 'active', heartbeat_at: null, pulse: 'offline', soul_version: null, key_prefix: null },
  ],
  madd: { state: 'soon' },
};

/** A JSON-RPC gate: initialize -> 202 for notifications, tools/call by name. */
function gate({ results = {}, errors = [] } = {}) {
  let n = 0;
  return (init) => {
    const msg = JSON.parse(init.body ?? '{}');
    if (msg.method === 'initialize') return json(200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mot', version: '1' } }, headers: {} }, { 'mcp-session-id': 's1' });
    if (msg.method === 'notifications/initialized') return json(202, '');
    if (msg.method === 'tools/call') {
      n += 1;
      const e = errors[n - 1];
      if (e) return json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: e } });
      return json(200, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: results[msg.params?.name] ?? '{}' }] } });
    }
    return json(400, { jsonrpc: '2.0', error: { code: -32600, message: 'bad' } });
  };
}

// --- LEDGER guard --------------------------------------------------------------------------------

test('stripSecretRows: a hub answer carrying key values is sabotage; values never survive the guard', () => {
  const sabotaged = [
    { id: 'k1', name: 'root', prefix: 'mot_sk_live_abcd', kind: 'root', key: `mot_lk_live_${'z'.repeat(40)}`, value: 42, secret: 'hunter2', revoked_at: null },
    { id: 'k2', name: 'ci', prefix: 'mot_lk_live_bbcd', kind: 'line', hash: 'deadbeef', revoked_at: '2026-12-01T00:00:00Z' },
  ];
  const { rows, withheld } = stripSecretRows(sabotaged);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes('z'.repeat(40)), 'a key value must not survive');
  assert.ok(!text.includes('hunter2') && !text.includes('deadbeef'), 'secret/hash fields are dropped whole');
  assert.ok(!text.includes('42'), 'value fields are dropped whole');
  assert.equal(withheld, 4, 'key + value + secret + hash reported as withheld');
  assert.equal(rows[0].name, 'root', 'names and prefixes stay');
  const keys = readKeys({ rows: sabotaged, measured_at: '2026-12-12T00:30:00+00:00' });
  assert.equal(keys.rows[1].status, 'revoked', 'readKeys derives the state from revoked_at');
  assert.equal(keys.rows[0].prefix, 'mot_sk_live_abcd', 'the short prefix survives the guard');
});

test('readKeys -> keysLines: LEDGER prints names, prefixes, kinds and states; never values, never amounts', () => {
  const doc = {
    rows: [
      { id: 'k1', name: 'root', prefix: 'mot_sk_live_abcd', kind: 'root', line: null, revoked_at: null, last_used_at: '2026-12-11T20:00:00+00:00', spend_cap_daily_micros: 5000000, spend_30d_micros: 123 },
      { id: 'k2', name: 'ci', prefix: 'mot_lk_live_bbcd', kind: 'line', line: 'general', expires_at: '2027-01-01T00:00:00+00:00' },
    ],
    test_calls_limit: 300,
    measured_at: '2026-12-12T00:30:00+00:00',
  };
  const keys = readKeys(doc);
  assert.equal(keys.rows.length, 2);
  assert.equal(keys.rows[1].status, 'expires 2027-01-01');
  const text = keysLines({ keys, url: 'https://api.m0id.com/v1/keys' }).join('\n');
  assert.match(text, /LEDGER - keys of this account, names and states only/);
  assert.match(text, /mot_sk_live_abcd/);
  assert.ok(!text.includes('spend'), 'money stays out of the LEDGER view');
  assert.ok(!JSON.stringify(keys.rows).includes('spend_cap'), 'amount fields are not carried into the printed rows');
});

test('keys command with a line key: the hub refuses (key_kind_not_allowed), moid says exactly that', async (t) => {
  const { home, env } = tempHome(t);
  const h = hub({ 'api.m0id.com GET /v1/keys': json(403, { error: { status: 403, reason: 'key_kind_not_allowed' } }) });
  const logs = [], errs = [];
  const code = await main(['keys'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: (s) => errs.push(s) });
  assert.equal(code, 1);
  assert.match(errs.join('\n'), /root key \(mot_sk_\) only/);
  assert.match(errs.join('\n'), /names and states, never values/);
});

test('keys command end to end: a sabotaged hub answer leaves no key value and no amount on stdout', async (t) => {
  const { home, env } = tempHome(t);
  const sab = {
    rows: [
      { id: 'k1', name: 'root', prefix: 'mot_sk_live_abcd', kind: 'root', key: `mot_lk_live_${'z'.repeat(40)}`, spend_30d_micros: 999, revoked_at: null, last_used_at: '2026-12-11T20:00:00+00:00' },
    ],
    measured_at: '2026-12-12T00:30:00+00:00',
  };
  const h = hub({ 'api.m0id.com GET /v1/keys': json(200, sab) });
  const logs = [], errs = [];
  const code = await main(['keys'], { env: { ...env, [KEY_ENV]: ROOT }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: (s) => errs.push(s) });
  assert.equal(code, 0, errs.join('\n'));
  const out = logs.join('\n');
  assert.ok(!out.includes('z'.repeat(40)), 'the sabotaged key value never reaches stdout');
  assert.ok(!out.includes('999'), 'the sabotaged amount never reaches stdout');
  assert.match(out, /1 value field withheld/);
  assert.match(out, /root/);
  // the same run with --json carries the same guarantee
  const j = [];
  const codeJson = await main(['keys', '--json'], { env: { ...env, [KEY_ENV]: ROOT }, fetchImpl: h.fetchImpl, log: (s) => j.push(s), error: () => {} });
  assert.equal(codeJson, 0);
  const doc = j.join('\n');
  assert.ok(!doc.includes('z'.repeat(40)) && !doc.includes('999'), '--json obeys the same guard');
  assert.deepEqual(JSON.parse(doc).keys.map((k) => k.name), ['root']);
});

// --- mots and whoami -----------------------------------------------------------------------------

test('mots: rows with addresses and pulse; --json carries the same rows', async (t) => {
  const { home, env } = tempHome(t);
  const h = hub({ 'api.m0id.com GET /v1/lines': json(200, LINES_OK) });
  const logs = [];
  const code = await main(['mots'], { env: { ...env, [KEY_ENV]: ROOT }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: () => {} });
  assert.equal(code, 0);
  const out = logs.join('\n');
  assert.match(out, /front@mot\.email/);
  assert.match(out, /backup@mot\.email/);
  assert.match(out, /live/);
  assert.match(out, /offline/);

  const j = [];
  await main(['mots', '--json'], { env: { ...env, [KEY_ENV]: ROOT }, fetchImpl: h.fetchImpl, log: (s) => j.push(s), error: () => {} });
  const doc = JSON.parse(j.join('\n'));
  assert.equal(doc.command, 'mots');
  assert.deepEqual(doc.mots.map((m) => m.address), ['front@mot.email', 'backup@mot.email']);
  assert.equal(doc.mots[0].pulse, 'live');
});

test('motAddress: bare handle gains the mot.email domain; an address passes as it is', () => {
  assert.equal(motAddress('front'), 'front@mot.email');
  assert.equal(motAddress('front@mosadd.com'), 'front@mosadd.com');
  assert.equal(motAddress(''), '');
});

test('whoami: key kind, scope, mots; the hub has no /v1/me for a key by design', async (t) => {
  const { home, env } = tempHome(t);
  const h = hub({ 'api.m0id.com GET /v1/lines': json(200, LINES_OK) });
  const logs = [];
  const code = await main(['whoami'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: () => {} });
  assert.equal(code, 0);
  const out = logs.join('\n');
  assert.match(out, /line key \(lk\) on https:\/\/api\.m0id\.com/);
  assert.match(out, /this key's mot only/);
  assert.match(out, /Mots: 2/);
  assert.match(out, /https:\/\/mcp\.m0id\.com\/mcp/);
  assert.ok(!h.calls.some((c) => c.path === '/v1/me'), 'whoami does not touch the panel route');
});

test('mots without a key: told where to get one, exit 1, nothing sent', async (t) => {
  const { home, env } = tempHome(t);
  const h = hub({});
  const errs = [];
  const code = await main(['mots'], { env, fetchImpl: h.fetchImpl, log: () => {}, error: (s) => errs.push(s) });
  assert.equal(code, 1);
  assert.match(errs.join('\n'), /No key/);
  assert.equal(h.calls.length, 0, 'without a key nothing leaves the machine');
});

// --- mom -----------------------------------------------------------------------------------------

test('mom search: the hub memory path is gateway-only, so the call rides the MCP gate (mRAG_search)', async (t) => {
  const { home, env } = tempHome(t);
  const g = gate({ results: { [MOM_MCP_SEARCH_TOOL]: JSON.stringify({ hits: [{ snippet: 'the activation ritual' }] }) } });
  const h = hub({
    'api.m0id.com POST /v1/lines/me/memory/search': (init) => json(403, { error: { status: 403, reason: 'gateway_only' } }),
    'mcp.m0id.com POST /mcp': g,
  });
  const logs = [];
  const code = await main(['mom', 'search', 'activation'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: () => {} });
  assert.equal(code, 0, logs.join('\n'));
  const out = logs.join('\n');
  assert.match(out, /MCP gate/);
  assert.match(out, /mRAG_search/);
  assert.match(out, /activation ritual/);
  const calls = h.calls.filter((c) => c.host === 'mcp.m0id.com').map((c) => ({ ...c, msg: JSON.parse(c.body ?? '{}') }));
  const tool = calls.find((c) => c.msg.method === 'tools/call');
  assert.ok(tool, 'a tools/call went to the gate');
  assert.equal(tool.headers.authorization, `Bearer ${KEY}`, 'the gate gets the key as bearer');
  assert.equal(tool.msg.params.name, MOM_MCP_SEARCH_TOOL);
  assert.deepEqual(tool.msg.params.arguments, { query: 'activation', top_k: 8 });
});

test('mom add: file goes through the gate as mRAG_ingest with content and source type', async (t) => {
  const { home, env } = tempHome(t);
  const file = join(home, 'note.md');
  writeFileSync(file, '# the frame rules');
  const g = gate({ results: { [MOM_MCP_INGEST_TOOL]: JSON.stringify({ ok: true, chunks: 1 }) } });
  const h = hub({
    'api.m0id.com POST /v1/lines/me/memory/ingest': json(403, { error: { status: 403, reason: 'gateway_only' } }),
    'mcp.m0id.com POST /mcp': g,
  });
  const logs = [];
  const code = await main(['mom', 'add', file, '--source-type', 'note'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => logs.push(s), error: () => {} });
  assert.equal(code, 0, logs.join('\n'));
  const calls = h.calls.filter((c) => c.host === 'mcp.m0id.com').map((c) => ({ ...c, msg: JSON.parse(c.body ?? '{}') }));
  const sent = calls.find((c) => c.msg.method === 'tools/call').msg;
  assert.equal(sent.params.name, MOM_MCP_INGEST_TOOL);
  assert.equal(sent.params.arguments.content_text, '# the frame rules');
  assert.equal(sent.params.arguments.source_type, 'note');
  assert.equal(sent.params.arguments.title, 'note.md');
  assert.match(logs.join('\n'), /Added to mom through the MCP gate/);
});

test('mom search: when both roads are closed, moid says what is missing and how to run it today (stub)', async (t) => {
  const { home, env } = tempHome(t);
  const h = hub({
    'api.m0id.com POST /v1/lines/me/memory/search': json(403, { error: { status: 403, reason: 'gateway_only' } }),
    'mcp.m0id.com POST /mcp': (init) => { const m = JSON.parse(init.body ?? '{}'); return m.method === 'initialize' ? json(503, 'down', { 'content-type': 'text/html' }) : json(503, 'down'); },
  });
  const errs = [];
  const code = await main(['mom', 'search', 'q'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: () => {}, error: (s) => errs.push(s) });
  assert.equal(code, 1);
  const out = errs.join('\n');
  assert.match(out, /mom search failed/);
  assert.match(out, /no public REST path.*gateway_only/s);
  assert.match(out, /mRAG_search/);
  assert.match(out, /npx use-moid doctor/);
  assert.match(out, /Nothing was written\./);
});

test('mom add: literal text without a file; a bad --source-type is a usage error (exit 2)', async (t) => {
  const { home, env } = tempHome(t);
  const errs = [];
  const code = await main(['mom', 'add', 'remember this', '--source-type', 'poem'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: hub({}).fetchImpl, log: () => {}, error: (s) => errs.push(s) });
  assert.equal(code, 2);
  assert.match(errs.join('\n'), /--source-type must be one of/);
});

test('momSearch direct: REST success wins, no gate call is made', async () => {
  let gateTouched = false;
  const h = hub({
    'api.m0id.com POST /v1/lines/me/memory/search': json(200, { hits: [{ snippet: 'rest works' }], top_k: 8 }),
    'mcp.m0id.com POST /mcp': () => ((gateTouched = true), json(500, 'no')),
  });
  const r = await momSearch({ api: DEFAULT_API, mcp: DEFAULT_MCP, key: KEY, query: 'q', fetchImpl: h.fetchImpl });
  assert.equal(r.mode, 'rest');
  assert.equal(r.json.hits[0].snippet, 'rest works');
  assert.equal(gateTouched, false);
  assert.ok(h.calls[0].path === MOM_SEARCH_PATH);
});

test('momAdd direct: the ingest path carries content_text and the default source type file', async () => {
  const h = hub({ 'api.m0id.com POST /v1/lines/me/memory/ingest': json(200, { ok: true }) });
  const r = await momAdd({ api: DEFAULT_API, mcp: DEFAULT_MCP, key: KEY, content: 'note body', fetchImpl: h.fetchImpl });
  assert.equal(r.mode, 'rest');
  assert.deepEqual(JSON.parse(h.calls[0].body), { content_text: 'note body', source_type: 'file' });
  assert.ok(h.calls[0].path === MOM_INGEST_PATH);
});

// --- mcp config blocks and the serve split -------------------------------------------------------

test('mcp prints ready-to-paste blocks for the four clients and never a key', async (t) => {
  const { home, env } = tempHome(t);
  const logs = [];
  const code = await main(['mcp'], { env, fetchImpl: hub({}).fetchImpl, log: (s) => logs.push(s), error: () => {} });
  assert.equal(code, 0);
  const out = logs.join('\n');
  for (const name of ['Claude Code', 'Cursor', 'VS Code', 'Claude Desktop']) assert.ok(out.includes(name), name);
  assert.match(out, /claude mcp add --transport http --scope user moid/);
  assert.match(out, /\$\{env:MOID_KEY\}/);
  assert.match(out, /"type": "http"/);
  assert.ok(!out.includes('mot_lk_'), 'blocks carry the variable, never a key');
  assert.match(out, /--serve/);
});

test('mcp --json gives the blocks as an object; an unknown --host is a usage error', async (t) => {
  const { home, env } = tempHome(t);
  const logs = [], errs = [];
  await main(['mcp', '--json', '--host', 'cursor'], { env, fetchImpl: hub({}).fetchImpl, log: (s) => logs.push(s), error: (s) => errs.push(s) });
  const doc = JSON.parse(logs.join('\n'));
  assert.equal(doc.command, 'mcp');
  assert.equal(JSON.parse(doc.blocks.cursor).mcpServers.moid.url, DEFAULT_MCP);
  const bad = await main(['mcp', '--host', 'nope'], { env, fetchImpl: hub({}).fetchImpl, log: () => {}, error: (s) => errs.push(s) });
  assert.equal(bad, 2);
  assert.match(errs.join('\n'), /clients: /);
});

test('mcpConfigBlocks and mcpCallTool are usable as a library', async () => {
  const blocks = mcpConfigBlocks({ ids: ['cursor'] });
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /Cursor/);
  const g = gate({ results: { mRAG_search: '{"hits":[]}' } });
  const r = await mcpCallTool({ url: DEFAULT_MCP, key: KEY, tool: MOM_MCP_SEARCH_TOOL, args: { query: 'x', top_k: 3 }, fetchImpl: async (_url, init) => g(init) });
  assert.equal(r.ok, true);
  assert.match(mcpResultTextSafe(r), /hits/);
});

function mcpResultTextSafe(r) {
  return Array.isArray(r.result?.content) ? r.result.content.map((c) => c.text).join('') : '';
}

// --- logout --------------------------------------------------------------------------------------

test('logout: removes the saved key file; a second logout is a no-op; MOID_KEY warns that the env still holds one', async (t) => {
  const { home, env } = tempHome(t);
  saveKey(envPaths(env), KEY);
  assert.equal(loadKey(env).source, 'file');
  const logs = [], errs = [];
  let code = await main(['logout'], { env, fetchImpl: hub({}).fetchImpl, log: (s) => logs.push(s), error: (s) => errs.push(s) });
  assert.equal(code, 0);
  assert.equal(existsSync(keyFile(envPaths(env))), false);
  assert.match(logs.join('\n'), /Signed out/);
  assert.match(errs.join('\n'), /rotate it in the panel/);

  code = await main(['logout'], { env, fetchImpl: hub({}).fetchImpl, log: (s) => logs.push(s), error: (s) => errs.push(s) });
  assert.equal(code, 0);
  assert.match(logs.join('\n'), /Already signed out/);

  saveKey(envPaths(env), KEY);
  const warns = [];
  code = await main(['logout'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: hub({}).fetchImpl, log: (s) => logs.push(s), error: (s) => warns.push(s) });
  assert.equal(code, 0);
  assert.match(warns.join('\n'), /MOID_KEY is set in this shell and still carries a key/);
});

// --- --json on the money commands ----------------------------------------------------------------

test('balance --json: the hub answer as JSON with the source; the text form is unchanged', async (t) => {
  const { home, env } = tempHome(t);
  const BAL = { available_micros: 12345678, held_micros: 10000, runway_days: 40 };
  const h = hub({ 'api.m0id.com GET /v1/balance': json(200, BAL) });
  const j = [], out = [];
  await main(['balance', '--json'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => j.push(s), error: () => {} });
  const doc = JSON.parse(j.join('\n'));
  assert.equal(doc.command, 'balance');
  assert.deepEqual(doc.balance, BAL);
  assert.match(doc.source, /GET https:\/\/api\.m0id\.com\/v1\/balance/);
  await main(['balance'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => out.push(s), error: () => {} });
  assert.match(out.join('\n'), /Balance: \$12\.345678 available/);
});

test('usage --json keeps the range and the raw rows', async (t) => {
  const { home, env } = tempHome(t);
  const USAGE = { group_by: 'meter', rows: [{ grp: 'chat', quantity: 12, amount_micros: 3000, events: 12 }] };
  const h = hub({
    'api.m0id.com GET /v1/usage': (init) => json(200, USAGE),
    'api.m0id.com GET /v1/pricing': json(200, { items: [] }),
  });
  const j = [];
  const code = await main(['usage', '--from', '2026-12-01', '--to', '2026-12-02', '--json'], { env: { ...env, [KEY_ENV]: KEY }, fetchImpl: h.fetchImpl, log: (s) => j.push(s), error: () => {} });
  assert.equal(code, 0);
  const doc = JSON.parse(j.join('\n'));
  assert.equal(doc.command, 'usage');
  assert.equal(doc.from, '2026-12-01');
  assert.deepEqual(doc.usage, USAGE);
});
