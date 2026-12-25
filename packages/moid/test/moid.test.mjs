// Tests for moid.mjs. node:test only, no dependencies, no network: every HTTP call goes to a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  VERSION,
  DEFAULT_API,
  DEFAULT_MCP,
  FALLBACK_API,
  FALLBACK_MCP,
  KEY_ENV,
  API_ENV,
  MCP_ENV,
  SERVER_NAME,
  KEY_PAGE,
  KEY_HIDDEN,
  NO_KEY,
  ABOUT,
  HELP,
  DEVICE_WARNING,
  UsageError,
  HOSTS,
  VSCODE_INPUT,
  resolveUrl,
  apiBase,
  mcpUrl,
  fallbackHint,
  envPaths,
  keyFile,
  keyKind,
  keyUsable,
  loadKey,
  saveKey,
  mergeJson,
  mergeVscode,
  redact,
  detectHosts,
  renderHost,
  install,
  installShim,
  parseSse,
  runShim,
  describe,
  advice,
  apiGet,
  apiPost,
  browserSafeUrl,
  openBrowser,
  deviceLogin,
  mcpProbe,
  usd,
  count,
  unitLabel,
  stamp,
  table,
  readBalance,
  balanceLines,
  readPricing,
  pricingLines,
  usageRange,
  readUsage,
  usageLines,
  doctor,
  parseArgs,
  main,
} from '../moid.mjs';

const KEY = 'mot_lk_live_' + 'a'.repeat(64);
const TEST_KEY = 'mot_tk_test_' + 'b'.repeat(64);
const ROOT_KEY = 'mot_sk_live_' + 'c'.repeat(64);
const NOW = new Date('2026-12-11T10:00:00Z');
const MEASURED = '2026-12-11T02:34:50.782631+00:00';

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'moid-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, env: { MOID_USER_HOME: home, MOID_HOME: join(home, '.moid'), APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), PATH: '' } };
}

function sink() {
  const chunks = [];
  const stream = new Writable({
    write(c, _e, cb) {
      chunks.push(String(c));
      cb();
    },
  });
  return { stream, lines: () => chunks.join('').split('\n').filter(Boolean) };
}

function fakeResponse(status, body, type = 'application/json', headers = {}) {
  const h = new Map(Object.entries({ 'content-type': type, ...headers }));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, text: async () => body };
}

const networkFail = () => Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });

// --- what the hub answers (shapes from its contracts and from GET api.mot3r.com/v1/pricing, 2026-12-11) -------

const PRICING = {
  items: [
    { meter_id: 'mcp.tool_call', label: 'MCP tool call', unit: 'call', state: 'live', sort: 10, meter_unit: 'call', per_units: 1, unit_price_micros: 100, display_per: 1, display_price_micros: 100 },
    { meter_id: 'mail.recipient', label: 'Mail', unit: 'recipient', state: 'live', sort: 20, meter_unit: 'recipient', per_units: 1, unit_price_micros: 1000, display_per: 1, display_price_micros: 1000 },
    { meter_id: 'mrag.query', label: 'Memory: query', unit: 'query', state: 'live', sort: 30, meter_unit: 'query', per_units: 1, unit_price_micros: 50, display_per: 1, display_price_micros: 50 },
    { meter_id: 'mrag.ingest_graph_char', label: 'Memory: ingest with graph', unit: '1M characters', state: 'soon', sort: 40, meter_unit: 'char', per_units: 1000, unit_price_micros: 400, display_per: 1000000, display_price_micros: 400000 },
  ],
  scheduled: [{ meter_id: 'mail.recipient', label: 'Mail', unit: 'recipient', display_price_micros: 1200, unit_price_micros: 1200, per_units: 1, effective_from: '2027-01-15T00:00:00+00:00', version: 2, previous_display_price_micros: 1000, direction: 'increase' }],
  unmeasured: [{ meter_id: 'mlidar.feed_query', label: 'mLIDAR feed read', unit: 'read', state: 'unmeasured', sort: 5, meter_unit: 'query', per_units: null, unit_price_micros: null, display_price_micros: null }],
  plans: false,
  billing: 'prepaid',
  currency: 'USD',
  rounding: 'Each call is rounded up to the next micro-dollar (0.000001 USD).',
  min_topup_usd: 10,
  measured_at: MEASURED,
};

const BALANCE = { ok: true, status: 200, available_micros: 12345678, held_micros: 10000, runway_days: 41, measured_at: MEASURED };
const USAGE = {
  ok: true,
  status: 200,
  group_by: 'meter',
  rows: [
    { grp: 'mcp.tool_call', quantity: 12345, amount_micros: 1234500, events: 12345 },
    { grp: 'mail.recipient', quantity: 5, amount_micros: 5000, events: 5 },
    { grp: 'mrag.query', quantity: 1, amount_micros: 50, events: 1 },
  ],
  measured_at: MEASURED,
  note: 'usage_daily rollup',
};
const USAGE_BY_KEY = { ok: true, status: 200, group_by: 'key', rows: [{ grp: '3f2a9c41', quantity: 7, amount_micros: 700, events: 7 }], measured_at: MEASURED };
const INIT_RESULT = { protocolVersion: '2025-06-18', serverInfo: { name: 'mot', version: '0.4.6' } };

