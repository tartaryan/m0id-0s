# mo-core

The `mo.core/v1` contract: one list of tool names for the whole frame, one name per action. The core names no product. Each product that runs the core has one brand file: which core names it serves, the older names that keep working there, and the few tools only that product has. Data and checks only. Not published to npm.

| File | What |
|---|---|
| `catalog.json` | the brand-neutral core: modules, statuses, prefixes, and per tool the canonical name, module, status and a one-sentence summary |
| `brands/<brand>.json` | one product: its surfaces, `serves` (core tools it serves as they are or under older names) and its own `prefixes` and `tools`, if any |
| `validate.mjs` | `loadCatalog()` composes the core and every brand file; `validateCore()`, `validateBrand()`, `validateCatalog()`, `validateAll()`, `resolveName()`, `buildIndex()`; pure, no I/O except the `load*` functions |
| `drift.mjs` | pure comparison of the composed catalog with tool names read from code |
| `test/` | `node:test`, no network: conformance rules and one sabotage case per rule |

```bash
pnpm test                 # from the repository root: includes this package
pnpm check:mo-core        # compares the catalog with sources named in a local config (read-only; --help)
```


A brand file names its product and the older names that product still serves: an alias is only useful if it says where the old name lives. Those names stay in `brands/`; do not copy them into the public docs.
