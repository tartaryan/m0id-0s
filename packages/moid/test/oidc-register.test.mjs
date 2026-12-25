/** `moid oidc register` (0.2): the hub registers OIDC clients from a panel session, so the
 * command is a stub — it tries the key anyway, and on 401/403 says exactly what is missing. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KEY_ENV, main } from '../moid.mjs';

const KEY = `mot_lk_live_${'a'.repeat(64)}`;

function tempEnv(t) {
  const home = join(tmpdir(), `moid-reg-${Math.random().toString(36).slice(2, 8)}`);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { MOID_USER_HOME: home, [KEY_ENV]: KEY };
}

const json = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => 'application/json' },
  text: async () => JSON.stringify(body),
});

test('oidc register: the hub wants a panel session (401), moid says what is missing and writes nothing', async (t) => {
  const env = tempEnv(t);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return json(401, { error: { status: 401, reason: 'session_required', message: 'panel session required' } });
  };
  const errs = [], out = [];
  const code = await main(['oidc', 'register', '--name', 'My App', '--redirect', 'http://127.0.0.1:8787/callback'], {
    env, fetchImpl, log: (s) => out.push(s), error: (s) => errs.push(s),
  });
  assert.equal(code, 1);
  const text = errs.join('\n');
  assert.match(text, /no key-authenticated registration endpoint yet \(stub\)/);
  assert.match(text, /POST \/v1\/oidc\/clients with the panel session cookie \(PANEL_COOKIE\)/);
  assert.match(text, /let POST \/v1\/oidc\/clients accept a Bearer key/);
  assert.match(text, /Nothing was registered/);
  // the attempt carried the partner's metadata in the body, with the key as bearer
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { client_name: 'My App', redirect_uris: ['http://127.0.0.1:8787/callback'] });
  assert.equal(out.join(''), '', 'the stub prints the refusals to stderr, nothing to stdout');
});

test('oidc register: when the hub takes a key, the client_id comes back (text and --json)', async (t) => {
  const env = tempEnv(t);
  const CLIENT = { client_id: 'm0id_cl_abc', client_name: 'My App', redirect_uris: ['https://app.test/cb'], token_endpoint_auth_method: 'none' };
  const fetchImpl = async () => json(201, CLIENT);
  const out = [];
  const code = await main(['oidc', 'register', '--name', 'My App', '--redirect', 'https://app.test/cb'], {
    env, fetchImpl, log: (s) => out.push(s), error: () => {},
  });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /Registered "My App" as m0id_cl_abc/);

  const j = [];
  await main(['oidc', 'register', '--name', 'My App', '--redirect', 'https://app.test/cb', '--json'], {
    env: tempEnv(t), fetchImpl, log: (s) => j.push(s), error: () => {},
  });
  const doc = JSON.parse(j.join('\n'));
  assert.equal(doc.command, 'oidc register');
  assert.deepEqual(doc.client, CLIENT);
});

test('oidc register: usage errors exit 2 without calling the hub', async (t) => {
  const env = tempEnv(t);
  let touched = false;
  const fetchImpl = async () => ((touched = true), json(200, {}));
  const errs = [];
  assert.equal(await main(['oidc'], { env, fetchImpl, log: () => {}, error: (s) => errs.push(s) }), 2);
  assert.equal(await main(['oidc', 'register', '--name', 'x'], { env, fetchImpl, log: () => {}, error: (s) => errs.push(s) }), 2);
  assert.equal(touched, false, 'nothing is sent for a wrong command');
  assert.match(errs.join('\n'), /usage: npx use-moid oidc register/);
});