/** A hub that answers like the mot hub, on the hosts in `serve`. Every other host does not resolve. */
function hub({ serve = ['api.m0id.com', 'mcp.m0id.com'], valid = KEY, pricing = PRICING, balance = BALANCE, usage = USAGE } = {}) {
  const calls = [];
  const rpcRefusal = (id, reason) => fakeResponse(401, JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Unauthorized.', data: { status: 401, reason } } }));
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url, host: u.host, path: u.pathname, search: u.search, method: init.method, headers: init.headers || {}, redirect: init.redirect, body: init.body });
    if (!serve.includes(u.host)) throw networkFail();
    const bearer = typeof init.headers?.authorization === 'string' ? init.headers.authorization.slice(7) : '';
    if (u.host.startsWith('mcp.')) {
      const msg = JSON.parse(init.body);
      const ok = bearer === valid;
      if (msg.method === 'initialize') return ok ? fakeResponse(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: INIT_RESULT }), 'application/json', { 'mcp-session-id': 'sess-1' }) : rpcRefusal(msg.id, 'missing_credential');
      if (msg.method === 'notifications/initialized') return fakeResponse(202, '');
      if (msg.method === 'tools/list') {
        return ok ? fakeResponse(200, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{}, {}, {}] } })}\n\n`, 'text/event-stream') : rpcRefusal(msg.id, 'invalid_credential');
      }
      return fakeResponse(400, JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'Method not found' } }));
    }
    if (u.pathname === '/v1/pricing') return fakeResponse(200, JSON.stringify(pricing));
    if (bearer !== valid) return fakeResponse(401, JSON.stringify({ error: { status: 401, reason: 'invalid_credential', message: 'That key does not open this hub.' } }));
    if (u.pathname === '/v1/balance') return fakeResponse(200, JSON.stringify(balance));
    if (u.pathname === '/v1/usage') {
      const q = Object.fromEntries(u.searchParams);
      return fakeResponse(200, JSON.stringify({ ...usage, group_by: q.group_by, from: q.from, to: q.to }));
    }
    return fakeResponse(404, JSON.stringify({ error: { status: 404, reason: 'not_found', message: 'No such route.' } }));
  };
  return { fetchImpl, calls };
}

/** Captures what the command prints. `out` is stdout, line by line; `err` is stderr. */
function capture() {
  const out = [];
  const err = [];
  const into = (arr) => (s) => {
    for (const l of String(s).split('\n')) arr.push(l);
  };
  return { log: into(out), error: into(err), out, err, all: () => [...out, ...err] };
}

/**
 * One run of the command, offline unless a `fetch` is given. Stdin is empty unless a `stdin` stream is given.
 * Time is fake: `sleep` moves the clock and records each wait; the browser is never really opened.
 */
async function run(argv, { env, fetch, now = NOW, stdin, opened = [] } = {}) {
  const io = capture();
  const clock = fakeClock();
  const code = await main(argv, {
    env,
    fetchImpl: fetch ?? (() => { throw new Error('the network was called'); }),
    now,
    log: io.log,
    error: io.error,
    stdin: stdin ?? Readable.from([]),
    sleep: clock.sleep,
    clock: clock.now,
    openBrowser: (url) => (opened.push(url), true),
  });
  return { code, ...io, waits: clock.waits, opened };
}

/** A clock that only moves when the code under test sleeps. */
function fakeClock(start = NOW.getTime()) {
  let t = start;
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
    t += ms;
    // a loop that never ends fails here instead of hanging the run (microtasks alone would starve the test timeout)
    if (waits.length > 1000) throw new Error('slept more than 1000 times');
    await new Promise((r) => setImmediate(r));
  };
  return { now: () => t, sleep, waits };
}

// --- addresses ----------------------------------------------------------------------------------

test(`defaults: moid ${VERSION} on api.m0id.com and mcp.m0id.com; mot3r.com is only the suggested fallback`, () => {
  // The constant is what --version and the user-agent say: it has to follow package.json (0.2.1 shipped saying 0.2.0).
  assert.equal(VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(DEFAULT_API, 'https://api.m0id.com');
  assert.equal(DEFAULT_MCP, 'https://mcp.m0id.com/mcp');
  assert.equal(FALLBACK_API, 'https://api.mot3r.com');
  assert.equal(FALLBACK_MCP, 'https://mcp.mot3r.com/mcp');
  assert.equal(KEY_ENV, 'MOID_KEY');
  assert.equal(API_ENV, 'MOID_API_URL');
  assert.equal(MCP_ENV, 'MOID_MCP_URL');
  assert.equal(KEY_PAGE, 'https://api.m0id.com/activate');
  assert.equal(SERVER_NAME, 'moid');
  assert.equal(apiBase({}), DEFAULT_API);
  assert.equal(mcpUrl({}), DEFAULT_MCP);
});

test('addresses: the two variables override the defaults; https only, http on a loopback address only', () => {
  assert.equal(apiBase({ [API_ENV]: 'https://api.example.com/' }), 'https://api.example.com');
  assert.equal(mcpUrl({ [MCP_ENV]: 'https://gate.example.com/mcp/' }), 'https://gate.example.com/mcp');
  assert.equal(resolveUrl('http://127.0.0.1:8787/mcp'), 'http://127.0.0.1:8787/mcp');
  assert.throws(() => resolveUrl('http://example.com/mcp'), (e) => e instanceof UsageError && /only over https/.test(e.message));
  assert.throws(() => resolveUrl('ftp://example.com'), UsageError);
  assert.throws(() => resolveUrl(''), UsageError);
  assert.throws(() => apiBase({ [API_ENV]: 'http://api.example.com' }), UsageError);
});

test('resolveUrl refuses an address that carries a user, a password, a query or a fragment', () => {
  assert.equal(resolveUrl('https://api.m0id.com'), 'https://api.m0id.com');
  assert.equal(resolveUrl('http://127.0.0.1:8787/mcp'), 'http://127.0.0.1:8787/mcp', 'plain loopback http still passes');
  for (const bad of ['https://user@api.m0id.com', 'https://user:pass@api.m0id.com', 'https://:pass@api.m0id.com', 'https://api.m0id.com/v1?token=1', 'https://mcp.m0id.com/mcp#frag']) {
    assert.throws(() => resolveUrl(bad), (e) => e instanceof UsageError, bad);
  }
  assert.throws(() => resolveUrl('https://user@api.m0id.com'), /user or a password/);
  assert.throws(() => resolveUrl('https://api.m0id.com?x=1'), /query or a fragment/);
  assert.throws(() => apiBase({ [API_ENV]: 'https://u:p@api.example.com' }), UsageError);
});

test('fallbackHint names only the address that stayed silent and is never applied by moid itself', () => {
  const both = fallbackHint({ api: true, mcp: true }).join('\n');
  assert.match(both, /export MOID_API_URL=https:\/\/api\.mot3r\.com MOID_MCP_URL=https:\/\/mcp\.mot3r\.com\/mcp/);
  assert.match(both, /\$env:MOID_API_URL='https:\/\/api\.mot3r\.com'; \$env:MOID_MCP_URL='https:\/\/mcp\.mot3r\.com\/mcp'/);
  assert.match(both, /moid does not switch to it on its own/);
  const api = fallbackHint({ api: true }).join('\n');
  assert.match(api, /  export MOID_API_URL=https:\/\/api\.mot3r\.com\n/);
  assert.ok(!api.includes('MOID_MCP_URL'));
  assert.ok(!fallbackHint({ mcp: true }).join('\n').includes('MOID_API_URL'));
  assert.equal(fallbackHint().length, 4);
});

// --- key ----------------------------------------------------------------------------------------

test('keyKind and keyUsable: line and test keys are wired, a root key is named and refused, anything else is not a key', () => {
  assert.equal(keyKind(''), 'not set');
  assert.equal(keyKind(KEY), 'line key (lk)');
  assert.equal(keyKind(TEST_KEY), 'test key (tk)');
  assert.equal(keyKind(ROOT_KEY), 'root key (sk)');
  assert.equal(keyKind('m0s_lk_live_' + 'c'.repeat(64)), 'unrecognised format');
  assert.equal(keyKind('«redacted:sk-…»'), 'unrecognised format');
  assert.ok(keyUsable(KEY) && keyUsable(TEST_KEY));
  assert.ok(!keyUsable(ROOT_KEY) && !keyUsable('') && !keyUsable('mot_lk_'));
});

test('loadKey: MOID_KEY wins over the saved file; a broken file is reported, never a crash', (t) => {
  const { home, env } = tempHome(t);
  assert.deepEqual(loadKey(env), { key: '', source: 'none', file: join(home, '.moid', 'config.json'), problem: null });
  const file = saveKey(envPaths(env), TEST_KEY, NOW);
  assert.deepEqual(loadKey(env), { key: TEST_KEY, source: 'file', file, problem: null });
  assert.deepEqual(loadKey({ ...env, [KEY_ENV]: '  ' + KEY + '  ' }), { key: KEY, source: 'env', file, problem: null });
  writeFileSync(file, '{ not json');
  const broken = loadKey(env);
  assert.equal(broken.key, '');
  assert.match(broken.problem, /not plain JSON/);
  writeFileSync(file, JSON.stringify({ key: '' }));
  assert.match(loadKey(env).problem, /has no key/);
});

test('saveKey writes { key, saved_at } and replaces an older file in one step', (t) => {
  const { env } = tempHome(t);
  const p = envPaths(env);
  const file = saveKey(p, TEST_KEY, NOW);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { key: TEST_KEY, saved_at: NOW.toISOString() });
  saveKey(p, KEY, new Date('2026-12-12T00:00:00Z'));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).key, KEY);
  assert.deepEqual(readdirSync(p.moidHome), ['config.json'], 'no temporary file is left');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'readable by its owner only');
});

test('login: saves a line or test key without printing it, refuses a root key or garbage, needs exactly one argument', async (t) => {
  const { home, env } = tempHome(t);
  const ok = await run(['login', KEY], { env });
  assert.equal(ok.code, 0, ok.all().join('\n'));
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, KEY);
  assert.equal(ok.out[0], `Saved: line key (lk), in ${keyFile(envPaths(env))}. Only the format was checked; nothing was sent.`);
  assert.match(ok.out[1], /Next: npx use-moid/);
  assert.equal(ok.err.length, 0);
  assert.ok(!ok.all().join('\n').includes(KEY), 'the key is never echoed');
  assert.equal((await run(['login', TEST_KEY], { env })).out[0].startsWith('Saved: test key (tk)'), true);

  const root = await run(['login', ROOT_KEY], { env });
  assert.equal(root.code, 2);
  assert.match(root.err[0], /not a key moid can save: root key \(sk\)/);
  const garbage = await run(['login', 'hunter2'], { env });
  assert.equal(garbage.code, 2);
  assert.ok(!garbage.all().join('\n').includes('hunter2'));
  assert.match(garbage.err[0], /unrecognised format/);
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, TEST_KEY, 'a refused key changes nothing');
  assert.equal((await run(['login', KEY, 'extra'], { env })).code, 2);
  assert.ok(!(await run(['login', KEY, 'extra'], { env })).all().join('\n').includes(KEY));

  const noted = await run(['login', TEST_KEY], { env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(noted.code, 0);
  assert.match(noted.err.join('\n'), /MOID_KEY is set in this shell and wins over the saved file/);
});

test('login - reads the key piped; an empty or wrong line saves nothing; nothing is ever echoed', async (t) => {
  const { home, env } = tempHome(t);
  const first = await run(['login', '-'], { env, stdin: Readable.from([KEY + '\n']) });
  assert.equal(first.code, 0, first.all().join('\n'));
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, KEY);
  assert.ok(!first.all().join('\n').includes(KEY), 'the key is never echoed');

  const piped = await run(['login', '-'], { env, stdin: Readable.from(['\n  ' + TEST_KEY + '  \n']) });
  assert.equal(piped.code, 0, piped.all().join('\n'));
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, TEST_KEY);
  assert.ok(!piped.all().join('\n').includes(TEST_KEY));

  const empty = await run(['login', '-'], { env, stdin: Readable.from(['\n']) });
  assert.equal(empty.code, 2);
  assert.match(empty.err.join('\n'), /no key was given/);
  assert.equal((await run(['login', '-'], { env, stdin: Readable.from([]) })).code, 2);
  const garbage = await run(['login', '-'], { env, stdin: Readable.from(['hunter2\n']) });
  assert.equal(garbage.code, 2);
  assert.ok(!garbage.all().join('\n').includes('hunter2'));
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, TEST_KEY, 'a refused key changes nothing');
});

test('login - on a terminal: raw mode (no echo) while the key is typed, a pasted key with Enter in one chunk, backspace works', async (t) => {
  const { home, env } = tempHome(t);
  const { EventEmitter } = await import('node:events');
  const tty = Object.assign(new EventEmitter(), {
    isTTY: true,
    raw: [],
    setRawMode(on) {
      this.raw.push(on);
    },
    setEncoding() {},
    resume() {
      // A paste (key + Enter in one chunk) after a typo that is erased with backspace.
      setImmediate(() => {
        this.emit('data', 'x\u007f');
        this.emit('data', KEY + '\r');
      });
    },
  });
  const r = await run(['login', '-'], { env, stdin: tty });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.match(r.err.join('\n'), /it is not shown as you type/, 'the prompt says the key is hidden');
  assert.deepEqual(tty.raw, [true, false], 'echo is off while the key is typed and back on after');
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, KEY);
  assert.ok(!r.all().join('\n').includes(KEY));
});

// --- login with a code (RFC 8628) ------------------------------------------------------------------

const DEVICE_CODE = 'Zk3' + 'q'.repeat(40);
const ACTIVATE = 'https://api.m0id.com/activate';
const START = { device_code: DEVICE_CODE, user_code: '3855-3262', verification_uri: ACTIVATE, expires_in: 600, interval: 5, warning: 'Open the activation page yourself and type this code there. Never approve a code someone else sent you.' };
const pollError = (reason, extra = {}) => fakeResponse(400, JSON.stringify({ error: { status: 400, reason, message: reason, ...extra } }));
const POLL_OK = { ok: true, key: KEY, key_id: '3f2a9c41-0000-4000-8000-000000000001', token_type: 'line_key', line_id: '3f2a9c41-0000-4000-8000-000000000002', tenant_id: '3f2a9c41-0000-4000-8000-000000000003', warning: 'The key is shown only once. Save it now.' };

/**
 * The hub's device endpoints in front of hub(): start answers START (or `start`), each poll takes the next answer from
 * `polls`. Every other path goes to hub(), so a key that arrives works for the balance right after.
 */
function deviceHub({ start = START, polls = [], ...rest } = {}) {
  const h = hub(rest);
  const answers = [...polls];
  const calls = h.calls;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/auth/device/start' || u.pathname === '/v1/auth/device/poll') {
      calls.push({ url, host: u.host, path: u.pathname, method: init.method, headers: init.headers || {}, redirect: init.redirect, body: init.body });
      if (u.pathname.endsWith('/start')) return typeof start === 'function' ? start() : fakeResponse(200, JSON.stringify(start));
      assert.deepEqual(JSON.parse(init.body), { device_code: DEVICE_CODE }, 'the poll carries the device code');
      const next = answers.shift();
      if (!next) throw new Error('polled more often than the test expected');
      return typeof next === 'function' ? next() : next;
    }
    return h.fetchImpl(url, init);
  };
  return { fetchImpl, calls, left: () => answers.length };
}

test('login with a code: start, three lines, pending -> slow_down (+5 s) -> the key, saved owner-only and never printed', async (t) => {
  const { home, env } = tempHome(t);
  const h = deviceHub({ polls: [pollError('authorization_pending'), pollError('slow_down', { interval: 10 }), pollError('authorization_pending'), fakeResponse(200, JSON.stringify(POLL_OK))] });
  const r = await run(['login'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.deepEqual(r.out.slice(0, 3), [
    `Open ${ACTIVATE} and sign in.`,
    'Type this code there: 3855-3262',
    START.warning,
  ]);
  assert.equal(r.out[3], `Signed in: line key (lk), saved in ${keyFile(envPaths(env))}.`);
  assert.match(r.out[4], /^Next: npx use-moid/);
  assert.deepEqual(r.waits, [5000, 5000, 10000, 10000], 'the first wait is the interval; slow_down adds 5 s for every later poll');
  assert.equal(h.left(), 0);

  const doc = JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8'));
  assert.equal(doc.key, KEY);
  assert.equal(doc.saved_at, NOW.toISOString());
  if (process.platform !== 'win32') assert.equal(statSync(join(home, '.moid', 'config.json')).mode & 0o777, 0o600, 'readable by its owner only');
  assert.deepEqual(readdirSync(join(home, '.moid')).filter((f) => f.endsWith('.tmp')), [], 'the file is written in one step');

  const printed = r.all().join('\n');
  assert.ok(!printed.includes(KEY), 'the key is never printed');
  assert.ok(!printed.includes(DEVICE_CODE), 'the device code is never printed');
  assert.ok(!r.opened[0]?.includes('3855'), 'the code is not in the address the browser gets');
  assert.deepEqual(r.opened, [ACTIVATE]);

  const start = h.calls.find((c) => c.path === '/v1/auth/device/start');
  assert.equal(start.method, 'POST');
  assert.equal(start.body, '{}');
  assert.equal(start.redirect, 'manual');
  assert.match(start.headers['user-agent'], new RegExp(`^moid/${VERSION.replace(/\./g, '\\.')} `));
  assert.equal(start.headers.authorization, undefined, 'no key goes to the device endpoints');
  assert.ok(h.calls.filter((c) => c.path === '/v1/auth/device/poll').every((c) => c.method === 'POST' && c.redirect === 'manual'));
});

test('login with a code: slow_down without an interval still adds 5 s; a 429 slows down too; the interval never passes 120 s', async (t) => {
  const { env } = tempHome(t);
  const h = deviceHub({ start: { ...START, interval: 118 }, polls: [pollError('slow_down'), fakeResponse(429, JSON.stringify({ error: { status: 429, reason: 'device_poll_rate_ip' } })), fakeResponse(200, JSON.stringify(POLL_OK))] });
  const r = await run(['login', '--no-browser'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.deepEqual(r.waits, [118000, 120000, 120000]);
  assert.deepEqual(r.opened, [], '--no-browser opens nothing');
});

test('login with a code: expired, denied, used, or unknown code ends with exit 1 and saves nothing', async (t) => {
  for (const [reason, re] of [['expired_token', /code expired/], ['access_denied', /denied on the activation page/], ['device_code_used', /already used/], ['device_code_not_found', /does not know this code/]]) {
    const { home, env } = tempHome(t);
    const h = deviceHub({ polls: [pollError('authorization_pending'), pollError(reason)] });
    const r = await run(['login'], { env, fetch: h.fetchImpl });
    assert.equal(r.code, 1, reason);
    assert.match(r.err.join('\n'), re, reason);
    assert.equal(existsSync(join(home, '.moid', 'config.json')), false, `${reason}: nothing saved`);
    assert.ok(!r.all().join('\n').includes(DEVICE_CODE));
  }
});

test('login with a code: when nobody approves, it stops at expires_in on its own clock', async (t) => {
  const { home, env } = tempHome(t);
  const polls = Array.from({ length: 100 }, () => pollError('authorization_pending'));
  const h = deviceHub({ start: { ...START, expires_in: 30 }, polls });
  const r = await run(['login'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 1);
  assert.match(r.err.join('\n'), /the code expired before it was approved/);
  assert.equal(r.waits.reduce((a, b) => a + b, 0), 30000, 'waited exactly the lifetime of the code');
  assert.equal(100 - h.left(), 5, 'polled every 5 s until the code ran out');
  assert.equal(existsSync(join(home, '.moid', 'config.json')), false);
});

test('login with a code: a hiccup while polling is waited out; a redirect, a root key or a strange start ends it', async (t) => {
  const { env } = tempHome(t);
  const shaky = deviceHub({ polls: [() => { throw networkFail(); }, fakeResponse(502, 'bad gateway', 'text/html'), fakeResponse(200, JSON.stringify(POLL_OK))] });
  const ok = await run(['login'], { env, fetch: shaky.fetchImpl });
  assert.equal(ok.code, 0, ok.all().join('\n'));
  assert.equal(ok.err.filter((l) => /still waiting/.test(l)).length, 1, 'said once, not on every poll');

  const moved = deviceHub({ polls: [fakeResponse(302, '', 'text/html', { location: 'https://elsewhere.example/' })] });
  assert.equal((await run(['login'], { env: tempHome(t).env, fetch: moved.fetchImpl })).code, 1);

  const root = deviceHub({ polls: [fakeResponse(200, JSON.stringify({ ...POLL_OK, key: ROOT_KEY }))] });
  const rootRun = await run(['login'], { env: tempHome(t).env, fetch: root.fetchImpl });
  assert.equal(rootRun.code, 1);
  assert.match(rootRun.err.join('\n'), /sent root key \(sk\) instead of a line key/);
  assert.ok(!rootRun.all().join('\n').includes(ROOT_KEY), 'a refused key is not printed either');

  for (const start of [{ ...START, verification_uri: 'javascript:alert(1)' }, { ...START, verification_uri: `${ACTIVATE}?user_code=3855-3262` }, { ...START, user_code: '\u001b[2J' }, { ...START, device_code: '' }]) {
    const h = deviceHub({ start });
    const r = await run(['login'], { env: tempHome(t).env, fetch: h.fetchImpl });
    assert.equal(r.code, 1, JSON.stringify(start));
    assert.match(r.err.join('\n'), /answered in a shape moid does not know yet/);
    assert.deepEqual(r.opened, []);
  }
  const missing = deviceHub({ start: () => fakeResponse(404, JSON.stringify({ error: { status: 404, reason: 'not_found' } })) });
  const nf = await run(['login'], { env: tempHome(t).env, fetch: missing.fetchImpl });
  assert.equal(nf.code, 1);
  assert.match(nf.err.join('\n'), /login could not start: HTTP 404 not_found/);
});

test('login with a code: the hub text is printed as plain ASCII; without a warning moid says its own', async (t) => {
  const h = deviceHub({ start: { ...START, warning: 'Never approve\u001b[31m a code\u202e you did not ask for.' }, polls: [fakeResponse(200, JSON.stringify(POLL_OK))] });
  const r = await run(['login'], { env: tempHome(t).env, fetch: h.fetchImpl });
  assert.equal(r.out[2], 'Never approve[31m a code you did not ask for.');
  const quiet = deviceHub({ start: { ...START, warning: undefined }, polls: [fakeResponse(200, JSON.stringify(POLL_OK))] });
  assert.equal((await run(['login'], { env: tempHome(t).env, fetch: quiet.fetchImpl })).out[2], DEVICE_WARNING);
});

test('npx use-moid without a key: logs in with a code, then wires the clients and shows the balance, never printing the key', async (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const h = deviceHub({ polls: [pollError('authorization_pending'), fakeResponse(200, JSON.stringify(POLL_OK))] });
  const r = await run([], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.equal(r.out[0], ABOUT);
  assert.equal(r.out[1], `Open ${ACTIVATE} and sign in.`);
  assert.ok(r.out.includes(`Signed in: line key (lk), saved in ${keyFile(envPaths(env))}.`));
  assert.ok(r.out.includes(`[written] Cursor - ${join(home, '.cursor', 'mcp.json')}`));
  assert.ok(r.out.includes('Balance: $12.345678 available, $0.01 held while calls run.'));
  assert.deepEqual(h.calls.filter((c) => c.headers.authorization).map((c) => c.host + c.path), ['api.m0id.com/v1/balance'], 'the new key goes only to the balance');
  assert.equal(JSON.parse(readFileSync(join(home, '.moid', 'config.json'), 'utf8')).key, KEY);
  assert.ok(!r.all().join('\n').includes(KEY));
  assert.ok(!readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8').includes(KEY), 'Cursor gets the reference, not the key');
});

test('login with a code goes to MOID_API_URL when it is set', async (t) => {
  const { env } = tempHome(t);
  const h = deviceHub({ serve: ['api.mot3r.com', 'mcp.mot3r.com'], start: { ...START, verification_uri: 'https://api.mot3r.com/activate' }, polls: [fakeResponse(200, JSON.stringify(POLL_OK))] });
  const r = await run(['login'], { env: { ...env, [API_ENV]: FALLBACK_API }, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.deepEqual([...new Set(h.calls.map((c) => c.host))], ['api.mot3r.com']);
});

test('browserSafeUrl and openBrowser: https only, nothing a shell could read, the launcher gets one argument and no shell', () => {
  assert.equal(browserSafeUrl(ACTIVATE), ACTIVATE);
  assert.equal(browserSafeUrl('http://127.0.0.1:8787/activate'), 'http://127.0.0.1:8787/activate');
  for (const bad of ['http://api.m0id.com/activate', 'https://a.example/activate?user_code=X', 'https://a.example/x#y', 'https://u:p@a.example/', 'https://a.example/a&calc', 'https://a.example/"x', 'file:///etc/passwd', 'not a url', undefined]) {
    assert.equal(browserSafeUrl(bad), null, String(bad));
  }
  const seen = [];
  const spawnImpl = (cmd, args, opts) => (seen.push({ cmd, args, opts }), { on() {}, unref() {} });
  assert.equal(openBrowser(ACTIVATE, { plat: 'win32', spawnImpl }), true);
  assert.equal(openBrowser(ACTIVATE, { plat: 'darwin', spawnImpl }), true);
  assert.equal(openBrowser(ACTIVATE, { plat: 'linux', spawnImpl }), true);
  assert.deepEqual(seen.map((s) => [s.cmd, ...s.args]), [['rundll32.exe', 'url.dll,FileProtocolHandler', ACTIVATE], ['open', ACTIVATE], ['xdg-open', ACTIVATE]]);
  assert.ok(seen.every((s) => !s.opts.shell), 'no shell');
  assert.equal(openBrowser('https://a.example/a&calc', { plat: 'win32', spawnImpl }), false);
  assert.equal(seen.length, 3, 'an unsafe address starts nothing');
  assert.equal(openBrowser(ACTIVATE, { plat: 'linux', spawnImpl: () => { throw new Error('ENOENT'); } }), false, 'no launcher is not an error');
});

test('apiPost: a JSON body, never a redirect, the hub error kept for its extra fields', async () => {
  let seen;
  const r = await apiPost({ base: DEFAULT_API, path: '/v1/auth/device/poll', body: { device_code: 'x' }, fetchImpl: async (url, init) => ((seen = init), pollError('slow_down', { interval: 10 })) });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.body, '{"device_code":"x"}');
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.redirect, 'manual');
  assert.deepEqual([r.kind, r.status, r.reason, r.error.interval], ['http', 400, 'slow_down', 10]);
});

// --- arguments ----------------------------------------------------------------------------------

test('parseArgs: every command, the = form, hosts as a list; an unknown option or a missing value is refused', () => {
  assert.deepEqual(parseArgs([]), { _: [] });
  assert.deepEqual(parseArgs(['login', KEY]), { _: ['login', KEY] });
  assert.deepEqual(parseArgs(['install', '--host', 'cursor, vscode', '--url=https://x/mcp', '--dry-run']), { _: ['install'], hosts: ['cursor', 'vscode'], url: 'https://x/mcp', dryRun: true });
  assert.deepEqual(parseArgs(['--host=cursor', 'install']), { _: ['install'], hosts: ['cursor'] });
  assert.deepEqual(parseArgs(['usage', '--from', '2026-11-01', '--to=2026-11-30', '--group-by', 'day']), { _: ['usage'], from: '2026-11-01', to: '2026-11-30', groupBy: 'day' });
  assert.deepEqual(parseArgs(['mcp', '--url', 'https://x/mcp']), { _: ['mcp'], url: 'https://x/mcp' });
  assert.deepEqual(parseArgs(['--version']), { _: [], version: true });
  assert.deepEqual(parseArgs(['-v']), { _: [], version: true });
  assert.deepEqual(parseArgs(['-h']), { _: [], help: true });
  assert.deepEqual(parseArgs(['login', '--no-browser']), { _: ['login'], noBrowser: true });
  assert.throws(() => parseArgs(['usage', '--frm', '2026-11-01']), /unknown option --frm/);
  assert.deepEqual(parseArgs(['balance', '--json']), { _: ['balance'], json: true });
  assert.deepEqual(parseArgs(['mom', 'search', '"q"', '--top-k', '5']), { _: ['mom', 'search', '"q"'], topK: 5 });
  assert.throws(() => parseArgs(['mom', 'search', 'q', '--top-k', '40']), /--top-k must be a whole number/);
  assert.throws(() => parseArgs(['install', '--url']), /--url needs a value/);
  assert.throws(() => parseArgs(['install', '--url', '--dry-run']), /--url needs a value/);
});

// --- config generation --------------------------------------------------------------------------

test('mergeJson keeps other servers and refuses broken files', () => {
  const before = JSON.stringify({ mcpServers: { other: { url: 'https://x' } }, theme: 'dark' });
  const after = JSON.parse(mergeJson(before, ['mcpServers', SERVER_NAME], { url: DEFAULT_MCP }));
  assert.deepEqual(after.mcpServers.other, { url: 'https://x' });
  assert.equal(after.mcpServers.moid.url, DEFAULT_MCP);
  assert.equal(after.theme, 'dark');
  assert.throws(() => mergeJson('{ not json', ['a'], 1), /left untouched/);
  assert.throws(() => mergeJson('[]', ['a'], 1), /not a JSON object/);
});

test('mergeVscode adds the key input once, never twice', () => {
  const entry = HOSTS.vscode.entry(DEFAULT_MCP);
  const once = mergeVscode('', 'moid', entry);
  const twice = JSON.parse(mergeVscode(once, 'moid', entry));
  assert.equal(twice.inputs.filter((i) => i.id === 'moid-key').length, 1);
  assert.deepEqual(twice.inputs[0], { type: 'promptString', id: 'moid-key', description: 'm0id key (mot_...)', password: true });
  assert.equal(twice.servers.moid.headers.Authorization, 'Bearer ${input:moid-key}');
  assert.equal(VSCODE_INPUT.id, 'moid-key');
});

test('rendered configs: the endpoint, a reference to MOID_KEY, never a key', () => {
  const code = renderHost('claude-code');
  assert.ok(code.startsWith(`claude mcp add --transport http --scope user moid ${DEFAULT_MCP} --header `), code);
  assert.ok(code.endsWith(`--header 'Authorization: Bearer \${MOID_KEY}'`), code);
  const cursor = JSON.parse(renderHost('cursor'));
  assert.deepEqual(cursor, { mcpServers: { moid: { url: DEFAULT_MCP, headers: { Authorization: 'Bearer ${env:MOID_KEY}' } } } });
  const vscode = JSON.parse(renderHost('vscode'));
  assert.equal(vscode.servers.moid.type, 'http');
  assert.equal(vscode.servers.moid.url, DEFAULT_MCP);
  assert.equal(vscode.servers.moid.headers.Authorization, 'Bearer ${input:moid-key}');
  const desktop = JSON.parse(renderHost('claude-desktop'));
  assert.deepEqual(desktop.mcpServers.moid.args, [join(envPaths().moidHome, 'moid.mjs'), 'mcp', '--serve']);
  assert.equal(desktop.mcpServers.moid.command, 'node');
  assert.equal(desktop.mcpServers.moid.env.MOID_MCP_URL, DEFAULT_MCP, 'the entry pins the address it was installed with');
  for (const id of Object.keys(HOSTS)) {
    const text = renderHost(id);
    assert.ok(text.includes(DEFAULT_MCP) || id === 'claude-desktop', `${id} has the endpoint`);
    assert.ok(!/mot_[a-z]{2}_live_[0-9a-f]{8}/.test(text), `${id} carries no live key`);
  }
  const custom = JSON.parse(renderHost('cursor', { url: FALLBACK_MCP }));
  assert.equal(custom.mcpServers.moid.url, FALLBACK_MCP);
  assert.throws(() => renderHost('nope'), /unknown client/);
});

test('detectHosts finds only what is there', (t) => {
  const { home, env } = tempHome(t);
  assert.deepEqual(detectHosts(env), []);
  mkdirSync(join(home, '.cursor'));
  assert.deepEqual(detectHosts(env), ['cursor']);
});

test('Claude Desktop from the Microsoft Store: the config under %LOCALAPPDATA%\\Packages is used when it is the one that exists', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const { home, env } = tempHome(t);
  const storeClaude = join(home, 'AppData', 'Local', 'Packages', 'Claude_ABC123', 'LocalCache', 'Roaming', 'Claude');
  mkdirSync(storeClaude, { recursive: true });
  assert.deepEqual(detectHosts(env), ['claude-desktop']);
  const rows = install({ hosts: ['claude-desktop'], env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  const storeCfg = join(storeClaude, 'claude_desktop_config.json');
  assert.equal(rows[0].file, storeCfg);
  assert.ok(existsSync(storeCfg), 'the Store copy is written');
  assert.ok(!existsSync(join(home, 'AppData', 'Roaming', 'Claude')), 'the Roaming copy is not invented');

  // The normal path wins when both exist: the Store copy is a fallback, not a second entry.
  mkdirSync(join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
  assert.deepEqual(HOSTS['claude-desktop'].files(envPaths(env)), [join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')]);
});

test('VS Code Insiders is a client of its own', (t) => {
  const { home, env } = tempHome(t);
  assert.ok(!detectHosts(env).includes('vscode-insiders'));
  const file = HOSTS['vscode-insiders'].files(envPaths(env))[0];
  assert.match(file, /Code - Insiders/);
  mkdirSync(join(file, '..'), { recursive: true });
  assert.deepEqual(detectHosts(env), ['vscode-insiders']);
  const rows = install({ hosts: ['vscode-insiders'], env });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(doc.servers.moid.type, 'http');
  assert.equal(doc.servers.moid.url, DEFAULT_MCP);
  assert.equal(doc.inputs.length, 1);
  assert.equal(JSON.parse(renderHost('vscode-insiders')).inputs[0].id, VSCODE_INPUT.id, 'it shares the one key input with VS Code');
});

// --- install ------------------------------------------------------------------------------------

test('install --dry-run writes nothing and never shows the key', (t) => {
  const { home, env } = tempHome(t);
  const rows = install({ hosts: ['cursor', 'vscode', 'claude-desktop', 'claude-code'], env: { ...env, [KEY_ENV]: KEY }, dryRun: true });
  assert.equal(rows.length, 4);
  for (const r of rows) {
    assert.equal(r.status, 'dry-run');
    assert.ok(!JSON.stringify(r).includes(KEY), `${r.host} report has no key`);
  }
  assert.ok(JSON.stringify(rows).includes(KEY_HIDDEN), 'the dry run shows a placeholder in place of the key');
  assert.ok(!existsSync(join(home, '.cursor')));
  assert.ok(!existsSync(join(home, '.moid')));
});

test('install writes Cursor and Claude Desktop, backs up the old file, keeps other servers, copies the bridge', (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const cursorFile = join(home, '.cursor', 'mcp.json');
  writeFileSync(cursorFile, JSON.stringify({ mcpServers: { other: { url: 'https://x' } } }));
  const rows = install({ hosts: ['cursor', 'claude-desktop'], env: { ...env, [KEY_ENV]: KEY } });
  assert.ok(rows.every((r) => r.status === 'written'), JSON.stringify(rows));
  const cursor = JSON.parse(readFileSync(cursorFile, 'utf8'));
  assert.equal(cursor.mcpServers.moid.url, DEFAULT_MCP);
  assert.equal(cursor.mcpServers.moid.headers.Authorization, 'Bearer ${env:MOID_KEY}');
  assert.ok(cursor.mcpServers.other);
  assert.equal(readdirSync(join(home, '.cursor')).filter((f) => f.includes('.moid-backup-')).length, 1);
  const desktop = rows.find((r) => r.host === 'claude-desktop');
  const cfg = JSON.parse(readFileSync(desktop.file, 'utf8'));
  assert.equal(cfg.mcpServers.moid.command, process.execPath);
  assert.deepEqual(cfg.mcpServers.moid.args, [join(home, '.moid', 'moid.mjs'), 'mcp', '--serve']);
  assert.deepEqual(cfg.mcpServers.moid.env, { MOID_KEY: KEY, MOID_MCP_URL: DEFAULT_MCP });
  assert.ok(existsSync(join(home, '.moid', 'moid.mjs')), 'bridge copied for Claude Desktop');
  assert.match(desktop.detail, /The key is stored in this file \(env block\)\./);
  assert.ok(!desktop.detail.includes(KEY));

  // Again: the files would not change, so nothing is written and no second backup appears.
  const again = install({ hosts: ['cursor', 'claude-desktop'], env: { ...env, [KEY_ENV]: KEY } });
  assert.ok(again.every((r) => r.status === 'unchanged'), JSON.stringify(again));
  assert.equal(readdirSync(join(home, '.cursor')).filter((f) => f.includes('.moid-backup-')).length, 1);
});

test('install without a key: Cursor and VS Code get the reference, Claude Desktop gets no key in its env block', (t) => {
  const { home, env } = tempHome(t);
  const rows = install({ hosts: ['cursor', 'vscode', 'claude-desktop'], env });
  assert.ok(rows.every((r) => r.status === 'written'), JSON.stringify(rows));
  const text = JSON.stringify(rows);
  assert.ok(!existsSync(join(home, '.moid', 'config.json')));
  const desktop = JSON.parse(readFileSync(rows.find((r) => r.host === 'claude-desktop').file, 'utf8'));
  assert.deepEqual(desktop.mcpServers.moid.env, { MOID_MCP_URL: DEFAULT_MCP });
  assert.match(rows.find((r) => r.host === 'claude-desktop').detail, /No key was set and none is saved/);
  const vscode = JSON.parse(readFileSync(rows.find((r) => r.host === 'vscode').file, 'utf8'));
  assert.equal(vscode.inputs.length, 1);
  // A saved key is used by the command and the bridge, so it is written for Claude Desktop as well.
  saveKey(envPaths(env), TEST_KEY, NOW);
  const withSaved = install({ hosts: ['claude-desktop'], env });
  assert.equal(withSaved[0].status, 'written');
  assert.equal(JSON.parse(readFileSync(withSaved[0].file, 'utf8')).mcpServers.moid.env.MOID_KEY, TEST_KEY);
  assert.ok(!withSaved[0].detail.includes(TEST_KEY));
});

test('install leaves a broken config untouched and reports it', (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{ broken');
  const [row] = install({ hosts: ['cursor'], env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(row.status, 'error');
  assert.equal(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'), '{ broken');
  assert.ok(!row.detail.includes(KEY), 'the paste-by-hand text has no key either');
});

test('install writes the address it is given and refuses one that is not https', (t) => {
  const { home, env } = tempHome(t);
  const rows = install({ hosts: ['cursor', 'claude-desktop'], url: FALLBACK_MCP, env });
  assert.ok(rows.every((r) => r.status === 'written'), JSON.stringify(rows));
  assert.equal(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.moid.url, FALLBACK_MCP);
  assert.equal(JSON.parse(readFileSync(rows[1].file, 'utf8')).mcpServers.moid.env.MOID_MCP_URL, FALLBACK_MCP);
  const before = readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8');
  assert.throws(() => install({ hosts: ['cursor'], url: 'http://example.com/mcp', env }), UsageError);
  assert.equal(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'), before);
  const unknown = install({ hosts: ['nope'], env });
  assert.equal(unknown[0].status, 'error');
  assert.match(unknown[0].detail, /unknown client/);
});

test('Claude Code goes through `claude mcp add` with the key as a reference', async (t) => {
  const { env } = tempHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'moid-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
  writeFileSync(bin, '');
  const calls = [];
  const rows = install({ hosts: ['claude-code'], env: { ...env, PATH: dir, PATHEXT: '.EXE', [KEY_ENV]: KEY }, run: (b, args) => (calls.push(args), { ok: true, out: '' }) });
  assert.equal(rows[0].status, 'written');
  assert.deepEqual(
    calls.map((c) => [c[1], c[6] ?? c[4]]),
    [
      ['remove', 'moid-new'], // a stale temporary entry from an interrupted run is cleared first
      ['add', 'moid-new'], // the new entry is added under a temporary name...
      ['remove', 'moid'], // ...the old entry is removed only after that worked...
      ['add', 'moid'], // ...the real entry is written...
      ['remove', 'moid-new'], // ...and the temporary one is cleaned up
    ],
  );
  const add = calls.filter((a) => a[1] === 'add').at(-1);
  assert.deepEqual(add.slice(0, 7), ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'moid']);
  assert.equal(add[7], DEFAULT_MCP);
  assert.ok(add.includes('Authorization: Bearer ${MOID_KEY}'));
  assert.ok(calls.every((a) => !a.join(' ').includes(KEY)));
});

test('Claude Code: when add fails, the old entry is left alone (remove comes only after add worked)', async (t) => {
  const { env } = tempHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'moid-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
  writeFileSync(bin, '');
  const calls = [];
  const rows = install({
    hosts: ['claude-code'],
    env: { ...env, PATH: dir, PATHEXT: '.EXE', [KEY_ENV]: KEY },
    run: (b, args) => (calls.push(args), args[1] === 'add' && args[6] === 'moid-new' ? { ok: false, out: 'boom' } : { ok: true, out: '' }),
  });
  assert.equal(rows[0].status, 'error');
  assert.match(rows[0].detail, /claude mcp add failed: boom/);
  assert.ok(!calls.some((c) => c[1] === 'remove' && c[4] === SERVER_NAME), 'the old entry was not removed');
  assert.deepEqual(
    calls.map((c) => [c[1], c[6] ?? c[4]]),
    [
      ['remove', 'moid-new'],
      ['add', 'moid-new'],
    ],
  );
});

test('Claude Code: when the final add fails after the old entry is gone, the working temporary entry is kept', async (t) => {
  const { env } = tempHome(t);
  const dir = mkdtempSync(join(tmpdir(), 'moid-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude');
  writeFileSync(bin, '');
  const calls = [];
  const rows = install({
    hosts: ['claude-code'],
    env: { ...env, PATH: dir, PATHEXT: '.EXE', [KEY_ENV]: KEY },
    run: (b, args) => (calls.push(args), args[1] === 'add' && args[6] === SERVER_NAME ? { ok: false, out: 'boom' } : { ok: true, out: '' }),
  });
  assert.equal(rows[0].status, 'error');
  assert.match(rows[0].detail, /claude mcp add failed: boom/);
  assert.match(rows[0].detail, /moid-new/, 'the report names the entry that stays');
  assert.deepEqual(
    calls.map((c) => [c[1], c[6] ?? c[4]]),
    [
      ['remove', 'moid-new'],
      ['add', 'moid-new'],
      ['remove', 'moid'],
      ['add', 'moid'],
    ],
    'the temporary entry is not removed when it is the only one left',
  );
});

test('installShim copies this file next to the key file', (t) => {
  const { home, env } = tempHome(t);
  const self = join(home, 'self.mjs');
  writeFileSync(self, '// me\n');
  const target = installShim(envPaths(env), self);
  assert.equal(target, join(home, '.moid', 'moid.mjs'));
  assert.equal(readFileSync(target, 'utf8'), '// me\n');
  installShim(envPaths(env), target);
  assert.equal(readFileSync(target, 'utf8'), '// me\n');
});

test('install replaces a config in one step (tmp + rename), never rewriting it in place; the Claude Desktop file and its backup are owner-only', (t) => {
  const { home, env } = tempHome(t);
  const cfg = HOSTS['claude-desktop'].files(envPaths(env))[0];
  const claudeDir = join(cfg, '..');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { url: 'https://x' } } }));
  const inoBefore = statSync(cfg).ino;
  const rows = install({ hosts: ['claude-desktop'], env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  assert.notEqual(statSync(cfg).ino, inoBefore, 'the file was replaced by a rename, not rewritten in place');
  assert.ok(!readdirSync(claudeDir).some((f) => f.endsWith('.tmp')), 'no temporary file is left behind');
  assert.ok(rows[0].backup, 'the old file was backed up');
  if (process.platform !== 'win32') {
    assert.equal(statSync(cfg).mode & 0o777, 0o600, 'the Claude Desktop config, which carries the key, is readable by its owner only');
    assert.equal(statSync(rows[0].backup).mode & 0o777, 0o600, 'its backup is readable by its owner only too');
    assert.equal(statSync(join(home, '.moid')).mode & 0o777, 0o700, '~/.moid is readable by its owner only');
  }
  const doc = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(doc.mcpServers.other.url, 'https://x', 'other servers are kept');
  assert.equal(doc.mcpServers.moid.env.MOID_KEY, KEY);
});

// --- bin ----------------------------------------------------------------------------------------

test('a path through a junction or a symlink runs the command (the shape npm .bin gives it on Linux and macOS)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'moid-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = mkdtempSync(join(tmpdir(), 'moid-real-'));
  t.after(() => rmSync(real, { recursive: true, force: true }));
  writeFileSync(join(real, 'moid.mjs'), readFileSync(new URL('../moid.mjs', import.meta.url)));
  const link = join(dir, 'bin');
  symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  const r = spawnSync(process.execPath, [join(link, 'moid.mjs'), '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.status} ${r.stdout} ${r.stderr}`);
  assert.equal(r.stdout.trim(), VERSION, 'the command runs through the link and prints the version');
});

