// moid-oidc tests: a full stub OIDC provider (discovery, authorize, token, userinfo, JWKS)
// with real RSA and EC keys, real signed id_tokens, and every refusal the SDK promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';

import {
  OidcError,
  UsageError,
  beginSignIn,
  decodeJwt,
  discover,
  exchangeCode,
  fetchJwks,
  pkcePair,
  refresh,
  stateMatches,
  userinfo,
  verifyIdToken,
  verifySignature,
} from '../sdk.mjs';

const ISSUER = 'https://api.example.test';

// --- a real provider key set ---------------------------------------------------------------------

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ed = generateKeyPairSync('ed25519');

const jwkOf = (pair, kid, alg, crv) => ({
  ...pair.publicKey.export({ format: 'jwk' }),
  kid,
  alg,
  use: 'sig',
  ...(crv ? { crv } : {}),
});

const JWKS = { keys: [jwkOf(rsa, 'rsa-1', 'RS256'), jwkOf(ec, 'ec-1', 'ES256', 'P-256'), jwkOf(ed, 'ed-1', 'EdDSA')] };

/** A real EdDSA, RS256 or ES256 id_token signed by the stub provider's private key. */
function makeIdToken({ kid = 'rsa-1', alg = 'RS256', claims = {}, issuer = ISSUER, clientId = 'app-1', now = Math.floor(Date.now() / 1000) } = {}) {
  const pair = { RS256: rsa, ES256: ec, EdDSA: ed }[alg];
  const header = { alg, typ: 'JWT', kid };
  const payload = { iss: issuer, aud: clientId, sub: 'sub-123', email: 'person@example.test', iat: now, exp: now + 600, ...claims };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${enc(header)}.${enc(payload)}`;
  const digest = alg === 'EdDSA' ? null : `sha${alg.slice(2)}`;
  const dsa = alg.startsWith('ES') ? { dsaEncoding: 'ieee-p1363' } : {};
  const signature = cryptoSign(digest, Buffer.from(signingInput), { key: createPrivateKey(pair.privateKey.export({ format: 'pem', type: 'pkcs8' })), ...dsa });
  return `${signingInput}.${signature.toString('base64url')}`;
}

/** The stub provider: routes by path, records every request. */
function provider({ tokens: tokenOpts = {}, userinfoBody = { sub: 'sub-123', email: 'person@example.test' }, discoveryDoc, idToken = makeIdToken(), jwksDoc = JWKS } = {}) {
  const calls = [];
  const tokens = tokenOpts;
  const d = discoveryDoc ?? {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    userinfo_endpoint: `${ISSUER}/userinfo`,
    jwks_uri: `${ISSUER}/jwks`,
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: init.method ?? 'GET', body: init.body, headers: init.headers ?? {} });
    const json = (body, status = 200) => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => 'application/json' },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    if (u.pathname === '/.well-known/openid-configuration') return json(d);
    if (u.pathname === '/jwks') return json(jwksDoc);
    if (u.pathname === '/token') {
      const body = Object.fromEntries(new URLSearchParams(init.body ?? ''));
      const answer = tokens.answer ?? (() => {
        if (body.grant_type === 'authorization_code') {
          // the stub verifies the PKCE pair the way the hub does: sha256(verifier) must be the challenge sent to authorize
          const challenge = createHash('sha256').update(body.code_verifier ?? '').digest('base64url');
          if (challenge !== tokens.challenge) return { error: 'invalid_grant', error_description: 'code_verifier does not match the challenge' };
          return { access_token: 'at-1', id_token: typeof idToken === 'function' ? idToken(body) : idToken, refresh_token: 'rt-1', expires_in: 600, token_type: 'Bearer' };
        }
        if (body.grant_type === 'refresh_token') {
          return body.refresh_token === tokens.refreshToken
            ? { access_token: 'at-2', id_token: makeIdToken(), refresh_token: 'rt-2', expires_in: 600, token_type: 'Bearer' }
            : { error: 'invalid_grant', error_description: 'unknown refresh token' };
        }
        return { error: 'unsupported_grant_type' };
      })();
      return json(answer, answer.error ? 400 : 200);
    }
    if (u.pathname === '/userinfo') {
      if (init.headers?.authorization !== 'Bearer at-1') return json({ error: 'invalid_token' }, 401);
      return json(userinfoBody);
    }
    return json({ error: 'not_found' }, 404);
  };
  return { calls, fetchImpl, discovery: d, tokens };
}

const signIn = async (h, over = {}) => {
  const discovery = await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl });
  const started = beginSignIn({ discovery, clientId: 'app-1', redirectUri: 'http://127.0.0.1:8787/callback', ...over });
  return { discovery, started };
};

// --- discovery -----------------------------------------------------------------------------------

test('discover: the well-known document, with the endpoints the SDK needs', async () => {
  const h = provider();
  const d = await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl });
  assert.equal(d.issuer, ISSUER);
  assert.equal(d.authorization_endpoint, `${ISSUER}/authorize`);
  assert.equal(d.token_endpoint, `${ISSUER}/token`);
  assert.equal(d.jwks_uri, `${ISSUER}/jwks`);
  assert.equal(h.calls[0].path, '/.well-known/openid-configuration');
});

test('discover: a document that names another issuer, or misses an endpoint, is refused', async () => {
  const wrong = provider({ discoveryDoc: { ...(provider().discovery), issuer: 'https://elsewhere.test' } });
  await assert.rejects(discover({ issuerBase: ISSUER, fetchImpl: wrong.fetchImpl }), /names issuer/);
  const thin = provider({ discoveryDoc: { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize` } });
  await assert.rejects(discover({ issuerBase: ISSUER, fetchImpl: thin.fetchImpl }), /has no "token_endpoint"/);
});

