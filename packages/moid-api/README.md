# moid-api

One contract for the mot hub's answers to a key (`Bearer mot_*`): parsers and types shared by the **use-moid CLI** (`packages/moid`) and **@mo/frame** (`mo_tor`). Both render the same endpoints, so both read the shapes from here — never two copies.

One file, `contract.mjs`. No dependencies. Node.js 18 or newer. MIT. Not published.

## Endpoints covered

| Parser | Endpoint | Shape source |
|---|---|---|
| `parseLines(json)` | `GET /v1/lines` | `m0s.lines_list` (db/migrations/132) |
| `parseKeys(json)` | `GET /v1/keys` | `m0s.keys_list` (132; root key lists) |
| `parseBalance(json)` | `GET /v1/balance` | billing routes, hub shape + dollar aliases |
| `parseUsage(json)` | `GET /v1/usage` | `{ group_by, rows: [{ grp, quantity, amount_micros, events }] }` |
| `parsePricing(json)` | `GET /v1/pricing` | items / scheduled / unmeasured |

Helpers: `usageRange({from,to}, now)` (the query dates), `motAddress(handle)` (`front` → `front@mot.email`), `usd(micros)`, `stripSecretRows(rows)`.

Every parser returns a typed view plus `raw` (the hub answer, untouched), or throws `ApiContractError` naming the endpoint. TypeScript hosts import `moid-api/types` (`types.d.ts` mirrors the contract: `Mot`, `KeyRow`, `Balance`, `UsageRow`, `PricingItem`, …).

## LEDGER rule

`/v1/keys` is the treasury of keys: **names, prefixes, kinds and states only — never values, never amounts.** `parseKeys` runs `stripSecretRows` before anything leaves the file: value-carrying fields (`key`, `plain`, `secret`, `token`, `value`, `hash`) are dropped and counted as `withheld`, and anything key-shaped longer than a prefix is rewritten to `<withheld>`. Money fields (`spend_*`, caps) are not carried into the view at all. A sabotaged or changed hub answer cannot reach a screen — the sabotage test proves it.

## mom (memory)

`/v1/lines/me/memory/*` answer `gateway_only`: they are executed by the MCP gateway, not a public REST surface, so there is no REST contract here. Consumers go through the gate (`mRAG_search` / `mRAG_ingest` at `mcp.m0id.com/mcp`) — the CLI does this in `packages/moid`.

## Consumers

- `packages/moid` (CLI) — v0.2 keeps its own copy until this package ships; then it reads from here.
- `@mo/frame` (mo_tor) — renders mots / LEDGER / balance / usage from the same views.

## Example

```js
import { parseLines, parseKeys, usd } from 'moid-api';

const lines = parseLines(await fetchJson('/v1/lines', { key }));
lines.mots[0].address;        // "front@mot.email"
lines.mots[0].pulse;          // "live" | "quiet" | "offline"

const ledger = parseKeys(await fetchJson('/v1/keys', { rootKey }));
ledger.withheld;              // > 0 means the hub tried to hand over values; show the count, never the content
```