test('package.json points the moid bin at bin/moid.mjs, and that file runs the command', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.bin?.moid, './bin/moid.mjs');
  assert.ok(pkg.files.includes('bin'), 'the bin directory ships in the package');
  const bin = fileURLToPath(new URL('../bin/moid.mjs', import.meta.url));
  assert.ok(readFileSync(bin, 'utf8').startsWith('#!'), 'the bin file has a shebang');
  const r = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.status} ${r.stdout} ${r.stderr}`);
  assert.equal(r.stdout.trim(), VERSION);
  const wrong = spawnSync(process.execPath, [bin, 'no-such-command'], { encoding: 'utf8' });
  assert.equal(wrong.status, 2, 'the bin passes on the exit status of the command');
});

// --- bridge -------------------------------------------------------------------------------------

test('parseSse returns each event payload', () => {
  assert.deepEqual(parseSse('event: message\ndata: {"a":1}\n\ndata: {"b":2}\n\n'), ['{"a":1}', '{"b":2}']);
});

test('runShim forwards stdin to the gate with the bearer key, no redirect, and writes JSON and SSE answers', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const msg = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, redirect: init.redirect, msg });
    if (msg.method === 'initialize') return fakeResponse(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }), 'application/json', { 'mcp-session-id': 'sess-9' });
    if (msg.method === 'notifications/initialized') return fakeResponse(202, '');
    return fakeResponse(200, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })}\n\n`, 'text/event-stream');
  };
  const out = sink();
  const input = Readable.from([
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    'not json\n',
  ]);
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input, output: out.stream, errors: sink().stream, fetchImpl });
  const lines = out.lines().map((l) => JSON.parse(l));
  assert.equal(lines.find((l) => l.id === 1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(lines.find((l) => l.id === 2).result, { tools: [] });
  assert.equal(lines.find((l) => l.error?.code === -32700).id, null);
  assert.equal(lines.length, 3, 'a notification gets no answer');
  assert.ok(seen.every((s) => s.headers.authorization === `Bearer ${KEY}`));
  assert.ok(seen.every((s) => s.redirect === 'manual' && s.url === DEFAULT_MCP));
  assert.equal(seen.find((s) => s.msg.id === 2).headers['mcp-protocol-version'], '2025-06-18');
  assert.equal(seen.find((s) => s.msg.id === 2).headers['mcp-session-id'], 'sess-9');
});