test('addresses: https only, http on loopback only; env MOID_ISSUER overrides the default', async (t) => {
  process.env.MOID_ISSUER = 'http://127.0.0.1:9000';
  t.after(() => delete process.env.MOID_ISSUER);
  const h = provider({ discoveryDoc: {
    issuer: 'http://127.0.0.1:9000',
    authorization_endpoint: 'http://127.0.0.1:9000/authorize',
    token_endpoint: 'http://127.0.0.1:9000/token',
    userinfo_endpoint: 'http://127.0.0.1:9000/userinfo',
    jwks_uri: 'http://127.0.0.1:9000/jwks',
  } });
  const d = await discover({ fetchImpl: h.fetchImpl });
  assert.equal(d._base, 'http://127.0.0.1:9000');
  assert.rejects(discover({ issuerBase: 'http://api.example.test', fetchImpl: h.fetchImpl }), /only over https/);
});

// --- authorization (PKCE) ------------------------------------------------------------------------

test('beginSignIn: response_type=code, S256 challenge derived from the verifier, state and nonce carried', async () => {
  const h = provider();
  const { discovery, started } = await signIn(h, { state: 'st-1', nonce: 'n-1' });
  const url = new URL(started.url);
  assert.equal(url.pathname, '/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'app-1');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/callback');
  assert.equal(url.searchParams.get('scope'), 'openid profile email');
  assert.equal(url.searchParams.get('state'), 'st-1');
  assert.equal(url.searchParams.get('nonce'), 'n-1');
  const challenge = url.searchParams.get('code_challenge');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(createHash('sha256').update(started.verifier).digest('base64url'), challenge, 'challenge = base64url(sha256(verifier))');
  assert.ok(started.verifier.length >= 43, 'the verifier is at least 43 characters');
  assert.equal(stateMatches('st-1', 'st-1'), true);
  assert.equal(stateMatches('st-1', 'st-2'), false);
  assert.equal(stateMatches(undefined, 'st-1'), false);
});

test('pkcePair: fresh randomness every call', () => {
  assert.notEqual(pkcePair().verifier, pkcePair().verifier);
});

// --- code exchange -------------------------------------------------------------------------------

test('exchangeCode: the verifier redeems the code (the stub checks sha256(verifier) against the challenge)', async () => {
  const h = provider();
  const { discovery, started } = await signIn(h);
  const url = new URL(started.url);
  h.tokens.challenge = url.searchParams.get('code_challenge');
  const tokens = await exchangeCode({ discovery, clientId: 'app-1', code: 'code-1', redirectUri: 'http://127.0.0.1:8787/callback', verifier: started.verifier, fetchImpl: h.fetchImpl });
  assert.equal(tokens.access_token, 'at-1');
  assert.equal(tokens.refresh_token, 'rt-1');
  const post = h.calls.find((c) => c.path === '/token');
  assert.equal(post.method, 'POST');
  const body = Object.fromEntries(new URLSearchParams(post.body));
  assert.equal(body.grant_type, 'authorization_code');
  assert.equal(body.code_verifier, started.verifier);
  assert.equal(body.redirect_uri, 'http://127.0.0.1:8787/callback');
});

test('exchangeCode: a wrong verifier is refused by the provider (invalid_grant) and named to the caller', async () => {
  const h = provider();
  const { discovery, started } = await signIn(h);
  h.tokens.challenge = new URL(started.url).searchParams.get('code_challenge');
  await assert.rejects(
    exchangeCode({ discovery, clientId: 'app-1', code: 'code-1', redirectUri: 'http://127.0.0.1:8787/callback', verifier: b64urlRandom(), fetchImpl: h.fetchImpl }),
    (e) => e instanceof OidcError && e.code === 'invalid_grant' && /code_verifier does not match/.test(e.message),
  );
});

