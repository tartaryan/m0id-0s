# Changelog

## vol.1 — 2026-12-25

The first public release of m0id OS.

- `use-moid` CLI (`packages/moid`, 0.2.3 on npm): log in with a code, see who a key is, your mots, keys (names only), balance, usage and prices.
- `mot3r` installer and stdio bridge (`packages/mot3r`, 0.3.4 on npm): wires the hosted MCP gate into Claude Code, Claude Desktop, Cursor and VS Code.
- `moid-oidc`: the "Sign in with m0id" client SDK (PKCE, code exchange, token check, userinfo, refresh). Not on npm yet.
- `moid-api` and `mo-core`: shared parsers for hub answers and the catalog of tool names. Data and checks only.
- Examples for Node.js, Python and curl, and a "Sign in with m0id" sample app.