test('runShim answers a JSON-RPC error when the gate is unreachable or not JSON; the hint names mot3r.com only for the default address', async () => {
  const line = '{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n';
  const a = sink();
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line]), output: a.stream, errors: sink().stream, fetchImpl: async () => { throw networkFail(); } });
  const err = JSON.parse(a.lines()[0]).error;
  assert.equal(err.code, -32000);
  assert.match(err.message, /m0id endpoint unreachable: fetch failed \(ENOTFOUND\)/);
  assert.match(err.message, /MOID_MCP_URL=https:\/\/mcp\.mot3r\.com\/mcp/);
  const b = sink();
  await runShim({ url: FALLBACK_MCP, env: {}, key: KEY, input: Readable.from([line]), output: b.stream, errors: sink().stream, fetchImpl: async () => { throw networkFail(); } });
  assert.ok(!JSON.parse(b.lines()[0]).error.message.includes('mot3r.com'), 'the caller chose that address: no hint');
  const c = sink();
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line, '{"jsonrpc":"2.0","id":8,"method":"tools/list"}\n']), output: c.stream, errors: sink().stream, fetchImpl: async () => fakeResponse(502, '<html>bad gateway</html>', 'text/html') });
  const lines = c.lines().map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.id, l.error.code]), [[7, -32000], [8, -32000]]);
  assert.match(lines[0].error.message, /answered HTTP 502/);
  const d = sink();
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line]), output: d.stream, errors: sink().stream, fetchImpl: async () => fakeResponse(302, '', 'text/html', { location: 'https://elsewhere.example/' }) });
  assert.match(JSON.parse(d.lines()[0]).error.message, /HTTP 302 \(a redirect\): moid does not follow a redirect while carrying the key/);
});

