# Changelog

## 0.2.3 — 14.12.2026

- After wiring, moid says what to tell your agent first: `Call mIRC_list on moid.` A key from the code login is your m0tor's own line key, so the agent works without an attach step; the gate's MCP instructions now say the same.
- Every hint names the package that is on npm: `npx use-moid …` (it said `npx moid …`, which npm does not have).
- "Get a key" points to the activation page that exists: https://api.m0id.com/activate.

## 0.2.2 — 13.12.2026

- `install --dry-run` hides every key-shaped value in the files it shows, not only the m0id key. Before, a preview of a config that held other servers printed their keys in clear text. The preview no longer shows the values of other servers' entries at all: only the m0id entry (key hidden) and the names of the rest, which stay unchanged.
- Claude Desktop on Windows: when the app keeps its data in `%LOCALAPPDATA%\Claude-Data\<install id>` (the old folder holds only a `.user-data-left` marker), install writes the config the app actually reads.
- Claude Code is found in `~/.local/bin` (where its own installer puts `claude.exe`) even when that folder is not on PATH.
- `moid --version` and the user-agent say the package version again (0.2.1 shipped saying 0.2.0).

## 0.2.1 — 12.12.2026

- m0id registered as a standard (v0.1) dated 12.12.2026.
- README and package metadata name the OIDC issuer (https://api.m0id.com) and the MCP endpoint (https://mcp.m0id.com/mcp).
- No behaviour change in the CLI.
