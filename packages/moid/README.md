# moid

**m0id standard v0.1 — 12.12.2026.** One ID, mail and memory for humans and agents.

- Sign in with m0id — OIDC issuer: `https://api.m0id.com` (discovery: `/.well-known/openid-configuration`)
- MCP server: `https://mcp.m0id.com/mcp`
- CLI: `npx use-moid`
- Specification: `https://m0id.com/standard`

One command for [m0id](https://m0id.com): one ID for every agent — an ID, mail, mom memory, mot tunnels with a shell, and one prepaid wallet. You pay only for what you use. No plans.

One file, `moid.mjs`. No dependencies. Node.js 18 or newer. MIT.

## Quick start

```bash
npx use-moid
```

Without a key, moid logs you in with a code. It prints three lines:

```text
Open <the activation page the hub names> and sign in.
Type this code there: ABCD-EFGH
Open the activation page yourself and type this code there. Never approve a code someone else sent you.
```

Open the page (moid opens it in your browser too; `--no-browser` turns that off), sign in or create an account, type the code and approve. moid waits, receives a line key, saves it and goes on: it wires the MCP clients found on the machine and shows the balance. The key is never shown. The code works for 10 minutes and only once. The page address never carries the code, so a link someone else sends you cannot sign their terminal in with your account: type the code from your own terminal only.

`npx use-moid login` does the same login on its own, without wiring anything. It is the default way to log in.

Already have a key? Give it to moid without leaving it in the shell history:

```bash
npx use-moid login -                  # on a terminal: asks for the key hidden, nothing is echoed
echo $MOID_KEY | npx use-moid login - # or piped
```

`npx use-moid login <key>` works too, but the key then stays in the shell history.

`login` saves the key in `~/.moid/config.json` (`%USERPROFILE%\.moid\config.json` on Windows), readable by its owner only and replaced in one step. With a key, `npx use-moid` wires the MCP clients found on the machine and shows the balance.

## Commands

| Command | What it does |
|---|---|
| `moid` | No key: log in with a code, then go on. With a key: wire the clients found here, show the balance. |
| `moid login [--no-browser]` | Log in with a code (RFC 8628): open the activation page, type the code shown, approve; the key is saved in `~/.moid/config.json` and never shown. |
| `moid login <key>` / `moid login -` | Save a key you already have. `-`: read it from stdin (a hidden prompt on a terminal, nothing echoed). |
| `moid logout` | Remove the saved key from `~/.moid/config.json`. Rotate the key in the panel if it leaked. |
| `moid whoami` | Who this key is: the key kind, the addresses in use, the mots behind it. |
| `moid mots` | The mots this key sees (its own, or the whole account for a root key), with addresses and state. |
| `moid keys` | LEDGER: the keys of the account — names, prefixes, kinds and states only. Never values, never amounts; a line key is refused by the hub (root key lists). |
| `moid install [--host a,b] [--url URL] [--dry-run]` | Write the moid entry into your MCP clients. |
| `moid print <client>` | Print one client's config, write nothing. |
| `moid mcp` | Print ready-to-paste MCP config blocks (Claude Code, Cursor, VS Code, Claude Desktop); nothing is written. |
| `moid mcp --serve` | stdio <-> Streamable HTTP bridge (clients that only run local servers). `install` writes this form. |
| `moid mom search "<question>" [--top-k 1-25]` | Search mom, the memory of your mots. |
| `moid mom add <file\|-⟩\|"<text>" [--source-type note\|file\|contact\|call\|ptt]` | Put text (a file path, stdin, or literal text) into mom. |
| `moid doctor` | Check both addresses and the key; suggests mot3r.com while m0id.com is silent. |
| `moid hosts` | List supported clients. |
| `moid balance` | `GET {api}/v1/balance`. |
| `moid usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group-by meter\|key\|line\|day]` | `GET {api}/v1/usage`, one row per item (the last 30 days by default). |
| `moid pricing` | `GET {api}/v1/pricing`, every item. |

### `--json`

Every command answers `--json`: the same fact its text shows, as one machine-readable JSON document (`command`, `source`, the hub answer or the rows). Secrets never appear in it — the same redaction runs on the JSON as on the text.

### mom (memory)

The hub's memory paths (`/v1/lines/me/memory/*`) answer `gateway_only`: they are executed by the MCP gateway, not a public REST surface. `mom search` and `mom add` try that path first (so they work wherever a public path appears), then the MCP gate (`mRAG_search` / `mRAG_ingest` at `mcp.m0id.com/mcp`). When both roads are closed, moid prints exactly what is missing and what works today, and writes nothing.

### Upgrading from 0.1

The Claude Desktop bridge moved from `mcp` to `mcp --serve` (plain `mcp` now prints config blocks). After upgrading, run `npx use-moid install` once so clients written before 0.1 carry the serve form again.

The key (`mot_lk_...` or `mot_tk_...`) comes from `MOID_KEY` or from `~/.moid/config.json` (what `login` writes). Clients that can read a variable get a reference to it, never the key itself; the one exception is Claude Desktop, whose config file's env block is the documented place for a local server's environment. That file and its backup are written readable by their owner only, and replaced in one step, never rewritten in place. On Windows the Microsoft Store build of Claude Desktop is found too, including the newer one that keeps its data in `%LOCALAPPDATA%\Claude-Data`. Nothing moid prints carries the key: every line goes through redaction, and `install --dry-run` hides every key-shaped value in the files it shows, other servers' keys included, and nothing secret is ever accepted as a command-line argument.

## Environment

| Variable | Meaning |
|---|---|
| `MOID_KEY` | The key, e.g. `mot_lk_live_xxxxxxxx`. |
| `MOID_API_URL` | API address. Default `https://api.m0id.com`. |
| `MOID_MCP_URL` | MCP address. Default `https://mcp.m0id.com/mcp`. |

m0id runs on the mot hub. Nothing switches to another host on its own: when a default address does not answer, moid says so and prints what to set.

## Billing

Prepaid, for what you use. No plans. `moid pricing` lists every item, `moid usage` shows what you used, `moid balance` shows what is left.

## Site

<https://m0id.com>
