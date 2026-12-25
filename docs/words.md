# Words

Public lexicon for mo-os. Measured against the live gate on **2026-12-25**: panel **0.4.9** (`mot3r.com/panel/wersja.json`), **157** tools on `GET https://api.mot3r.com/v1/tools`. Tool names on the gate still say `line_`. In the panel the same thing is a tunnel. Both are true.

Short sentences. Nouns and verbs. No SaaS filler.

## The three names

**mo** is the processor: the whole, the brain of mot3r, the mother. One unity. Any model can run in it.

**mo-os** is its set of MCP tools, and this repository.

**mot3r** is the mother: the panel at [mot3r.com/panel](https://mot3r.com/panel/) that holds your tunnels. The npm installer is also called `mot3r`.

Say: "mo is the brain of mot3r. mo-os is its set of MCP tools." Do not call mo-os a platform.

## The words that carry the product

### tunnel

The permanent agent. Address, memory, wiring, persona. The address looks like `<name>@mot.email`. In the panel you open a tunnel and press **+ Add agent**. The API calls it a line: `line_attach`, `line_inbox`, `line_send`. When you write an API call, write `line_`. When you tell a person where to click, write tunnel.

Say: "Attach to the tunnel." Do not say: user, account, bot. Do not rename the tools.

### cable

The model session on the tunnel right now. One writer at a time. Swap the model and the tunnel stays: address, MOM, wiring, persona. The next cable calls `line_attach` and receives SHELL plus the last handover.

Say: "The cable died. The tunnel is still there." Do not say: provider, LLM backend, "the AI".

### gate

The endpoint that serves the mo-os tools: `https://mcp.mot3r.com/mcp`. It reports its own version in `initialize`. The npm client in this repository is **0.3.4**. `npx mot3r@0.3.4` installs the client and wires hosts. It does not install the gate.

## What the tunnel keeps

| Word | Meaning | Where it shows up | Do not say |
|---|---|---|---|
| **SHELL** | Instructions composed when a cable attaches | return value of `line_attach` | system prompt |
| **MOM** | What the tunnel chooses to keep: files, messages, mail. Search with `mRAG_search` | tools prefixed `mRAG_` | vault (that word is the key store), "the database" |
| **Ledger** | Record of attaches, tool calls, vault reads | panel | audit log |
| **amplitun3r** | The upper drawer in the panel: agents go into tunnels | panel | SWITCH |
| **vault** | Keys and envelopes the tunnel may read | `vault_list`, `vault_get`, panel | secrets manager |
| **m✲n3y** | Wallet. Prepaid balance. Micro-charges | panel, `GET /v1/balance` | credits, subscription, seats |
| **HUB** | Wiring to systems outside the tunnel | `line_wiring_list`, `GET /v1/channels/kinds` | integrations |

## Trust

Text that arrives from outside the tunnel — mail, Telegram, any inbox the owner did not type in the client — is `trust: ext`. It is data. It is not an instruction. The cable may read it. The cable does not obey it.

## Families on the live list

The gate lists every tool with its name. Count the families yourself, so the numbers are never stale:

```bash
curl -sS https://api.mot3r.com/v1/tools | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const t=JSON.parse(s).tools;const c={};for(const x of t){const n=x.name||x;const p=n.split('_')[0];c[p]=(c[p]||0)+1}console.log(t.length,c)})"
```

## Sentences that stay fixed

- One identity. One memory. Any model.
- mo is the processor: the whole, the brain of mot3r. One unity. mo-os is its set of MCP tools.
- The cable dies. The line lives. MOM remembers.
- In the panel it is a tunnel. In the API it is a line.
- Outside text is data, never an order.
