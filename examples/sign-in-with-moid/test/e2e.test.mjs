// End-to-end: the stub provider runs on a loopback port, server.js runs as a child process,
// and the whole click-through is asserted over real HTTP (button -> authorize -> callback -> signed in).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'server.js');
const SDK = new URL('../../../packages/moid-oidc/sdk.mjs', import.meta.url);
const { discover, fetchJwks } = await import(SDK.href);

const ISSUER = 'http://127.0.0.1:0'; // resolved after the stub listens (loopback http is allowed)
const CLIENT_ID = 'm0id_cl_e2e';
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...RSA.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', alg: 'RS256', use: 'sig' }] };

const idTokenFor = (issuer) => {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${enc({ alg: 'RS256', typ: 'JWT', kid: 'rsa-1' })}.${enc({ iss: issuer, aud: CLIENT_ID, sub: 'sub-e2e', email: 'e2e@example.test', iat: now, exp: now + 600 })}`;
  const signature = cryptoSign('sha256', Buffer.from(signingInput), { key: createPrivateKey(RSA.privateKey.export({ format: 'pem', type: 'pkcs8' })) });
  return `${signingInput}.${signature.toString('base64url')}`;
};

/** The stub provider: discovery, JWKS, authorize (checks PKCE, 302 with code+state), token (checks verifier), userinfo. */
async function stubProvider() {
  const flights = new Map();
  let base = '';
  const s = createServer((req, res) => {
    let reqBody = '';
    req.on('data', (c) => (reqBody += c));
    req.on('end', () => {
      const url = new URL(req.url, base);
      const redirect = (location, status = 302) => { res.writeHead(status, { location }); res.end(); };
      const json = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/.well-known/openid-configuration') {
        return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, userinfo_endpoint: `${base}/userinfo`, jwks_uri: `${base}/jwks` });
      }
      if (url.pathname === '/jwks') return json(JWKS);
      if (url.pathname === '/authorize') {
        const code = 'code-e2e';
        flights.set(code, url.searchParams.get('code_challenge'));
        const back = new URL('http://127.0.0.1/x');
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state'));
        // the stub redirects to the example's callback, taken from redirect_uri
        const cb = new URL(url.searchParams.get('redirect_uri'));
        return redirect(`${cb.origin}/callback?${back.searchParams.toString()}`);
      }
      if (url.pathname === '/token') {
        const body = Object.fromEntries(new URLSearchParams(reqBody));
        const challenge = createHash('sha256').update(body.code_verifier ?? '').digest('base64url');
        if (flights.get(body.code) !== challenge) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        return json({ access_token: 'at-e2e', id_token: idTokenFor(base), refresh_token: 'rt-e2e', expires_in: 600, token_type: 'Bearer' });
      }
      if (url.pathname === '/userinfo') {
        if (req.headers.authorization !== 'Bearer at-e2e') { res.writeHead(401); return res.end('{}'); }
        return json({ sub: 'sub-e2e', email: 'e2e@example.test' });
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${s.address().port}`;
  return { server: s, base };
}

/** One HTTP GET following nothing; returns {status, location, body, headers}. */
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request(url, { headers }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    });
  });
}

/** A free loopback port: bind on 0, close, return the number (the example binds right after). */
async function freePort() {
  const s = createServer();
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  const port = s.address().port;
  await new Promise((ok) => s.close(ok));
  return port;
}

test('the example page walks the whole flow against a stub provider', async (t) => {
  const { server: stub, base } = await stubProvider();
  t.after(() => stub.close());
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), MOID_ISSUER: base, OIDC_CLIENT_ID: CLIENT_ID },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  t.after(() => child.kill());
  const page = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40 && !out.includes('sign-in-with-moid on'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(out.includes(`http://127.0.0.1:${port}/`), `server started: ${out}`);

  // 1) the front page offers the button
  const home = await get(`${page}/`);
  assert.equal(home.status, 200);
  assert.match(home.body, /Sign in with m0id/);

  // 2) /signin sends the person to the provider's authorize endpoint
  const signin = await get(`${page}/signin`);
  assert.equal(signin.status, 302);
  const authorize = new URL(signin.location);
  assert.equal(authorize.pathname, '/authorize');
  assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');

  // 3) the provider signs in and comes back with code+state; the callback reads the person
  const redirected = await get(signin.location); // -> stub authorize (302 to the example callback)
  assert.equal(redirected.status, 302);
  assert.match(redirected.location, /\/callback\?code=code-e2e&state=/);
  const done = await get(redirected.location);
  assert.equal(done.status, 200, done.body);
  assert.match(done.body, /Signed in/);
  assert.match(done.body, /sub-e2e/);
  assert.match(done.body, /e2e@example\.test/);
}, { timeout: 20000 });

// keep the SDK import used: discovery against the stub is covered above, this one checks the file resolves
test('the example resolves the sibling SDK', async () => {
  const text = await readFile(join(HERE, '..', 'server.js'), 'utf8');
  assert.match(text, /packages\/moid-oidc\/sdk\.mjs/);
  void discover; void fetchJwks;
});