test('runShim without a key warns and sends no authorization header; the saved key is used when the variable is absent', async (t) => {
  const { env } = tempHome(t);
  const err = sink();
  let last;
  const answer = async (_u, init) => ((last = init), fakeResponse(200, '{"jsonrpc":"2.0","id":1,"result":{}}'));
  await runShim({ url: DEFAULT_MCP, env, input: Readable.from(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n']), output: sink().stream, errors: err.stream, fetchImpl: answer });
  assert.equal(last.headers.authorization, undefined);
  assert.equal(last.redirect, 'follow');
  assert.match(err.lines().join('\n'), /no key \(MOID_KEY or ~\/\.moid\/config\.json\)/);
  saveKey(envPaths(env), TEST_KEY, NOW);
  await runShim({ url: DEFAULT_MCP, env, input: Readable.from(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n']), output: sink().stream, errors: err.stream, fetchImpl: answer });
  assert.equal(last.headers.authorization, `Bearer ${TEST_KEY}`);
  assert.equal(last.redirect, 'manual');
});

test('the bridge answers the client when the gate breaks mid-answer, wraps a JSON body that is not a JSON-RPC answer, and sends every call with a timeout', async () => {
  const line = '{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n';
  // The gate answered and the connection broke while the body was coming: the client gets an error, not silence.
  const a = sink();
  const broken = {
    status: 200,
    headers: { get: (k) => (k === 'content-type' ? 'application/json' : null) },
    text: async () => {
      throw Object.assign(new Error('aborted'), { cause: { code: 'ECONNRESET' } });
    },
  };
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line]), output: a.stream, errors: sink().stream, fetchImpl: async () => broken });
  const broke = JSON.parse(a.lines()[0]);
  assert.deepEqual([broke.jsonrpc, broke.id, broke.error.code], ['2.0', 7, -32000]);
  assert.match(broke.error.message, /broke mid-answer: aborted \(ECONNRESET\)/);

  // HTTP 401 whose body is JSON but not a JSON-RPC answer: wrapped in an error that carries the request id.
  const b = sink();
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line]), output: b.stream, errors: sink().stream, fetchImpl: async () => fakeResponse(401, '{"error":{"message":"unauthorized"}}', 'application/json') });
  const wrapped = JSON.parse(b.lines()[0]);
  assert.deepEqual([wrapped.jsonrpc, wrapped.id, wrapped.error.code], ['2.0', 7, -32000]);
  assert.match(wrapped.error.message, /answered HTTP 401/);
  assert.equal(wrapped.error.data.status, 401);

  // Every call the bridge forwards carries a timeout signal, like apiGet.
  const c = sink();
  let signal;
  await runShim({ url: DEFAULT_MCP, env: {}, key: KEY, input: Readable.from([line]), output: c.stream, errors: sink().stream, fetchImpl: async (_u, init) => ((signal = init.signal), fakeResponse(200, '{"jsonrpc":"2.0","id":7,"result":{}}')) });
  assert.ok(signal instanceof AbortSignal, 'the forwarded call has a timeout signal');
});

// --- HTTP ---------------------------------------------------------------------------------------

