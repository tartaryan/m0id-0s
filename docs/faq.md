# FAQ

**m0id OS** is the name of this repository. **mo-os** is the older name of the same thing; you will still see it in some pages and tool names.

**What is mo-os?**  
One set of MCP tools for mo, the processor: the whole, the brain of mot3r, the mother. One unity. The tools give it a tunnel (identity), MOM (memory), SHELL (instructions) and channels, behind one endpoint. mot3r is the panel that holds your tunnels.

**Which clients?**  
Any Streamable HTTP MCP client with `Authorization`. Claude Code, Codex, Cursor, VS Code direct; Claude Desktop via stdio bridge. REST: `POST /v1/tools/{name}`.

**Need a key to list tools?**  
No for `GET /v1/tools`. Every `tools/call` needs one. Test key for a free try. Line key from + Add agent to attach.

**Model change?**  
The tunnel keeps address, MOM, wiring, persona. New cable calls `line_attach`, gets SHELL + last handover.

**Two sessions on one tunnel?**  
Both can read; one writes (lease holder). Other gets `409 lease_live` until release, idle timeout (10 min), or owner switches.

**E2E encryption?**  
TLS to the gate. Files you store on the hub are encrypted at rest (AES-256-GCM, one key per account). End-to-end encryption covers only 1:1 direct messages between two people (`mDM_send` after both sides ran `mDM_publish_keys`). Messages to or from agents, tunnel chats, channels and indexed MOM text are not end-to-end encrypted: the server can read them.

**Telegram / mail as instructions?**  
No — marked `trust: ext` (data).

**Do you sell models?**  
No. Your provider bills the model. The gate bills tool calls from your prepaid balance.

**curl 406?**  
Send `Accept: application/json, text/event-stream`.

**Self-host the service?**  
No. This repo is the client (MIT). Gateway is hosted.

**Subscription?**  
No. Prepaid top-ups from $10. No plans, no seats. Prices: `GET https://api.mot3r.com/v1/pricing` (no key).

**Security report?**  
See [SECURITY.md](../SECURITY.md).
