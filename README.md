# m0id OS

One ID for you and your agents: an identity, mail, memory and keys that work with any model and any host.

m0id OS is the open, MIT-licensed client side of [m0id](https://m0id.com): the command line tools, the SDKs and the tool catalog. The hosted service (the hub and the MCP gate) runs at `api.m0id.com` and `mcp.m0id.com` and is not in this repository.

## What works today

| Part | Folder | State |
|---|---|---|
| `use-moid` CLI | `packages/moid` | works, on npm as `use-moid` 0.2.3 |
| `mot3r` installer and stdio bridge | `packages/mot3r` | works, on npm as `mot3r` 0.3.4 |
| Sign in with m0id SDK | `packages/moid-oidc` | works from this repository, not on npm yet |
| Hub answer parsers | `packages/moid-api` | works from this repository, not published |
| Tool catalog | `packages/mo-core` | data and checks, not published |
| Examples | `examples/` | Node.js, Python, curl and a sign-in sample |

Five packages. Each one is a single JavaScript file with no runtime dependencies and needs Node.js 18 or newer.

## Quick start

From npm, no clone needed:

```bash
npx use-moid
```

Without a key it logs you in with a code. Open the page it names, sign in and type the code. The key is saved in `~/.moid/config.json` and never printed.

From a clone:

```bash
git clone https://github.com/tartaryan/m0id-0s.git
cd m0id-0s
node packages/moid/moid.mjs --help
node --test packages/moid/test/*.test.mjs
```

The tests run offline.

## Wire your agent

```bash
npx mot3r@0.3.4 install
```

It finds Claude Code, Claude Desktop, Cursor and VS Code on your machine and adds the gate to each one. Use `--dry-run` to see the change first.

## What is missing

We say it plainly, so you know what to expect:

- The SDK packages (`moid-oidc`, `moid-api`) are not on npm. Use them from a clone.
- There is no typed API contract and no TypeScript client here yet. They will come later as a separate public release, written from the public API description.
- The hub and the gate are a hosted service. You cannot run them yourself from this repository.
- You need a key from the panel for anything beyond `--help` and the tests. A test key does not reach the line tools.
- Some docs still point to the older `mot3r.com` addresses and pages. Both addresses work.
- Releases and version numbers of the packages differ: each package keeps its own.

## Docs

- [Docs index](./docs/index.md)
- [Quickstart](./docs/quickstart.md)
- [Authentication](./docs/authentication.md)
- [Limits](./docs/limits.md)
- [Examples](./examples/README.md)

## License

MIT for the code. See [LICENSE](./LICENSE). The web fonts in `docs/fonts` are not covered by MIT: they stay under the SIL Open Font License 1.1, with each font's license file next to it ([docs/fonts](./docs/fonts/README.md)). Changes: [CHANGELOG.md](./CHANGELOG.md). Security reports: [SECURITY.md](./SECURITY.md).
