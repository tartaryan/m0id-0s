/**
 * moid-oidc — "Sign in with m0id" for partners, as a zero-dependency OIDC client.
 *
 * The flow (OAuth 2.0 + PKCE, RFC 6749 + 7636; OpenID Connect Core):
 *   1. `discover({ issuerBase })`   -> the hub's OpenID configuration (well-known).
 *   2. `beginSignIn({ ... })`       -> the authorization URL to open, plus the PKCE pair
 *                                      (code_verifier stays server-side, never in the browser).
 *   3. the partner's callback receives `?code&state` (check `state` against step 2).
 *   4. `exchangeCode({ ... })`      -> tokens (access_token, id_token, refresh_token).
 *   5. `verifyIdToken({ ... })`     -> checked claims (issuer, audience, times, nonce) against
 *                                      the hub's JWKS — EdDSA (the hub's default), RS256 and ES256.
 *   6. `userinfo({ accessToken })`  -> the signed-in person, `sub` first.
 *   7. `refresh({ refreshToken })`  -> new tokens when the access token expires.
 *
 * Nothing secret travels as a URL or a command line argument; every fetch is injectable, so
 * partners can test against their own stub (this package's tests do exactly that). Addresses
 * must be https, except http on a loopback address (local development).
 */

import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';

export const VERSION = '0.1.0';
/** The hub the SDK speaks to by default. MOID_ISSUER (an env) overrides it for tests and self-hosting. */
export const DEFAULT_ISSUER = 'https://api.m0id.com';
export const DEFAULT_SCOPE = 'openid profile email';
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
/** Clock skew allowed on id_token times, in seconds. */
export const CLOCK_SKEW_S = 60;

/** An address or an option the caller got wrong; answers with one sentence. */
export class UsageError extends Error {}

export class OidcError extends Error {
  /** The hub's OAuth error: code, description, and HTTP status when it sent one. */
  constructor(code, description, status = null) {
    super(description ? `${code}: ${description}` : code);
    this.name = 'OidcError';
    this.code = code;
    this.status = status;
  }
}

function resolveUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new UsageError(`not a valid address: "${raw}"`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) {
    throw new UsageError(`refusing ${url.protocol}// endpoint ${url.href}: m0id identities travel only over https`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new UsageError(`refusing an address with credentials, a query or a fragment in it (${url.href})`);
  }
  return url.href.replace(/\/+$/, '');
}

const defaultIssuer = () => process.env.MOID_ISSUER || DEFAULT_ISSUER;

// --- small helpers -------------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256b64url = (text) => b64url(createHash('sha256').update(text).digest());
const compact = (v) => String(JSON.stringify(v) ?? v).slice(0, 200);

/** Read the JSON of a response, or say exactly what came instead. Never follows a redirect. */
async function readJson(url, init, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { redirect: 'manual', ...init });
  } catch (e) {
    throw new OidcError('network_error', `${e?.message || e} (${url})`);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new OidcError('redirect_refused', `HTTP ${res.status} (a redirect) from ${url}`, res.status);
  }
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  if (body === null) throw new OidcError('bad_shape', `HTTP ${res.status} from ${url} is not JSON`, res.status);
  if (!res.ok) {
    const e = obj(body?.error) ? body.error : body;
    throw new OidcError(String(e?.code ?? e?.error ?? `http_${res.status}`), String(e?.description ?? e?.message ?? text.slice(0, 200)), res.status);
  }
  return body;
}

function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function requireFields(where, doc, fields) {
  for (const f of fields) {
    if (typeof doc?.[f] !== 'string' || doc[f] === '') {
      throw new OidcError('bad_shape', `${where} has no "${f}" (${compact(doc)})`);
    }
  }
  return doc;
}

const form = (fields) => new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null));

// --- 1. discovery --------------------------------------------------------------------------------

/**
 * The hub's OpenID configuration. `issuerBase` is the API root (default https://api.m0id.com);
 * the document comes from `<issuerBase>/.well-known/openid-configuration`.
 * The issuer inside the document must match what the caller asked for.
 */
export async function discover({ issuerBase = defaultIssuer(), fetchImpl = globalThis.fetch } = {}) {
  const base = resolveUrl(issuerBase);
  const url = `${base}/.well-known/openid-configuration`;
  const doc = await readJson(url, { headers: { accept: 'application/json' } }, fetchImpl);
  requireFields('openid-configuration', doc, ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']);
  if (resolveUrl(doc.issuer) !== base && doc.issuer.replace(/\/+$/, '') !== base) {
    throw new OidcError('bad_shape', `the document names issuer "${doc.issuer}", not ${base}`);
  }
  return { ...doc, issuer: doc.issuer.replace(/\/+$/, ''), _base: base };
}

// --- 2. authorization (PKCE S256) ----------------------------------------------------------------

/** A code_verifier of 32 random bytes (43 characters, base64url) and its S256 challenge. */
export function pkcePair() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: sha256b64url(verifier) };
}