test('apiGet: the key travels only when asked and never through a redirect; network, HTTP and shape failures are told apart', async () => {
  let seen;
  const ok = async (url, init) => ((seen = { url, init }), fakeResponse(200, '{"a":1}'));
  assert.deepEqual(await apiGet({ base: DEFAULT_API, path: '/v1/pricing', fetchImpl: ok }), { ok: true, status: 200, url: DEFAULT_API + '/v1/pricing', json: { a: 1 } });
  assert.equal(seen.init.method, 'GET');
  assert.equal(seen.init.headers.authorization, undefined);
  assert.equal(seen.init.redirect, 'follow');
  await apiGet({ base: DEFAULT_API + '/', path: '/v1/balance', key: KEY, fetchImpl: ok });
  assert.equal(seen.url, DEFAULT_API + '/v1/balance');
  assert.equal(seen.init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(seen.init.redirect, 'manual');

  const net = await apiGet({ base: DEFAULT_API, path: '/v1/balance', key: KEY, fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.equal(net.ok, false);
  assert.equal(net.kind, 'network');
  assert.equal(describe(net), 'did not answer: fetch failed (ECONNREFUSED)');

  const http = await apiGet({ base: DEFAULT_API, path: '/v1/balance', key: KEY, fetchImpl: async () => fakeResponse(402, JSON.stringify({ error: { status: 402, reason: 'insufficient_balance', message: 'Empty.' } })) });
  assert.deepEqual([http.kind, http.status, http.reason, http.message], ['http', 402, 'insufficient_balance', 'Empty.']);
  assert.equal(describe(http), 'HTTP 402 insufficient_balance: Empty.');

  const shape = await apiGet({ base: DEFAULT_API, path: '/v1/pricing', fetchImpl: async () => fakeResponse(200, '<html>parked</html>', 'text/html') });
  assert.equal(shape.kind, 'shape');
  assert.match(describe(shape), /answered HTTP 200, but not JSON/);

  const redirect = await apiGet({ base: DEFAULT_API, path: '/v1/balance', key: KEY, fetchImpl: async () => fakeResponse(301, '', 'text/html', { location: 'https://elsewhere.example/' }) });
  assert.equal(redirect.kind, 'redirect');
  assert.equal((await apiGet({ base: DEFAULT_API, path: '/v1/pricing', fetchImpl: async () => fakeResponse(301, '') })).kind, 'http', 'without a key a redirect is simply a status');
  assert.equal(advice(401) !== null && advice(402) !== null && advice(403, 'scope_missing') !== null, true);
  assert.equal(advice(404), null);
});

test('mcpProbe: the server and its tool count with a key; a gate that asks for a key is still an answer', async () => {
  const withKey = await mcpProbe({ url: DEFAULT_MCP, key: KEY, fetchImpl: hub().fetchImpl });
  assert.deepEqual(withKey, { ok: true, tools: 3, text: 'answers: mot 0.4.6, 3 tools listed' });
  const noKey = await mcpProbe({ url: DEFAULT_MCP, fetchImpl: hub().fetchImpl });
  assert.equal(noKey.ok, true);
  assert.match(noKey.text, /the gate asks for a key \(401 missing_credential\)/);
  const badKey = await mcpProbe({ url: DEFAULT_MCP, key: TEST_KEY, fetchImpl: hub().fetchImpl });
  assert.equal(badKey.ok, false);
  assert.match(badKey.text, /JSON-RPC error -32001 \(HTTP 401\): Unauthorized\./);
  const down = await mcpProbe({ url: DEFAULT_MCP, key: KEY, fetchImpl: async () => { throw networkFail(); } });
  assert.equal(down.ok, false);
  assert.match(down.text, /did not answer: fetch failed \(ENOTFOUND\)/);
});

// --- reading the hub's answers ------------------------------------------------------------------

test('money, counts, units and dates as text', () => {
  assert.equal(usd(100), '$0.0001');
  assert.equal(usd(12000), '$0.012');
  assert.equal(usd(1000000), '$1.00');
  assert.equal(usd(0), '$0.00');
  assert.equal(usd(12345678), '$12.345678');
  assert.equal(usd(100000000), '$100.00');
  assert.equal(count(12345), '12,345');
  assert.equal(count(1234.5), '1,234.5');
  assert.equal(unitLabel('call', 3), 'calls');
  assert.equal(unitLabel('call', 1), 'call');
  assert.equal(unitLabel('query', 1), 'query');
  assert.equal(unitLabel('query', 2), 'queries');
  assert.equal(unitLabel('char', 5), 'characters');
  assert.equal(unitLabel('participant_second', 2), 'participant seconds');
  assert.equal(unitLabel('', 3), '');
  assert.equal(stamp(MEASURED), '2026-12-11T02:34:50Z');
  assert.deepEqual(table(['A', 'B'], [['x', 1], ['yy', 22]], 'lr'), ['A    B', '--  --', 'x    1', 'yy  22']);
  assert.deepEqual(table(['Item'], []), ['Item', '----']);
});

test('readBalance and balanceLines: the hub shape, a dollar figure, and an answer that cannot be read', () => {
  assert.deepEqual(readBalance(BALANCE), { availableMicros: 12345678, heldMicros: 10000, runwayDays: 41 });
  assert.deepEqual(readBalance({ data: { available_micros: '500', held_micros: 0 } }), { availableMicros: 500, heldMicros: 0, runwayDays: null });
  assert.deepEqual(readBalance({ available: 12.5, currency: 'USD' }), { availableMicros: 12500000, heldMicros: 0, runwayDays: null });
  assert.deepEqual(readBalance({ balance: { available_usd: 1 } }), { availableMicros: 1000000, heldMicros: 0, runwayDays: null });
  for (const unknown of [null, {}, { items: [] }, { error: { status: 401 } }, 'nope', []]) assert.equal(readBalance(unknown), null);
  assert.deepEqual(balanceLines(BALANCE), ['Balance: $12.345678 available, $0.01 held while calls run.', 'Runway: about 41 days at the pace of the last 7 days.']);
  assert.deepEqual(balanceLines({ available_micros: 0, held_micros: 0, runway_days: null }), ['Balance: $0.00 available.', 'The balance is empty: nothing runs until a top-up.']);
  assert.deepEqual(balanceLines({ available_micros: 1000000 }), ['Balance: $1.00 available.']);
  assert.equal(balanceLines({ nope: 1 }), null);
});

test('readPricing: every list the API gives, in its order, with the display price computed when it is missing', () => {
  const rows = readPricing(PRICING);
  assert.deepEqual(
    rows.map((r) => [r.label, r.unit, r.state, r.price]),
    [
      ['mLIDAR feed read', 'read', 'unmeasured', null],
      ['MCP tool call', 'call', 'live', 100],
      ['Mail', 'recipient', 'live', 1000],
      ['Memory: query', 'query', 'live', 50],
      ['Memory: ingest with graph', '1M characters', 'soon', 400000],
      ['Mail', 'recipient', 'scheduled', 1200],
    ],
  );
  assert.equal(rows.at(-1).previous, 1000);
  assert.equal(rows.at(-1).effectiveFrom, '2027-01-15T00:00:00+00:00');
  assert.equal(rows[1].meterUnit, 'call');
  const computed = readPricing({ items: [{ meter_id: 'x', label: 'X', unit: 'minute', state: 'live', unit_price_micros: 200, per_units: 1, display_per: 60 }] });
  assert.equal(computed[0].price, 12000);
  assert.deepEqual(readPricing({ meters: [{ label: 'Only name', state: 'live' }] }).map((r) => r.label), ['Only name'], 'a list under another name is read too');
  assert.equal(readPricing({ items: 'nope' }).length, 0);
  assert.equal(readPricing(null).length, 0);
});

test('pricingLines: the source and the date, then label, price, unit and state', () => {
  const lines = pricingLines({ json: PRICING, url: DEFAULT_API + '/v1/pricing' });
  assert.equal(lines[0], `Prices in USD, prepaid, no plans. Source: GET ${DEFAULT_API}/v1/pricing, measured 2026-12-11T02:34:50Z.`);
  const text = lines.join('\n');
  assert.match(text, /^Label\s+Price\s+Unit\s+State$/m);
  assert.match(text, /^mLIDAR feed read\s+-\s+read\s+unmeasured$/m);
  assert.match(text, /^MCP tool call\s+\$0\.0001\s+call\s+live$/m);
  assert.match(text, /^Mail\s+\$0\.001\s+recipient\s+live$/m);
  assert.match(text, /^Memory: query\s+\$0\.00005\s+query\s+live$/m);
  assert.match(text, /^Memory: ingest with graph\s+\$0\.40\s+1M characters\s+soon$/m);
  assert.match(text, /^Mail\s+\$0\.0012 \(was \$0\.001\)\s+recipient\s+scheduled 2027-01-15$/m);
  assert.equal(lines.at(-1), 'Top up from $10.00. Each call is rounded up to the next micro-dollar (0.000001 USD). live = billed today.');
  assert.equal(lines.length, 12);
  assert.ok(lines.every((l) => /^[\x20-\x7e]*$/.test(l)), 'plain ASCII on every line, for every console');
  assert.deepEqual(pricingLines({ json: { items: [] }, url: 'u', now: NOW }), ['Prices in USD. Source: GET u, measured 2026-12-11T10:00:00Z.', '', 'The API listed no price.']);
});

test('usageRange: the last 30 days by default (UTC); a wrong date, order, length or grouping is refused', () => {
  assert.deepEqual(usageRange({}, NOW), { from: '2026-11-12', to: '2026-12-11', groupBy: 'meter' });
  assert.deepEqual(usageRange({ from: '2026-12-01', to: '2026-12-11', groupBy: 'day' }, NOW), { from: '2026-12-01', to: '2026-12-11', groupBy: 'day' });
  assert.deepEqual(usageRange({ from: '2026-01-31' }, new Date('2026-03-01T00:00:01Z')), { from: '2026-01-31', to: '2026-03-01', groupBy: 'meter' });
  for (const [args, re] of [
    [{ from: 'yesterday' }, /--from must be a date as YYYY-MM-DD \(got "yesterday"\)/],
    [{ to: '2026-02-30' }, /--to must be a date as YYYY-MM-DD/],
    [{ from: '2026-12-02', to: '2026-12-01' }, /--to \(2026-12-01\) is before --from \(2026-12-02\)/],
    [{ from: '2025-01-01' }, /longer than the 400 days/],
    [{ groupBy: 'week' }, /--group-by must be one of meter, key, line, day \(got "week"\)/],
  ]) {
    assert.throws(() => usageRange(args, NOW), (e) => e instanceof UsageError && re.test(e.message), JSON.stringify(args));
  }
  assert.equal(usageRange({ from: '2025-11-06', to: '2026-12-11' }, NOW).from, '2025-11-06', '400 days still fit');
});

test('readUsage and usageLines: one row per item with its quantity and unit, the total, the source', () => {
  assert.deepEqual(readUsage(USAGE), {
    groupBy: 'meter',
    from: null,
    to: null,
    rows: [
      { id: 'mcp.tool_call', label: null, quantity: 12345, amountMicros: 1234500 },
      { id: 'mail.recipient', label: null, quantity: 5, amountMicros: 5000 },
      { id: 'mrag.query', label: null, quantity: 1, amountMicros: 50 },
    ],
  });
  assert.equal(readUsage({ rows: [{ grp: 'x' }] }), null, 'a row without an amount is not a usage row');
  assert.equal(readUsage({ items: [] }).rows.length, 0);
  assert.equal(readUsage(null), null);
  assert.equal(readUsage({ error: { status: 401 } }), null);
  assert.equal(readUsage([{ meter: 'mcp.tool_call', qty: '3', cost: 0.0003 }]).rows[0].amountMicros, 300, 'a dollar figure is read as micro-dollars');

  const url = `${DEFAULT_API}/v1/usage?from=2026-11-12&to=2026-12-11&group_by=meter`;
  const lines = usageLines({ usage: readUsage(USAGE), pricing: readPricing(PRICING), from: '2026-11-12', to: '2026-12-11', groupBy: 'meter', url });
  assert.equal(lines[0], 'Usage from 2026-11-12 to 2026-12-11 (UTC), by meter');
  const text = lines.join('\n');
  assert.match(text, /^Item\s+Quantity\s+Amount$/m);
  assert.match(text, /^MCP tool call\s+12,345 calls\s+\$1\.2345$/m);
  assert.match(text, /^Mail\s+5 recipients\s+\$0\.005$/m);
  assert.match(text, /^Memory: query\s+1 query\s+\$0\.00005$/m);
  assert.match(text, /^Total\s+\$1\.23955$/m);
  assert.equal(lines.at(-1), `Source: GET ${url}; names and units from /v1/pricing`);
  assert.equal(lines.length, 9);

  const bare = usageLines({ usage: readUsage(USAGE), pricing: [], from: '2026-11-12', to: '2026-12-11', url }).join('\n');
  assert.match(bare, /^mcp\.tool_call\s+12,345\s+\$1\.2345$/m, 'without the price list the meter id and the bare count are shown');
  const byKey = usageLines({ usage: readUsage(USAGE_BY_KEY), pricing: readPricing(PRICING), from: '2026-12-01', to: '2026-12-11', groupBy: 'key', url: 'u' });
  assert.equal(byKey[0], 'Usage from 2026-12-01 to 2026-12-11 (UTC), by key');
  assert.match(byKey.join('\n'), /^3f2a9c41\s+7\s+\$0\.0007$/m);
  assert.equal(byKey.at(-1), 'Source: GET u', 'ids are not looked up in the price list');
  assert.deepEqual(usageLines({ usage: readUsage({ rows: [] }), from: 'a', to: 'b', url: 'u' }), ['Usage from a to b (UTC), by meter', '', 'Nothing was used in this period.', 'Source: GET u']);
});

// --- doctor -------------------------------------------------------------------------------------

test('doctor: both addresses, the key (sent once to each address in use, never printed), the clients found', async (t) => {
  const { home, env: base } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const env = { ...base, [KEY_ENV]: KEY };
  const h = hub();
  const r = await run(['doctor'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  const text = r.out.join('\n');
  assert.match(text, /^ok\s+api\s+https:\/\/api\.m0id\.com - answers: 6 priced items, measured 2026-12-11T02:34:50Z$/m);
  assert.match(text, /^ok\s+mcp\s+https:\/\/mcp\.m0id\.com\/mcp - answers: mot 0\.4\.6, 3 tools listed$/m);
  assert.match(text, /^ok\s+key\s+MOID_KEY: line key \(lk\), from the environment$/m);
  assert.match(text, /^ok\s+auth\s+key accepted by api\.m0id\.com - Balance: \$12\.345678 available, \$0\.01 held while calls run\.$/m);
  assert.match(text, /^info\s+clients\s+found: Cursor$/m);
  assert.ok(!text.includes('Checked:') && !text.includes('export '), 'both default addresses answer: nothing to suggest');
  assert.deepEqual([...new Set(h.calls.filter((c) => c.headers.authorization).map((c) => c.host))].sort(), ['api.m0id.com', 'mcp.m0id.com'], 'the key goes to the two addresses in use and nowhere else');
  assert.equal(r.err.length, 0);
  assert.ok(!text.includes(KEY));
});

test('doctor without a key: warns, sends no key anywhere, and is fine while both addresses answer', async (t) => {
  const { env } = tempHome(t);
  const h = hub();
  const r = await run(['doctor'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  const text = r.out.join('\n');
  assert.match(text, /^ok\s+mcp\s+https:\/\/mcp\.m0id\.com\/mcp - answers: the gate asks for a key \(401 missing_credential\)$/m);
  assert.match(text, /^warn\s+key\s+MOID_KEY: not set - get one at https:\/\/api\.m0id\.com\/activate$/m);
  assert.ok(!text.includes('auth'), 'nothing to check the key against');
  assert.ok(h.calls.length > 0 && h.calls.every((c) => c.headers.authorization === undefined));
  assert.ok(h.calls.every((c) => c.host.endsWith('m0id.com')));
});

test('doctor when m0id.com is silent: says so, checks mot3r.com before suggesting it, and never moves the key there', async (t) => {
  const { env: base } = tempHome(t);
  const env = { ...base, [KEY_ENV]: KEY };
  const h = hub({ serve: ['api.mot3r.com', 'mcp.mot3r.com'] });
  const r = await run(['doctor'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 1);
  const text = r.all().join('\n');
  assert.match(text, /^error\s+api\s+https:\/\/api\.m0id\.com - did not answer: fetch failed \(ENOTFOUND\)$/m);
  assert.match(text, /^error\s+mcp\s+https:\/\/mcp\.m0id\.com\/mcp - did not answer: fetch failed \(ENOTFOUND\)$/m);
  assert.match(text, /^warn\s+auth\s+not checked: api\.m0id\.com did not answer$/m);
  assert.ok(text.includes('Checked: the same hub answers on mot3r.com.'));
  assert.ok(text.includes('  export MOID_API_URL=https://api.mot3r.com MOID_MCP_URL=https://mcp.mot3r.com/mcp'));
  assert.ok(h.calls.some((c) => c.host === 'api.mot3r.com' && c.path === '/v1/pricing'), 'the fallback is checked before it is suggested');
  const withKey = h.calls.filter((c) => c.headers.authorization);
  assert.ok(withKey.length > 0 && withKey.every((c) => c.host.endsWith('m0id.com')), 'the key is offered to the addresses in use only');
  assert.ok(h.calls.filter((c) => c.host.endsWith('mot3r.com')).every((c) => c.headers.authorization === undefined), 'the fallback is checked without the key: the caller did not choose it');
  assert.equal(h.calls.filter((c) => c.path === '/v1/balance').length, 0, 'no balance is read from a host the caller did not choose');
  assert.ok(!text.includes(KEY));
});

test('doctor on the addresses the caller set: checks those, names the variables, suggests nothing', async (t) => {
  const { env: base } = tempHome(t);
  const env = { ...base, [KEY_ENV]: KEY, [API_ENV]: FALLBACK_API, [MCP_ENV]: FALLBACK_MCP };
  const h = hub({ serve: ['api.mot3r.com', 'mcp.mot3r.com'] });
  const r = await run(['doctor'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  const text = r.out.join('\n');
  assert.match(text, /^ok\s+api\s+https:\/\/api\.mot3r\.com \(set by MOID_API_URL\) - answers: 6 priced items/m);
  assert.match(text, /^ok\s+mcp\s+https:\/\/mcp\.mot3r\.com\/mcp \(set by MOID_MCP_URL\) - answers: mot 0\.4\.6, 3 tools listed$/m);
  assert.ok(!text.includes('Checked:') && !text.includes('export '), 'the caller chose the addresses: no fallback talk');
  assert.ok(h.calls.every((c) => c.host.endsWith('mot3r.com')), 'only the chosen hosts are called');
});

test('doctor when neither name answers: no suggestion to switch, the connection is named', async (t) => {
  const { env: base } = tempHome(t);
  const r = await run(['doctor'], { env: { ...base, [KEY_ENV]: KEY }, fetch: hub({ serve: [] }).fetchImpl });
  assert.equal(r.code, 1);
  assert.match(r.out.join('\n'), /Checked: mot3r\.com does not answer either \(api\.mot3r\.com did not answer: fetch failed \(ENOTFOUND\); mcp\.mot3r\.com did not answer: fetch failed \(ENOTFOUND\)\)\. Check the connection\./);
});

// --- commands -----------------------------------------------------------------------------------

test('npx use-moid without a key: what m0id is, then the login with a code; when it cannot start, the other ways, exit 1', async (t) => {
  const { env } = tempHome(t);
  const r = await run([], { env });
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, [ABOUT]);
  assert.match(r.out[0], /m0id is one identity for your agents/);
  assert.match(r.err[0], /^login could not start: did not answer/);
  assert.deepEqual(r.err.slice(-2), [...NO_KEY]);
  assert.match(NO_KEY[1], /https:\/\/api\.m0id\.com\/activate/);
  assert.match(NO_KEY[1], /npx use-moid login - \(/);
  assert.doesNotMatch(NO_KEY.join('\n'), /login <key>/, 'the key is not recommended on the command line (shell history)');
  assert.match(NO_KEY[1], /hidden/);
  assert.match(NO_KEY[1], /MOID_KEY/);
});

test('npx use-moid with a saved key: wires the clients it finds, shows the balance, prints no key', async (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  saveKey(envPaths(env), KEY, NOW);
  const h = hub();
  const r = await run([], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.ok(r.out.includes(`[written] Cursor - ${join(home, '.cursor', 'mcp.json')}`));
  assert.equal(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.moid.url, DEFAULT_MCP);
  assert.ok(r.out.includes('Balance: $12.345678 available, $0.01 held while calls run.'));
  assert.ok(r.out.includes(`Source: GET ${DEFAULT_API}/v1/balance`));
  assert.ok(r.out.some((l) => l.startsWith('Next: restart the client, then tell your agent: Call mIRC_list on moid.')), r.out.join('\n'));
  // 14.12: the key from the code login is no cable; the CLI never sends the agent to line_attach and never names a package that is not on npm
  assert.ok(!r.out.some((l) => /line_attach|npx moid\b/.test(l)), r.out.join('\n'));
  const sent = h.calls.filter((c) => c.headers.authorization);
  assert.deepEqual(sent.map((c) => c.host + c.path), ['api.m0id.com/v1/balance'], 'one call carries the key, to the API address in use');
  assert.equal(sent[0].redirect, 'manual');
  assert.match(r.err.join('\n'), /note: the key comes from .*config\.json\. Claude Code and Cursor read it from the MOID_KEY variable instead/);
  assert.ok(!r.all().join('\n').includes(KEY));

  const again = await run([], { env, fetch: h.fetchImpl });
  assert.equal(again.code, 0);
  assert.ok(again.out.some((l) => l.startsWith('[unchanged] Cursor')));
});

test('npx use-moid when m0id.com is silent: the key is not moved to mot3r.com, nothing is switched, exit 1', async (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const h = hub({ serve: ['api.mot3r.com', 'mcp.mot3r.com'] });
  const r = await run([], { env: { ...env, [KEY_ENV]: KEY }, fetch: h.fetchImpl });
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.moid.url, DEFAULT_MCP, 'the clients keep the m0id address');
  const err = r.err.join('\n');
  assert.match(err, /balance failed: did not answer: fetch failed \(ENOTFOUND\)/);
  assert.match(err, /export MOID_API_URL=https:\/\/api\.mot3r\.com\n/);
  assert.ok(!err.includes('MOID_MCP_URL'), 'only the address that failed is suggested');
  assert.deepEqual(h.calls.map((c) => c.host + c.path), ['api.m0id.com/v1/balance'], 'exactly one call: no retry on another host');
  assert.ok(!r.out.join('\n').includes('Balance:'), 'no balance is invented');
});

test('npx use-moid with no client on the machine: says how to pick one, still shows the balance', async (t) => {
  const { env } = tempHome(t);
  const r = await run([], { env: { ...env, [KEY_ENV]: TEST_KEY }, fetch: hub({ valid: TEST_KEY }).fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.ok(r.out.includes('No supported client found. Pick one: npx use-moid install --host claude-code,claude-desktop,cursor,vscode,vscode-insiders'));
  assert.ok(r.out.includes('Balance: $12.345678 available, $0.01 held while calls run.'));
  assert.match(r.err.join('\n'), /note: a test key lists the tools and runs the trial families only/);
});

test('install: the rows, the exit status, and the note about the variable when the key is only saved', async (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const dry = await run(['install', '--dry-run'], { env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(dry.code, 0, dry.all().join('\n'));
  assert.ok(dry.out.includes(`[dry-run] Cursor - ${join(home, '.cursor', 'mcp.json')}`));
  assert.ok(!existsSync(join(home, '.cursor', 'mcp.json')));
  assert.ok(!dry.err.join('\n').includes('MOID_KEY is not set'), 'the variable is set: no note');

  saveKey(envPaths(env), KEY, NOW);
  const real = await run(['install', '--host', 'cursor'], { env: { ...env, [KEY_ENV]: '' } });
  assert.equal(real.code, 0, real.all().join('\n'));
  assert.ok(real.out.includes(`[written] Cursor - ${join(home, '.cursor', 'mcp.json')}`));
  assert.ok(real.err.join('\n').includes(`note: the key comes from ${keyFile(envPaths(env))}`));
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), true);

  const none = await run(['install'], { env: tempHome(t).env });
  assert.equal(none.code, 0);
  assert.match(none.err.join('\n'), /note: MOID_KEY is not set and no key is saved/);

  mkdirSync(join(home, '.vscode'));
  writeFileSync(join(home, '.cursor', 'mcp.json'), '{ broken');
  const broken = await run(['install', '--host', 'cursor'], { env: { ...env, [KEY_ENV]: KEY } });
  assert.equal(broken.code, 1);
  assert.ok(broken.out.some((l) => l.startsWith('[error] Cursor')));
  assert.ok(!broken.all().join('\n').includes(KEY));
});

test('balance: the answer and its address; a wrong key, a silent host or no key is an error with what to do', async (t) => {
  const { env: base } = tempHome(t);
  const env = { ...base, [KEY_ENV]: KEY };
  const ok = await run(['balance'], { env, fetch: hub().fetchImpl });
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.out, ['Balance: $12.345678 available, $0.01 held while calls run.', 'Runway: about 41 days at the pace of the last 7 days.', `Source: GET ${DEFAULT_API}/v1/balance`]);
  assert.equal(ok.err.length, 0);

  const via = await run(['balance'], { env: { ...env, [API_ENV]: FALLBACK_API }, fetch: hub({ serve: ['api.mot3r.com', 'mcp.mot3r.com'] }).fetchImpl });
  assert.equal(via.code, 0);
  assert.equal(via.out.at(-1), `Source: GET ${FALLBACK_API}/v1/balance (set by ${API_ENV})`, 'the line says when the address is not the default');
  assert.equal(via.err.length, 0);

  const wrong = await run(['balance'], { env, fetch: hub({ valid: TEST_KEY }).fetchImpl });
  assert.equal(wrong.code, 1);
  assert.match(wrong.err.join('\n'), /balance failed: HTTP 401 invalid_credential: That key does not open this hub\./);
  assert.match(wrong.err.join('\n'), /The key was not accepted\. Set it again: npx use-moid login <key>/);
  assert.equal(wrong.out.length, 0);

  const empty = await run(['balance'], { env, fetch: hub({ balance: { available_micros: 0, held_micros: 0, runway_days: null } }).fetchImpl });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.out.slice(0, 2), ['Balance: $0.00 available.', 'The balance is empty: nothing runs until a top-up.']);

  const silent = await run(['balance'], { env, fetch: hub({ serve: ['api.mot3r.com'] }).fetchImpl });
  assert.equal(silent.code, 1);
  assert.match(silent.err.join('\n'), /balance failed: did not answer: fetch failed \(ENOTFOUND\) \(https:\/\/api\.m0id\.com\/v1\/balance\)/);
  assert.match(silent.err.join('\n'), /export MOID_API_URL=https:\/\/api\.mot3r\.com\n/);

  const shape = await run(['balance'], { env, fetch: async () => fakeResponse(200, '{"something_else": 1}') });
  assert.equal(shape.code, 1);
  assert.match(shape.err.join('\n'), /answered in a shape moid does not know yet: \{"something_else":1\}/);

  const none = await run(['balance'], { env: base });
  assert.equal(none.code, 1);
  assert.match(none.err.join('\n'), /No key: MOID_KEY is not set and .*config\.json has none/);
});

test('usage: the last 30 days by meter, names and units from the price list, the total, the source', async (t) => {
  const { env: base } = tempHome(t);
  const env = { ...base, [KEY_ENV]: KEY };
  const h = hub();
  const r = await run(['usage'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  const text = r.out.join('\n');
  assert.equal(r.out[0], 'Usage from 2026-11-12 to 2026-12-11 (UTC), by meter');
  assert.match(text, /^MCP tool call\s+12,345 calls\s+\$1\.2345$/m);
  assert.match(text, /^Mail\s+5 recipients\s+\$0\.005$/m);
  assert.match(text, /^Total\s+\$1\.23955$/m);
  assert.equal(r.out.at(-1), `Source: GET ${DEFAULT_API}/v1/usage?from=2026-11-12&to=2026-12-11&group_by=meter; names and units from /v1/pricing`);
  const usageCall = h.calls.find((c) => c.path === '/v1/usage');
  assert.equal(usageCall.search, '?from=2026-11-12&to=2026-12-11&group_by=meter');
  assert.equal(usageCall.headers.authorization, `Bearer ${KEY}`);
  assert.equal(h.calls.find((c) => c.path === '/v1/pricing').headers.authorization, undefined, 'the price list is public');

  const byDay = await run(['usage', '--from', '2026-12-01', '--to', '2026-12-11', '--group-by', 'day'], { env, fetch: hub().fetchImpl });
  assert.equal(byDay.code, 0);
  assert.equal(byDay.out[0], 'Usage from 2026-12-01 to 2026-12-11 (UTC), by day');
  assert.equal(byDay.err.length, 0);

  const noPrices = await run(['usage'], { env: { ...env, [API_ENV]: 'https://api.example.com' }, fetch: (async (url, init) => (new URL(url).pathname === '/v1/pricing' ? fakeResponse(500, '{"error":{"status":500,"reason":"down","message":"later"}}') : fakeResponse(200, JSON.stringify(USAGE)))) });
  assert.equal(noPrices.code, 0, 'usage itself was read');
  assert.match(noPrices.err.join('\n'), /names and units come from \/v1\/pricing, which did not answer: HTTP 500 down: later/);
  assert.match(noPrices.out.join('\n'), /^mcp\.tool_call\s+12,345\s+\$1\.2345$/m);

  for (const args of [['usage', '--from', 'yesterday'], ['usage', '--from', '2026-02-30'], ['usage', '--from', '2026-12-02', '--to', '2026-12-01'], ['usage', '--from', '2025-01-01'], ['usage', '--group-by', 'week']]) {
    const bad = await run(args, { env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.out.length, 0);
  }
  assert.equal((await run(['usage', '--from', 'yesterday'], { env })).err[0], 'moid: --from must be a date as YYYY-MM-DD (got "yesterday")');
  assert.equal((await run(['usage'], { env: base })).code, 1);
});

test('pricing: no key needed or sent; every item with label, price, unit and state', async (t) => {
  const { env } = tempHome(t);
  const h = hub();
  const r = await run(['pricing'], { env, fetch: h.fetchImpl });
  assert.equal(r.code, 0, r.all().join('\n'));
  assert.deepEqual(r.out, pricingLines({ json: PRICING, url: `${DEFAULT_API}/v1/pricing` }));
  assert.equal(r.out[0], `Prices in USD, prepaid, no plans. Source: GET ${DEFAULT_API}/v1/pricing, measured 2026-12-11T02:34:50Z.`);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].headers.authorization, undefined);
  assert.equal(h.calls[0].redirect, 'follow');
  assert.equal((await run(['pricing'], { env: { ...env, [KEY_ENV]: KEY }, fetch: h.fetchImpl })).code, 0, 'a key changes nothing here');
  assert.equal(h.calls[1].headers.authorization, undefined);
  const empty = await run(['pricing'], { env, fetch: async () => fakeResponse(200, '{"items": []}') });
  assert.equal(empty.code, 1);
  assert.match(empty.err.join('\n'), /pricing: .* listed no price/);
});

test('help, version, hosts and print write nothing and call nothing; an unknown command or option exits 2', async (t) => {
  const { env } = tempHome(t);
  assert.deepEqual((await run(['--version'], { env })).out, [VERSION]);
  assert.equal((await run(['help'], { env })).out[0], HELP.split('\n')[0]);
  for (const word of ['login [--no-browser]', 'login <key> | -', 'install', 'mcp', 'doctor', 'balance', 'usage', 'pricing', 'm0id.com/activate']) assert.ok(HELP.includes(word), `help names ${word}`);
  assert.equal((await run(['--help'], { env })).code, 0);
  assert.deepEqual((await run(['hosts'], { env })).out, ['claude-code     Claude Code', 'claude-desktop  Claude Desktop', 'cursor          Cursor', 'vscode          VS Code', 'vscode-insiders VS Code Insiders']);
  const printed = await run(['print', 'cursor'], { env });
  assert.equal(printed.code, 0);
  assert.equal(JSON.parse(printed.out.join('\n')).mcpServers.moid.url, DEFAULT_MCP);
  assert.equal((await run(['print', 'cursor', '--url', 'https://gate.example.com/mcp'], { env })).out.join('\n'), renderHost('cursor', { url: 'https://gate.example.com/mcp' }));
  assert.equal((await run(['print', 'nope'], { env })).code, 2);
  assert.equal((await run(['print'], { env })).code, 2);
  const unknown = await run(['frobnicate'], { env });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.err[0], 'unknown command "frobnicate"');
  assert.ok(unknown.err.join('\n').includes(HELP.split('\n')[0]));
  // `--json` is legal on every command since 0.2: `balance --json` reaches the hub (no key here -> exit 1, not 2)
  assert.equal((await run(['install', '--url', 'http://example.com/mcp'], { env })).code, 2);
});

test('no command prints the key, even when the hub echoes it back in an error', async (t) => {
  const { home, env: base } = tempHome(t);
  mkdirSync(join(home, '.cursor'));
  const env = { ...base, [KEY_ENV]: KEY };
  const echo = async (url, init = {}) => fakeResponse(500, JSON.stringify({ error: { status: 500, reason: 'echo', message: `I saw ${init.headers?.authorization}` } }));
  for (const argv of [[], ['install', '--dry-run'], ['install'], ['balance'], ['usage'], ['pricing'], ['doctor'], ['hosts'], ['print', 'cursor']]) {
    const r = await run(argv, { env, fetch: echo });
    const text = r.all().join('\n');
    assert.ok(!text.includes(KEY), `${argv.join(' ') || '(no args)'} printed the key`);
    if (argv[0] === 'balance') {
      assert.equal(r.code, 1);
      assert.ok(text.includes(`I saw Bearer ${KEY_HIDDEN}`), 'what the hub echoed comes out redacted');
    }
  }
  const saved = await run(['login', KEY], { env: base });
  assert.ok(!saved.all().join('\n').includes(KEY));
  assert.equal(redact(`a ${KEY} b`, KEY), `a ${KEY_HIDDEN} b`);
  assert.equal(redact('nothing', ''), 'nothing');
});

test('the README ships the command options and says nothing about tests', () => {
  const text = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const word of ['--from', '--to', '--group-by', 'npx use-moid login', '--no-browser', 'Type this code there', 'hidden prompt', 'npx use-moid login -']) {
    assert.ok(text.includes(word), `README mentions ${word}`);
  }
  assert.ok(!/npx moid\b/.test(text), 'the README names the package that is on npm: use-moid');
  assert.ok(!/^## Tests/m.test(text), 'the package README does not talk about tests');
  assert.ok(!text.includes('node --test'));
  assert.ok(!text.includes('test/*.test.mjs'));
});
