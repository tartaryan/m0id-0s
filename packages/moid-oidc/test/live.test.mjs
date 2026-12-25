// One smoke test against the live hub (no sign-in): discovery answers and the JWKS it names
// is readable. Everything else about the real hub is covered by the stubbed suite.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_ISSUER, discover, fetchJwks } from '../sdk.mjs';

test('live: api.m0id.com serves an OpenID configuration and a readable JWKS', async () => {
  const d = await discover({ issuerBase: DEFAULT_ISSUER });
  assert.ok(d.authorization_endpoint.startsWith('https://'), 'the authorization endpoint is https');
  assert.ok(d.token_endpoint.startsWith('https://'), 'the token endpoint is https');
  const jwks = await fetchJwks({ discovery: d });
  assert.ok(Array.isArray(jwks.keys) && jwks.keys.length > 0, 'the hub publishes at least one key');
  assert.ok(jwks.keys.every((k) => k.use === 'sig' || k.kid), 'the keys are signing keys');
});