function b64urlRandom() {
  return randomBytes(32).toString('base64url');
}

// --- id_token verification -----------------------------------------------------------------------

test('verifyIdToken: a good RS256 token verifies; the claims come back', async () => {
  const h = provider();
  const jwks = await fetchJwks({ discovery: await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl }), fetchImpl: h.fetchImpl });
  const idToken = makeIdToken({ claims: { nonce: 'n-1' } });
  const { claims } = verifyIdToken({ idToken, jwks, issuer: ISSUER, clientId: 'app-1', nonce: 'n-1' });
  assert.equal(claims.sub, 'sub-123');
});

test('verifyIdToken: ES256 verifies too', async () => {
  const h = provider();
  const jwks = await fetchJwks({ discovery: await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl }), fetchImpl: h.fetchImpl });
  const idToken = makeIdToken({ alg: 'ES256', kid: 'ec-1' });
  const { claims } = verifyIdToken({ idToken, jwks, issuer: ISSUER, clientId: 'app-1' });
  assert.equal(claims.sub, 'sub-123');
});

test('verifyIdToken: EdDSA, the hub default, verifies; a changed payload is refused', () => {
  const idToken = makeIdToken({ alg: 'EdDSA', kid: 'ed-1' });
  const opts = { jwks: JWKS, issuer: ISSUER, clientId: 'app-1' };
  assert.equal(verifyIdToken({ idToken, ...opts }).claims.sub, 'sub-123');
  assert.equal(verifySignature(idToken, JWKS.keys[2]).claims.sub, 'sub-123');
  const [h, p, sig] = idToken.split('.');
  const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), sub: 'someone-else' })).toString('base64url');
  assert.throws(() => verifyIdToken({ idToken: `${h}.${changed}.${sig}`, ...opts }), { code: 'bad_signature' });
  assert.throws(() => verifySignature(`${h}.${changed}.${sig}`, JWKS.keys[2]), { code: 'bad_signature' });
});

test('verifyIdToken: the key has to fit the algorithm the token names, and alg none is refused', () => {
  const forged = (header, key, digest) => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const input = `${enc({ typ: 'JWT', ...header })}.${enc({ iss: ISSUER, aud: 'app-1', sub: 'x', iat: now, exp: now + 600 })}`;
    return `${input}.${key ? cryptoSign(digest, Buffer.from(input), key).toString('base64url') : 'AAAA'}`; // not empty: an empty signature is refused earlier
  };
  const noAlg = ({ alg, ...jwk }) => jwk; // a key set may leave "alg" out, then only kty and crv protect
  const [rsaKey, ecKey, edKey] = JWKS.keys.map(noAlg);
  const p384 = noAlg(jwkOf(generateKeyPairSync('ec', { namedCurve: 'P-384' }), 'ec-384', 'ES384'));
  const cases = [
    [forged({ alg: 'EdDSA', kid: 'rsa-1' }, rsa.privateKey, null), rsaKey, 'unknown_key'],
    [forged({ alg: 'EdDSA', kid: 'rsa-1' }, rsa.privateKey, null), JWKS.keys[0], 'unknown_key'],
    [forged({ alg: 'EdDSA', kid: 'ec-1' }, ec.privateKey, null), ecKey, 'unknown_key'],
    [forged({ alg: 'RS256', kid: 'ed-1' }, ed.privateKey, null), edKey, 'unknown_key'],
    [makeIdToken({ alg: 'ES256', kid: 'ec-384' }), p384, 'unknown_key'],
    [forged({ alg: 'none', kid: 'ed-1' }), edKey, 'bad_token'],
    [forged({ alg: 'none', kid: 'ed-1' }).replace(/AAAA$/, ''), edKey, 'bad_token'],
    [forged({ alg: 'toString', kid: 'ed-1' }), edKey, 'bad_token'],
    [forged({ kid: 'ed-1' }), edKey, 'bad_token'],
  ];
  for (const [idToken, jwk, code] of cases) {
    assert.throws(() => verifyIdToken({ idToken, jwks: { keys: [jwk] }, issuer: ISSUER, clientId: 'app-1' }), { code });
    assert.throws(() => verifySignature(idToken, jwk), { code });
  }
});

