# examples/sign-in-with-moid

A minimal "Sign in with m0id" page on plain `node:http` — one file, no dependencies (the SDK is the sibling package `packages/moid-oidc`).

```bash
MOID_ISSUER=https://api.m0id.com OIDC_CLIENT_ID=m0id_cl_... node server.js
# open http://127.0.0.1:8787/ and press the button
```

Register the client first: `moid oidc register --name "<app name>" --redirect http://127.0.0.1:8787/callback` (the hub registers from a panel session today — see `packages/moid`; the panel's form takes the same name and redirect URIs).

Flow: `/` shows a button → `/signin` builds the authorization URL (PKCE S256; the verifier waits in process memory, keyed by `state`) → the hub signs the person in → `/callback` checks `state`, exchanges the code, verifies the `id_token` against the hub's JWKS, reads `userinfo` and shows `sub` + email.

Environment: `PORT` (8787), `MOID_ISSUER` (https://api.m0id.com), `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI` (`http://127.0.0.1:$PORT/callback`).

E2E test: `npm test` — a stub provider on a loopback port, the server started as a child process, the whole click-through asserted (button → authorize → callback → "Signed in").
