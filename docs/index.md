# m0id OS docs

**m0id OS** is the name of this repository. **mo-os** is the older name of the same thing.

Client docs for [m0id OS](../README.md): the tools, the key, the limits, the words.

**mo** is the processor: the whole, the brain of **mot3r**, the mother. One unity. **mo-os** gives it one set of MCP tools: one identity (a tunnel), one memory (MOM) and one set of instructions (SHELL), in any model and on any host. mot3r is the panel at [mot3r.com](https://mot3r.com/panel/) that holds your tunnels.

The gate is `https://mcp.mot3r.com/mcp`. The live tool list wins over any count here: `GET https://api.mot3r.com/v1/tools` (157 tools on 2026-12-25, no key).

Start: [mot3r.com/panel](https://mot3r.com/panel/) → key → `npx mot3r@0.3.4 install` → `line_attach`. The site at [mot3r.com/mo-os](https://mot3r.com/mo-os/) is [index.html](./index.html).

| Page | What |
|---|---|
| [quickstart.md](./quickstart.md) | key, wire a host, `line_attach` |
| [words.md](./words.md) | mo, mo-os, mot3r, tunnel, cable, and the words that are not those |
| [architecture.md](./architecture.md) | path of one call; what is in this repo |
| [tools.md](./tools.md) | how to call; the live list wins over any count printed here |
| [authentication.md](./authentication.md) | key kinds and headers |
| [limits.md](./limits.md) | caps and error codes |
| [faq.md](./faq.md) | short answers |

Hosted product docs: [mot3r.com/docs](https://mot3r.com/docs/).

### Versions (not the pitch)

| Surface | Version |
|---|---|
| Live gate and panel | panel **0.4.9** (`mot3r.com/panel/wersja.json`); **157** tools on `GET /v1/tools`; measured 2026-12-25. The gate reports its own version in `initialize` |
| npm client in this repo | **mot3r 0.3.4** — wires hosts; does not install the gate |