test('verifyIdToken: a tampered payload, a wrong issuer, audience, nonce or an expired token are refused', async () => {
  const h = provider();
  const jwks = await fetchJwks({ discovery: await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl }), fetchImpl: h.fetchImpl });
  const good = makeIdToken({ nonce: 'n-1' });
  const [head, payload, sig] = good.split('.');
  const tampered = `${head}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), sub: 'someone-else' })).toString('base64url')}.${sig}`;
  assert.throws(() => verifyIdToken({ idToken: tampered, jwks, issuer: ISSUER, clientId: 'app-1' }), /does not verify/);
  assert.throws(() => verifyIdToken({ idToken: makeIdToken({ issuer: 'https://elsewhere.test' }), jwks, issuer: ISSUER, clientId: 'app-1' }), /issuer/);
  assert.throws(() => verifyIdToken({ idToken: makeIdToken({ clientId: 'other-app' }), jwks, issuer: ISSUER, clientId: 'app-1' }), /audience/);
  assert.throws(() => verifyIdToken({ idToken: makeIdToken({ claims: { nonce: 'n-1' } }), jwks, issuer: ISSUER, clientId: 'app-1', nonce: 'n-2' }), /nonce/);
  const old = Math.floor(Date.now() / 1000) - 3600;
  assert.throws(() => verifyIdToken({ idToken: makeIdToken({ now: old }), jwks, issuer: ISSUER, clientId: 'app-1' }), /expired/);
  assert.doesNotThrow(() => verifyIdToken({ idToken: makeIdToken({ now: old }), jwks, issuer: ISSUER, clientId: 'app-1', now: new Date((old + 300) * 1000) }), 'a caller with a matching clock reads an otherwise-expired token only if exp allows it');
  assert.throws(() => verifyIdToken({ idToken: 'a.b', jwks, issuer: ISSUER, clientId: 'app-1' }), /compact JWS/);
  assert.throws(() => verifyIdToken({ idToken: makeIdToken({ alg: 'RS256', kid: 'nope' }), jwks, issuer: ISSUER, clientId: 'app-1' }), /no key for kid "nope"/);
});

test('decodeJwt: parts decode; a broken payload is named', () => {
  const { claims } = decodeJwt(makeIdToken());
  assert.equal(claims.sub, 'sub-123');
  assert.throws(() => decodeJwt('x.not-json.y'), /not JSON/);
});

// --- userinfo and refresh ------------------------------------------------------------------------

test('userinfo: the bearer token rides in the header; no sub is refused', async () => {
  const h = provider();
  const discovery = await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl });
  const who = await userinfo({ discovery, accessToken: 'at-1', fetchImpl: h.fetchImpl });
  assert.equal(who.sub, 'sub-123');
  const call = h.calls.find((c) => c.path === '/userinfo');
  assert.equal(call.headers.authorization, 'Bearer at-1');
  await assert.rejects(userinfo({ discovery, accessToken: 'nope', fetchImpl: h.fetchImpl }), (e) => e instanceof OidcError && e.status === 401);
  const empty = provider({ userinfoBody: { email: 'x@example.test' } });
  const d2 = await discover({ issuerBase: ISSUER, fetchImpl: empty.fetchImpl });
  await assert.rejects(userinfo({ discovery: d2, accessToken: 'at-1', fetchImpl: empty.fetchImpl }), /has no "sub"/);
});

test('refresh: grant_type=refresh_token with the client id; a wrong refresh token is refused', async () => {
  const h = provider({ tokens: { refreshToken: 'rt-1' } });
  const discovery = await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl });
  const tokens = await refresh({ discovery, clientId: 'app-1', refreshToken: 'rt-1', fetchImpl: h.fetchImpl });
  assert.equal(tokens.access_token, 'at-2');
  assert.equal(tokens.refresh_token, 'rt-2');
  await assert.rejects(refresh({ discovery, clientId: 'app-1', refreshToken: 'rt-wrong', fetchImpl: h.fetchImpl }), /unknown refresh token/);
});

// --- usage errors --------------------------------------------------------------------------------

test('calling commands without their inputs is a UsageError with one sentence', async () => {
  const h = provider();
  const discovery = await discover({ issuerBase: ISSUER, fetchImpl: h.fetchImpl });
  assert.throws(() => beginSignIn({ discovery, clientId: 'app-1' }), /redirectUri/);
  assert.throws(() => beginSignIn({ clientId: 'a', redirectUri: 'b' }), /discovery/);
  await assert.rejects(exchangeCode({ discovery, clientId: 'app-1', code: 'c', redirectUri: 'r', verifier: '' }), /needs verifier/);
  await assert.rejects(userinfo({ discovery, accessToken: '' }), /needs accessToken/);
  await assert.rejects(refresh({ discovery, clientId: 'app-1' }), /needs refreshToken/);
  await assert.rejects(fetchJwks({}), /needs the discovery document/);
  await assert.rejects(exchangeCode({ discovery: { token_endpoint: 'https://x' }, clientId: 'a', code: 'c', redirectUri: 'r', verifier: 'v', fetchImpl: async () => ({ status: 302, headers: { get: () => null }, text: async () => '' }) }), /redirect/);
});
