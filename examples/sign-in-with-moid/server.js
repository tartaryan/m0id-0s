#!/usr/bin/env node
// examples/sign-in-with-moid — a minimal "Sign in with m0id" page on plain node:http.
//
//   MOID_ISSUER=https://api.m0id.com OIDC_CLIENT_ID=m0id_cl_... node server.js
//   -> open http://127.0.0.1:8787/ and press the button.
//
// One file, no dependencies; the SDK comes from the sibling package in this repository
// (../..//packages/moid-oidc/sdk.mjs). Outside the repository: `npm i moid-oidc` and
// import 'moid-oidc'. Client registration: `moid oidc register --name ... --redirect ...`
// (the hub takes it from a panel session today; see packages/moid).
import { createServer } from 'node:http';
import { beginSignIn, discover, exchangeCode, fetchJwks, stateMatches, userinfo, verifyIdToken } from '../../packages/moid-oidc/sdk.mjs';

const PORT = Number(process.env.PORT || 8787);
const ISSUER = process.env.MOID_ISSUER || 'https://api.m0id.com';
const CLIENT_ID = process.env.OIDC_CLIENT_ID;
const REDIRECT_URI = process.env.OIDC_REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`;

if (!CLIENT_ID) {
  console.error('Set OIDC_CLIENT_ID (register: moid oidc register --name "<name>" --redirect <uri>).');
  process.exit(2);
}

/** state -> verifier, while the sign-in is in flight; process memory only. */
const flights = new Map();

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{background:#000;color:#f2f2f2;font:16px/1.5 ui-monospace,Consolas,monospace;display:grid;place-items:center;height:100vh;margin:0}
main{border:1px solid #333;border-radius:18px;padding:32px 40px;text-align:center}a,button{color:#20c568;font:inherit;background:none;border:1px solid #20c568;border-radius:999px;padding:10px 24px;cursor:pointer;text-decoration:none}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;

const discovery = await discover({ issuerBase: ISSUER });
const jwks = await fetchJwks({ discovery });

createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('m0id', `<p>One identity for your agents.</p><form action="/signin" method="get"><button>Sign in with m0id</button></form>`));
      return;
    }
    if (url.pathname === '/signin') {
      const started = beginSignIn({ discovery, clientId: CLIENT_ID, redirectUri: REDIRECT_URI });
      flights.set(started.state, started.verifier);
      res.writeHead(302, { location: started.url });
      res.end();
      return;
    }
    if (url.pathname === '/callback') {
      const state = url.searchParams.get('state');
      const verifier = flights.get(state ?? '');
      flights.delete(state ?? '');
      if (!stateMatches(state, url.searchParams.get('state') ?? '') || !verifier) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page('m0id', '<p>Unknown sign-in state; start again.</p>'));
        return;
      }
      const tokens = await exchangeCode({ discovery, clientId: CLIENT_ID, code: url.searchParams.get('code'), redirectUri: REDIRECT_URI, verifier });
      const { claims } = verifyIdToken({ idToken: tokens.id_token, jwks, issuer: discovery.issuer, clientId: CLIENT_ID });
      const who = await userinfo({ discovery, accessToken: tokens.access_token });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Signed in', `<p>mo identity: <b>${String(claims.sub ?? who.sub)}</b></p><p>${String(who.email ?? claims.email ?? '')}</p>`));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page('m0id', '<p>Not here.</p>'));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page('m0id', `<p>${String(e?.message || e).replace(/[<>&]/g, ' ')}</p>`));
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`sign-in-with-moid on http://127.0.0.1:${PORT}/ (issuer ${ISSUER}, redirect ${REDIRECT_URI})`);
});
