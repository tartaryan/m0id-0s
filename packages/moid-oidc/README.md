# moid-oidc

**Sign in with m0id** — an OIDC client SDK for partners. Authorization with PKCE (S256), code exchange, userinfo, `id_token` verification against the hub's JWKS (EdDSA, RS256, ES256 and friends), refresh.

One file, `sdk.mjs`. No dependencies. Node.js 18 or newer. MIT. Not published yet.

## Sign in with m0id in 10 lines

```js
import { discover, beginSignIn, exchangeCode, fetchJwks, verifyIdToken, userinfo } from 'moid-oidc';

const d = await discover({ issuerBase: 'https://api.m0id.com' });               // 1 well-known
const s = beginSignIn({ discovery: d, clientId, redirectUri });                 // 2 the URL + PKCE pair
// -> redirect the person to s.url; your callback gets ?code&state (check s.state)
const t = await exchangeCode({ discovery: d, clientId, code, redirectUri, verifier: s.verifier });
const j = await fetchJwks({ discovery: d });                                    // 3 the hub's keys
const { claims } = verifyIdToken({ idToken: t.id_token, jwks: j, issuer: d.issuer, clientId, nonce: s.nonce });
const who = await userinfo({ discovery: d, accessToken: t.access_token });      // 4 who signed in
console.log(who.sub, who.email, claims.name);
```

Register your app in the hub first (`moid oidc register --name <name> --redirect <redirect_uri>` — the `moid` CLI, v0.2+). The redirect URI is your `http://127.0.0.1:PORT/callback` in development; https in production.

## API

| Function | What it does |
|---|---|
| `discover({ issuerBase?, fetchImpl? })` | Read `<issuerBase>/.well-known/openid-configuration` (default `https://api.m0id.com`, `MOID_ISSUER` overrides); the issuer inside must match. |
| `beginSignIn({ discovery, clientId, redirectUri, scope?, state?, nonce? })` | The authorization URL with `response_type=code`, PKCE S256; returns `{ url, state, verifier }`. Keep `verifier` and `state` server-side, never in the browser. |
| `stateMatches(expected, received)` | Check the callback's `state`. |
| `exchangeCode({ discovery, clientId, code, redirectUri, verifier, fetchImpl? })` | Swap the code for tokens; the verifier proves it is the same client that started the sign-in. |
| `fetchJwks({ discovery, fetchImpl? })` | The hub's public key set. |
| `verifyIdToken({ idToken, jwks, issuer, clientId, now?, nonce? })` | Signature (EdDSA with Ed25519, RS256/384/512, ES256/384/512), issuer, audience, `exp`/`iat` (60 s skew), `nonce`. Returns `{ claims }`. |
| `userinfo({ discovery, accessToken, fetchImpl? })` | The signed-in person (`sub` always present). |
| `refresh({ discovery, clientId, refreshToken, scope?, fetchImpl? })` | New tokens from a refresh token. |

Helpers: `decodeJwt`, `pkcePair`, `jwkFor`, `verifySignature`.

Errors: `UsageError` (your call was wrong, one sentence) and `OidcError` (the provider said no — `.code`, `.description`, `.status`). Addresses must be https, except http on a loopback address for local development. Nothing secret is ever put in a URL: the verifier rides in the token request body only.

## Tests

`npm test` — a full stub provider (real RSA and EC keys, real signed tokens, the PKCE check the hub does) plus **one smoke test against the live hub**: discovery and JWKS only, no sign-in.