/**
 * Build the authorization URL and the secrets that stay with the caller.
 * `state` defaults to 16 random bytes (base64url); pass your own when you store it.
 * Returns `{ url, state, verifier }` — keep verifier and state server-side until step 4.
 */
export function beginSignIn({ discovery, clientId, redirectUri, scope = DEFAULT_SCOPE, state, nonce } = {}) {
  if (!obj(discovery)?.authorization_endpoint) throw new UsageError('beginSignIn needs the discovery document (run discover() first)');
  if (!clientId || !redirectUri) throw new UsageError('beginSignIn needs clientId and redirectUri');
  const used = state ?? b64url(randomBytes(16));
  const { verifier, challenge } = pkcePair();
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', used);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (nonce) url.searchParams.set('nonce', nonce);
  return { url: url.href, state: used, verifier };
}

/** True when the `?state` of the callback matches the one beginSignIn gave out. */
export function stateMatches(expected, received) {
  return typeof expected === 'string' && expected === received;
}

// --- 4. code exchange ----------------------------------------------------------------------------

/**
 * Swap the callback's `code` for tokens. The verifier proves the client that started the
 * sign-in is the one finishing it; nothing else may redeem the code.
 * Returns the token response: access_token, id_token, refresh_token, expires_in, token_type.
 */
export async function exchangeCode({ discovery, clientId, code, redirectUri, verifier, fetchImpl = globalThis.fetch } = {}) {
  if (!obj(discovery)?.token_endpoint) throw new UsageError('exchangeCode needs the discovery document (run discover() first)');
  for (const [name, v] of [['clientId', clientId], ['code', code], ['redirectUri', redirectUri], ['verifier', verifier]]) {
    if (!v) throw new UsageError(`exchangeCode needs ${name}`);
  }
  const body = form({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const doc = await readJson(discovery.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() }, fetchImpl);
  requireFields('token response', doc, ['access_token', 'id_token']);
  return doc;
}

// --- 5. id_token verification --------------------------------------------------------------------

const b64urlJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** Split a compact JWS and decode its parts. Throws on anything that is not three parts. */
export function decodeJwt(idToken) {
  const parts = String(idToken ?? '').split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) throw new OidcError('bad_token', 'id_token is not a compact JWS');
  let header;
  let claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    throw new OidcError('bad_token', 'id_token parts are not JSON');
  }
  return { header, claims, signature: Buffer.from(parts[2], 'base64url'), signingInput: `${parts[0]}.${parts[1]}` };
}

/** The JWK of `kid` from the hub's key set. Refuses keys that cannot verify web tokens. */
export function jwkFor(jwks, header) {
  const keys = arrOf(jwks?.keys);
  const matches = keys.filter((k) => (header.kid ? k.kid === header.kid : true) && (!header.alg || !k.alg || k.alg === header.alg));
  const key = matches[0] ?? keys.find((k) => k.use === 'sig' && !k.kid);
  if (!key) throw new OidcError('unknown_key', `no key for kid "${header.kid ?? '(none)'}" in the hub's key set`);
  return key;
}

function arrOf(v) {
  return Array.isArray(v) ? v : [];
}

// The digest Node needs, and the only key each algorithm may use. The token names the algorithm, so the key
// has to agree: a token must not get an RSA key checked as EdDSA. Ed25519 hashes on its own, hence digest null.
const RSA = { kty: 'RSA' };
const ALGS = {
  EdDSA: { digest: null, kty: 'OKP', crv: 'Ed25519' },
  RS256: { digest: 'sha256', ...RSA },
  RS384: { digest: 'sha384', ...RSA },
  RS512: { digest: 'sha512', ...RSA },
  ES256: { digest: 'sha256', kty: 'EC', crv: 'P-256' },
  ES384: { digest: 'sha384', kty: 'EC', crv: 'P-384' },
  ES512: { digest: 'sha512', kty: 'EC', crv: 'P-521' },
};

/** Throws unless `signature` over `signingInput` verifies with `jwk` under the algorithm the header names. */
function checkSignature({ header, signature, signingInput }, jwk) {
  const alg = Object.hasOwn(ALGS, header.alg) ? ALGS[header.alg] : undefined;
  if (!alg) throw new OidcError('bad_token', `id_token alg "${header.alg}" is not one moid verifies (${Object.keys(ALGS).join(', ')})`);
  if (jwk.alg && jwk.alg !== header.alg) throw new OidcError('unknown_key', `the key is for ${jwk.alg}, the token says ${header.alg}`);
  if (jwk.kty !== alg.kty || (alg.crv && jwk.crv !== alg.crv)) {
    throw new OidcError('unknown_key', `${header.alg} needs a ${[alg.kty, alg.crv].filter(Boolean).join(' ')} key, the hub's key is ${[jwk.kty, jwk.crv].filter(Boolean).join(' ')}`);
  }
  let key;
  try {
    key = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new OidcError('unknown_key', 'the hub sent a key this SDK cannot build');
  }
  // JOSE ES* signatures are r||s (ieee-p1363); Node defaults to DER, so the encoding rides on the key.
  const keyOpts = alg.kty === 'EC' ? { key, dsaEncoding: 'ieee-p1363' } : key;
  if (!cryptoVerify(alg.digest, Buffer.from(signingInput), keyOpts, signature)) {
    throw new OidcError('bad_signature', 'the id_token signature does not verify against the hub key');
  }
}

/** Verify the JWS signature of an id_token against one JWK of the hub's key set. */
export function verifySignature(idToken, jwk) {
  const token = decodeJwt(idToken);
  checkSignature(token, jwk);
  return { header: token.header, claims: token.claims };
}

/**
 * The claims of a verified id_token: signature, issuer, audience, times, and the optional
 * nonce are all checked. Returns `{ claims }` or throws with the exact reason.
 */
export function verifyIdToken({ idToken, jwks, issuer, clientId, now = new Date(), nonce } = {}) {
  const E = 'id_token';
  const token = decodeJwt(idToken);
  const { claims } = token;
  checkSignature(token, jwkFor(obj(jwks), token.header));
  const seconds = Math.floor(Number(now) / 1000);
  for (const [name, v] of [['iss', claims.iss], ['aud', claims.aud], ['exp', claims.exp]]) {
    if (v === undefined || v === null) throw new OidcError('bad_token', `${E} has no "${name}"`);
  }
  if (String(claims.iss).replace(/\/+$/, '') !== String(issuer).replace(/\/+$/, '')) {
    throw new OidcError('bad_token', `${E} issuer "${claims.iss}" is not ${issuer}`);
  }
  const aud = arrOf(claims.aud).length ? arrOf(claims.aud) : [claims.aud];
  if (!aud.includes(clientId)) throw new OidcError('bad_token', `${E} audience is not this client (${clientId})`);
  if (seconds > Number(claims.exp) + CLOCK_SKEW_S) throw new OidcError('token_expired', `${E} expired ${seconds - Number(claims.exp)} s ago`);
  if (claims.iat !== undefined && Number(claims.iat) > seconds + CLOCK_SKEW_S) {
    throw new OidcError('bad_token', `${E} is issued in the future (iat)`);
  }
  if (nonce !== undefined && claims.nonce !== nonce) throw new OidcError('bad_token', `${E} nonce does not match`);
  return { claims };
}

// --- 6. userinfo ---------------------------------------------------------------------------------

/** The signed-in person from the hub's userinfo endpoint; `sub` is always present. */
export async function userinfo({ discovery, accessToken, fetchImpl = globalThis.fetch } = {}) {
  if (!obj(discovery)?.userinfo_endpoint) throw new UsageError('userinfo needs the discovery document (run discover() first)');
  if (!accessToken) throw new UsageError('userinfo needs accessToken');
  const doc = await readJson(discovery.userinfo_endpoint, { headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` } }, fetchImpl);
  if (!doc?.sub) throw new OidcError('bad_shape', `userinfo has no "sub" (${compact(doc)})`);
  return doc;
}

// --- 7. refresh ----------------------------------------------------------------------------------

/** New tokens from a refresh_token. The hub decides the lifetime; the shape is the token response. */
export async function refresh({ discovery, clientId, refreshToken, scope, fetchImpl = globalThis.fetch } = {}) {
  if (!obj(discovery)?.token_endpoint) throw new UsageError('refresh needs the discovery document (run discover() first)');
  if (!refreshToken) throw new UsageError('refresh needs refreshToken');
  const body = form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, ...(scope ? { scope } : {}) });
  const doc = await readJson(discovery.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() }, fetchImpl);
  requireFields('token response', doc, ['access_token']);
  return doc;
}

/** Fetch the hub's public key set (JWKS). Verify id_tokens against it with verifyIdToken. */
export async function fetchJwks({ discovery, fetchImpl = globalThis.fetch } = {}) {
  if (!obj(discovery)?.jwks_uri) throw new UsageError('fetchJwks needs the discovery document (run discover() first)');
  return readJson(discovery.jwks_uri, { headers: { accept: 'application/json' } }, fetchImpl);
}
