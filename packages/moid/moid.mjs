#!/usr/bin/env node
// moid - the command for m0id: one identity for your agents (an ID, mail, memory, mot tunnels, one prepaid wallet).
// MIT License, zero dependencies, Node.js >= 18. One file.
//
//   moid                     no key: log in with a code (below), then go on. With a key: wire the clients found here, show the balance
//   moid login [--no-browser] log in with a code: open the activation page, type the code there, the key is saved by itself
//   moid login <key> | -     save a key you already have in ~/.moid/config.json (- reads it from stdin, hidden on a terminal)
//   moid install [--host a,b] [--url URL] [--dry-run]   write the moid entry into your MCP clients
//   moid print <client>      print one client's config, write nothing
//   moid mcp                 stdio <-> Streamable HTTP bridge (clients that only run local servers)
//   moid doctor              check both addresses and the key; suggests mot3r.com while m0id.com is silent
//   moid hosts               list supported clients
//   moid balance             GET {api}/v1/balance
//   moid usage               GET {api}/v1/usage, one row per item
//   moid pricing             GET {api}/v1/pricing, every item
//
// m0id runs on the mot hub. The addresses default to api.m0id.com and mcp.m0id.com; MOID_API_URL and MOID_MCP_URL override them.
// Nothing switches to another host on its own: when a default address does not answer, moid says so and prints what to set.
// `doctor` checks the mot3r.com addresses before it suggests them.
//
// The key (mot_lk_ or mot_tk_) comes from MOID_KEY or from ~/.moid/config.json (what `login` writes). Clients that can read a
// variable get a reference to it, never the key itself. The one exception is Claude Desktop: it starts local servers from its
// config file, and that file's env block is the documented place for their environment (the installer says so when it writes it).
// Nothing this file prints carries the key: every line goes through redact() with the key in hand.
//
// Login with a code is RFC 8628 (device authorization) against {api}/v1/auth/device/start and /poll. The hub sends no
// address with the code in it on purpose: a person types the code on the activation page, so a link someone else sent
// cannot hand their terminal your key.

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync, chmodSync, statSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { join, dirname, delimiter, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

export const VERSION = '0.2.3';
export const DEFAULT_API = 'https://api.m0id.com';
export const DEFAULT_MCP = 'https://mcp.m0id.com/mcp';
/** The same hub under the name that answers today. Suggested when a default address is silent; used only when the caller sets it. */
export const FALLBACK_API = 'https://api.mot3r.com';
export const FALLBACK_MCP = 'https://mcp.mot3r.com/mcp';
export const KEY_ENV = 'MOID_KEY';
export const API_ENV = 'MOID_API_URL';
export const MCP_ENV = 'MOID_MCP_URL';
export const SERVER_NAME = 'moid';
export const KEY_PAGE = 'https://api.m0id.com/activate';
/** What to tell the agent after the restart: its first call that works with a key from the code login (no cable needed). */
export const FIRST_PROMPT = 'Call mIRC_list on moid.';
export const KEY_HIDDEN = '<value of MOID_KEY, hidden>';
export const VSCODE_INPUT = Object.freeze({ type: 'promptString', id: 'moid-key', description: 'm0id key (mot_...)', password: true });
const UTF8_BOM = new RegExp('^' + String.fromCharCode(0xfeff));

/** The first line of `npx use-moid` without a key, before the login with a code. */
export const ABOUT = 'm0id is one identity for your agents: an ID, mail, memory (mom), mot tunnels with a shell, and one prepaid wallet. You pay only for what you use. No plans.';

/** What `npx use-moid` says when the login with a code did not finish: how to try again, and the other way to give moid a key. */
export const NO_KEY = Object.freeze([
  'No key yet. Try again: npx use-moid login (you type a code on the activation page).',
  `Or get a key at ${KEY_PAGE} and give it to moid: npx use-moid login - (asks for it hidden, nothing is echoed) or set ${KEY_ENV}.`,
]);

// --- addresses ----------------------------------------------------------------------------------

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** An address or an option the caller got wrong. The command answers with the sentence and exit status 2. */
export class UsageError extends Error {}

/** One address, as text. Only https, except http on a loopback address (tests, local proxies). */
export function resolveUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new UsageError(`not a valid address: "${raw}"`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) {
    throw new UsageError(`refusing ${url.protocol}// endpoint ${url.href}: m0id keys travel only over https`);
  }
  if (url.username || url.password) {
    throw new UsageError(`refusing an address with a user or a password in it (${url.href}): m0id takes a bare address`);
  }
  if (url.search || url.hash) {
    throw new UsageError(`refusing an address with a query or a fragment in it (${url.href}): pass the whole path instead`);
  }
  return url.href.replace(/\/+$/, '');
}

/** The API root: MOID_API_URL, else https://api.m0id.com. No trailing slash. */
export function apiBase(env = process.env) {
  return resolveUrl(env[API_ENV] || DEFAULT_API);
}

/** The MCP endpoint: MOID_MCP_URL, else https://mcp.m0id.com/mcp. */
export function mcpUrl(env = process.env) {
  return resolveUrl(env[MCP_ENV] || DEFAULT_MCP);
}

const isDefault = (url, dflt) => resolveUrl(url) === dflt;
const hostOf = (url) => new URL(url).host;
const setBy = (env, name) => (env[name] ? ` (set by ${name})` : '');

/**
 * What to set to run on mot3r.com until m0id.com answers. Printed only after a default address did not answer;
 * moid never applies it itself.
 */
export function fallbackHint({ api = false, mcp = false } = {}) {
  const vars = [...(api ? [`${API_ENV}=${FALLBACK_API}`] : []), ...(mcp ? [`${MCP_ENV}=${FALLBACK_MCP}`] : [])];
  const ps = [...(api ? [`$env:${API_ENV}='${FALLBACK_API}'`] : []), ...(mcp ? [`$env:${MCP_ENV}='${FALLBACK_MCP}'`] : [])];
  return [
    'm0id.com did not answer. m0id runs on the mot hub, which also answers on mot3r.com. moid does not switch to it on its own.',
    `To run on mot3r.com until m0id.com answers, set ${api && mcp ? 'both addresses' : 'the address'} and run the command again:`,
    `  export ${vars.join(' ')}`,
    `  PowerShell: ${ps.join('; ')}`,
  ];
}

/** The same, in one line, for the bridge's JSON-RPC error. */
const MCP_HINT = `m0id.com did not answer. moid does not switch hosts on its own: to run on mot3r.com set ${MCP_ENV}=${FALLBACK_MCP} and run install again (npx use-moid doctor checks it).`;

// --- paths and key ------------------------------------------------------------------------------

/** Where configs live. MOID_USER_HOME and MOID_HOME exist for tests and portable setups. */
export function envPaths(env = process.env, plat = osPlatform()) {
  const home = env.MOID_USER_HOME || homedir();
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  return { home, appData, localAppData, xdg, plat, moidHome: env.MOID_HOME || join(home, '.moid') };
}

export const keyFile = (p) => join(p.moidHome, 'config.json');

/** A key is mot_<kind>_<rest>. Never returns the key. */
const KEY_RE = /^mot_([a-z]{2})_[A-Za-z0-9_]+$/;
const KINDS = { lk: 'line key (lk)', tk: 'test key (tk)', sk: 'root key (sk)' };

/** What a key looks like, by prefix. Never returns the key. */
export function keyKind(key) {
  const m = KEY_RE.exec(key || '');
  if (!m) return key ? 'unrecognised format' : 'not set';
  return KINDS[m[1]] || `mot key (${m[1]})`;
}

/** m0id is wired with a line key or a test key. A root key manages the account and the MCP endpoint refuses it. */
export function keyUsable(key) {
  return /^mot_(lk|tk)_[A-Za-z0-9_]+$/.test(key || '');
}

/**
 * The key in effect: MOID_KEY first, else ~/.moid/config.json. Never printed by anything that reads this.
 * `problem` is set when the saved file exists but cannot be used.
 */
export function loadKey(env = process.env, p = envPaths(env)) {
  const file = keyFile(p);
  const fromEnv = (env[KEY_ENV] || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env', file, problem: null };
  if (!existsSync(file)) return { key: '', source: 'none', file, problem: null };
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8').replace(UTF8_BOM, ''));
    const key = typeof doc?.key === 'string' ? doc.key.trim() : '';
    return key ? { key, source: 'file', file, problem: null } : { key: '', source: 'none', file, problem: `${file} has no key` };
  } catch (e) {
    return { key: '', source: 'none', file, problem: `${file} is not plain JSON (${e.message})` };
  }
}

/** Write the key where the moid command and the bridge read it. The file is replaced in one step and readable by its owner only. */
export function saveKey(p, key, now = new Date()) {
  mkdirSync(p.moidHome, { recursive: true, mode: 0o700 });
  const file = keyFile(p);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ key, saved_at: now.toISOString() }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {}
  return file;
}

// --- client catalogue ---------------------------------------------------------------------------

/** The config of the Microsoft Store build of Claude Desktop, when its package directory is the one that exists. */
function msStoreClaudeConfig(p) {
  try {
    const packages = join(p.localAppData, 'Packages');
    for (const d of readdirSync(packages)) {
      if (!/^Claude_/i.test(d)) continue;
      const file = join(packages, d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json');
      if (existsSync(dirname(file))) return file;
    }
  } catch {}
  return null;
}

/**
 * Newer Windows builds of Claude Desktop keep their data in %LOCALAPPDATA%\Claude-Data\<install id> and leave a
 * `.user-data-left.<install id>` marker in the folder they left. The config there is the one the app reads; a file
 * written next to the marker would be ignored while `doctor` still said "found".
 */
function movedClaudeConfig(p, leftDirs) {
  const base = join(p.localAppData, 'Claude-Data');
  const ids = [];
  for (const d of leftDirs) {
    try {
      for (const f of readdirSync(d)) {
        const m = /^\.user-data-left\.(.+)$/.exec(f);
        if (m && !ids.includes(m[1])) ids.push(m[1]);
      }
    } catch {}
  }
  try {
    for (const d of readdirSync(base)) if (/^claude_/i.test(d) && !ids.includes(d)) ids.push(d);
  } catch {}
  for (const id of ids) {
    if (/[\\/]|^\.\.?$/.test(id)) continue;
    const file = join(base, id, 'claude_desktop_config.json');
    if (existsSync(dirname(file))) return file;
  }
  return null;
}

const bearer = (ref) => ({ Authorization: `Bearer ${ref}` });

/** The server entry each client expects. Claude Desktop goes through the local stdio bridge in this file. */
export const HOSTS = {
  'claude-code': {
    title: 'Claude Code',
    kind: 'cli',
    command: (url) => ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', SERVER_NAME, url, '--header', `Authorization: Bearer \${${KEY_ENV}}`],
    note: `Claude Code expands \${${KEY_ENV}} from the environment when it starts; the key is not stored in its config.`,
  },
  'claude-desktop': {
    title: 'Claude Desktop',
    kind: 'json',
    path: ['mcpServers', SERVER_NAME],
    // The Store build keeps its config under %LOCALAPPDATA%\Packages; that copy is written when it is the one that exists.
    files: (p) => {
      if (p.plat === 'win32') {
        const standard = join(p.appData, 'Claude', 'claude_desktop_config.json');
        const store = msStoreClaudeConfig(p);
        const moved = movedClaudeConfig(p, [dirname(standard), ...(store ? [dirname(store)] : [])]);
        if (moved) return [moved];
        return store && !existsSync(dirname(standard)) ? [store] : [standard];
      }
      return [
        p.plat === 'darwin'
          ? join(p.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : join(p.xdg, 'Claude', 'claude_desktop_config.json'),
      ];
    },
    // The env block pins the address too, so the bridge runs against what install wrote, whatever the shell says later.
    // `mcp --serve` is the bridge; plain `mcp` prints client config blocks (0.2). Install writes the serve form.
    entry: (url, ctx) => ({
      command: ctx.node,
      args: [ctx.shim, 'mcp', '--serve'],
      env: { ...(ctx.key ? { [KEY_ENV]: ctx.key } : {}), [MCP_ENV]: url },
    }),
    note: 'Claude Desktop starts local (stdio) servers from its config file, so m0id runs through the moid bridge. Restart Claude Desktop to load it.',
  },
  cursor: {
    title: 'Cursor',
    kind: 'json',
    path: ['mcpServers', SERVER_NAME],
    files: (p) => [join(p.home, '.cursor', 'mcp.json')],
    entry: (url) => ({ url, headers: bearer(`\${env:${KEY_ENV}}`) }),
    note: `Cursor fills \${env:${KEY_ENV}} itself when it reads mcp.json.`,
  },
  vscode: {
    title: 'VS Code',
    kind: 'vscode',
    // The user-profile mcp.json ("MCP: Open User Configuration"), next to settings.json.
    files: (p) => [
      p.plat === 'win32'
        ? join(p.appData, 'Code', 'User', 'mcp.json')
        : p.plat === 'darwin'
          ? join(p.home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
          : join(p.xdg, 'Code', 'User', 'mcp.json'),
    ],
    entry: (url) => ({ type: 'http', url, headers: bearer(`\${input:${VSCODE_INPUT.id}}`) }),
    note: `VS Code asks for the key once (password prompt) and keeps it in its secret storage; mcp.json holds only \${input:${VSCODE_INPUT.id}}.`,
  },
  'vscode-insiders': {
    title: 'VS Code Insiders',
    kind: 'vscode',
    files: (p) => [
      p.plat === 'win32'
        ? join(p.appData, 'Code - Insiders', 'User', 'mcp.json')
        : p.plat === 'darwin'
          ? join(p.home, 'Library', 'Application Support', 'Code - Insiders', 'User', 'mcp.json')
          : join(p.xdg, 'Code - Insiders', 'User', 'mcp.json'),
    ],
    entry: (url) => HOSTS.vscode.entry(url),
    get note() {
      return HOSTS.vscode.note;
    },
  },
};

// --- config writers (pure: text in -> text out) -------------------------------------------------

/** Merge `value` at `path` into a JSON document. Throws on anything that is not a JSON object. */
export function mergeJson(text, path, value) {
  const src = (text ?? '').replace(UTF8_BOM, '');
  let doc = {};
  if (src.trim()) {
    try {
      doc = JSON.parse(src);
    } catch (e) {
      // The parser's own message quotes the file; only the position, as numbers, is passed on.
      const m = /line (\d+) column (\d+)/.exec(e?.message || '');
      const at = m ? `line ${Number(m[1])}, column ${Number(m[2])}` : /position (\d+)/.exec(e?.message || '') ? `position ${Number(/position (\d+)/.exec(e.message)[1])}` : '';
      throw new Error(`not plain JSON${at ? ` (${at})` : ''}; left untouched`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('top level is not a JSON object; left untouched');
  }
  let node = doc;
  for (const k of path.slice(0, -1)) {
    if (node[k] === undefined) node[k] = {};
    if (!node[k] || typeof node[k] !== 'object' || Array.isArray(node[k])) throw new Error(`"${k}" is not an object; left untouched`);
    node = node[k];
  }
  node[path[path.length - 1]] = value;
  return JSON.stringify(doc, null, 2) + '\n';
}

/** VS Code mcp.json: servers.<name> plus the input that holds the key (replaced by id, never duplicated). */
export function mergeVscode(text, name, entry, input = VSCODE_INPUT) {
  const doc = JSON.parse(mergeJson(text, ['servers', name], entry));
  if (doc.inputs !== undefined && !Array.isArray(doc.inputs)) throw new Error('"inputs" is not an array; left untouched');
  doc.inputs = [...(doc.inputs || []).filter((i) => !(i && i.id === input.id)), { ...input }];
  return JSON.stringify(doc, null, 2) + '\n';
}

/** Replace every occurrence of the key in a report string. */
export function redact(text, key) {
  return key && typeof text === 'string' ? text.split(key).join(KEY_HIDDEN) : text;
}

/** What stands in for a key that is not ours (another server's entry in a file install shows). */
export const FOREIGN_KEY_HIDDEN = '<a key, hidden>';

// Anything shaped like a key or a bearer token, whoever it belongs to: mot/m0id keys (mot_lk_, mot_tk_, mot_sk_),
// the older hub keys (m0s_lk_), mosADD keys (mosadd_sk_), and the common provider shapes. Before 0.2.2 a dry run
// printed the whole merged file, so `install --dry-run` on a machine whose ~/.cursor/mcp.json held three other
// servers showed their keys in clear text (13.12.2026).
// Second layer only (the dry run first shows no foreign value at all). No leading \b: a key right after `_` or a word
// character (`X_mot_lk_...`) is a key too.
const KEY_SHAPES =
  /(?:mot|m0s)_[a-z]{2}_[A-Za-z0-9_-]{8,}|mosadd_sk_[A-Za-z0-9_-]{8,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}/g;
const BEARER = /(Bearer\s+)([A-Za-z0-9._~+\/=-]{16,})/g;

/**
 * What a dry run shows of the merged file: our own entry, the NAMES of the other servers (kept as they are) and the
 * names of the other top-level settings. No value of anything that is not ours is printed.
 */
export function previewMerged(afterText, containerPath, name) {
  const doc = JSON.parse(afterText);
  let node = doc;
  for (const k of containerPath) node = node?.[k];
  const own = JSON.stringify(node?.[name], null, 2);
  const others = Object.keys(node || {}).filter((k) => k !== name);
  const settings = Object.keys(doc).filter((k) => k !== containerPath[0]);
  return [
    `${containerPath.join('.')}.${name} (written):`,
    own,
    others.length ? `other servers, left unchanged (values not shown): ${others.join(', ')}` : 'other servers: none',
    ...(settings.length ? [`other settings in the file, left unchanged (values not shown): ${settings.join(', ')}`] : []),
  ].join('\n');
}

/** Hide every key-shaped value in a report string, not only our own. References like ${env:MOID_KEY} stay. */
export function redactKeys(text) {
  return typeof text === 'string' ? text.replace(KEY_SHAPES, FOREIGN_KEY_HIDDEN).replace(BEARER, `$1${FOREIGN_KEY_HIDDEN}`) : text;
}

export function which(cmd, env = process.env) {
  const win = osPlatform() === 'win32';
  const exts = win ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase())] : [''];
  for (const dir of (env.PATH || env.Path || '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (statSync(join(dir, cmd + ext)).isFile()) return join(dir, cmd + ext);
      } catch {}
    }
  }
  return null;
}

/**
 * The `claude` command. Claude Code's own installer puts it in ~/.local/bin, which is often not on PATH (on Windows
 * above all), so a PATH lookup alone reported Claude Code as missing on a machine where it runs.
 */
export function findClaude(env = process.env) {
  const onPath = which('claude', env);
  if (onPath) return onPath;
  const p = envPaths(env);
  const win = p.plat === 'win32';
  const candidates = [
    join(p.home, '.local', 'bin', win ? 'claude.exe' : 'claude'),
    join(p.home, '.claude', 'local', win ? 'claude.exe' : 'claude'),
    ...(win ? [join(p.home, '.claude', 'local', 'claude.cmd'), join(p.appData, 'npm', 'claude.cmd')] : []),
  ];
  for (const f of candidates) {
    try {
      if (statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

/** Clients that look installed on this machine. */
export function detectHosts(env = process.env) {
  const p = envPaths(env);
  const found = [];
  if (findClaude(env) || existsSync(join(p.home, '.claude.json'))) found.push('claude-code');
  if (HOSTS['claude-desktop'].files(p).some((f) => existsSync(dirname(f)))) found.push('claude-desktop');
  if (existsSync(join(p.home, '.cursor'))) found.push('cursor');
  if (which('code', env) || existsSync(dirname(HOSTS.vscode.files(p)[0]))) found.push('vscode');
  if (which('code-insiders', env) || existsSync(dirname(HOSTS['vscode-insiders'].files(p)[0]))) found.push('vscode-insiders');
  return found;
}

function shellQuote(a) {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

/** Render one client's config as text (what `moid print` shows and what install writes). */
export function renderHost(id, { url = DEFAULT_MCP, ctx = {} } = {}) {
  const h = HOSTS[id];
  if (!h) throw new Error(`unknown client "${id}" - try: ${Object.keys(HOSTS).join(', ')}`);
  if (h.kind === 'cli') return h.command(url).map(shellQuote).join(' ');
  const entry = h.entry(url, { node: 'node', shim: join(envPaths().moidHome, 'moid.mjs'), key: '<your m0id key>', ...ctx });
  if (h.kind === 'vscode') return mergeVscode('', SERVER_NAME, entry).trim();
  return mergeJson('', h.path, entry).trim();
}

function backup(file, secret = false) {
  const to = `${file}.moid-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (!secret) {
    copyFileSync(file, to);
    return to;
  }
  // A copy of a file that carries the key is created owner-only from its first byte, not copied and narrowed later.
  writeFileSync(to, readFileSync(file), { mode: 0o600, flag: 'wx' });
  try {
    chmodSync(to, 0o600);
  } catch {}
  return to;
}

/**
 * Write a file in one step: a temporary file is renamed over it, so a reader (a client watching its config) never
 * sees half of it. `mode` is the file's own permission bits, applied on platforms that have them.
 */
function writeFileAtomic(file, text, mode = 0o666) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode });
    try {
      chmodSync(tmp, mode); // a stale tmp from an interrupted run keeps its old bits otherwise
    } catch {}
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
  try {
    chmodSync(file, mode);
  } catch {}
  return file;
}

/** Copy this file to ~/.moid/moid.mjs so Claude Desktop can start the bridge without npm. */
export function installShim(p, self = fileURLToPath(import.meta.url)) {
  const target = join(p.moidHome, 'moid.mjs');
  mkdirSync(p.moidHome, { recursive: true, mode: 0o700 }); // the key file lives here: no one else reads it
  if (resolve(self) !== resolve(target)) writeFileSync(target, readFileSync(self));
  return target;
}

function runCli(bin, args) {
  const shell = /\.(cmd|bat)$/i.test(bin);
  const r = spawnSync(shell ? `"${bin}"` : bin, shell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args, {
    encoding: 'utf8',
    shell,
    timeout: 60_000,
  });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() || String(r.error || r.status) };
}

/**
 * Write the moid entry for each client. Returns one report row per client and file; never throws for a
 * single client (a broken config is reported and left untouched). A file that would not change is left as it is
 * (`unchanged`), so running `npx use-moid` again adds no backup.
 */
export function install({ hosts, url = DEFAULT_MCP, env = process.env, dryRun = false, run = runCli } = {}) {
  url = resolveUrl(url);
  const p = envPaths(env);
  const list = hosts?.length ? hosts : detectHosts(env);
  const key = loadKey(env, p).key;
  const ctx = { node: process.execPath, shim: join(p.moidHome, 'moid.mjs'), key: dryRun && key ? KEY_HIDDEN : key };
  const rows = [];
  for (const id of list) {
    const h = HOSTS[id];
    if (!h) {
      rows.push({ host: id, status: 'error', detail: `unknown client - try: ${Object.keys(HOSTS).join(', ')}` });
      continue;
    }
    try {
      if (h.kind === 'cli') {
        const argv = h.command(url);
        const bin = argv[0] === 'claude' ? findClaude(env) : which(argv[0], env);
        if (!bin || dryRun) {
          rows.push({ host: id, status: dryRun ? 'dry-run' : 'manual', detail: `run: ${argv.map(shellQuote).join(' ')}` });
          continue;
        }
        // The entry is added under a temporary name first; only when that works is the old one removed, so a failed
        // add never leaves the client without its entry.
        const nameAt = argv.indexOf(SERVER_NAME);
        const temp = argv.slice();
        temp[nameAt] = `${SERVER_NAME}-new`;
        run(bin, ['mcp', 'remove', '--scope', 'user', temp[nameAt]]); // a stale temporary entry from an interrupted run
        const tryAdd = run(bin, temp.slice(1));
        if (!tryAdd.ok) {
          rows.push({ host: id, status: 'error', detail: `claude mcp add failed: ${tryAdd.out} (any existing entry was left as it was)` });
          continue;
        }
        run(bin, ['mcp', 'remove', '--scope', 'user', SERVER_NAME]); // the previous entry is replaced only now
        const r = run(bin, argv.slice(1));
        if (!r.ok) {
          // The temporary entry stays: it is a working moid entry, so the client is not left without one.
          rows.push({ host: id, status: 'error', detail: `claude mcp add failed: ${r.out} (the working entry stays under the name ${temp[nameAt]})` });
          continue;
        }
        run(bin, ['mcp', 'remove', '--scope', 'user', temp[nameAt]]); // the temporary entry is cleaned up
        rows.push({ host: id, status: 'written', detail: h.note });
        continue;
      }
      if (id === 'claude-desktop' && !dryRun) installShim(p);
      const entry = h.entry(url, ctx);
      for (const file of h.files(p)) {
        const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
        const after = h.kind === 'vscode' ? mergeVscode(before, SERVER_NAME, entry) : mergeJson(before, h.path, entry);
        if (dryRun) {
          rows.push({ host: id, status: 'dry-run', file, detail: previewMerged(after, h.kind === 'vscode' ? ['servers'] : h.path.slice(0, -1), SERVER_NAME) });
          continue;
        }
        const warn =
          id === 'claude-desktop'
            ? key
              ? ' The key is stored in this file (env block).'
              : ` No key was set and none is saved, so the env block has no ${KEY_ENV}: run npx use-moid login <key>, then install again.`
            : '';
        if (after === before) {
          rows.push({ host: id, status: 'unchanged', file, detail: h.note + warn });
          continue;
        }
        // The Claude Desktop config carries the key in its env block: its file and its backup are readable by their
        // owner only. Every config is replaced in one step (tmp + rename), never rewritten in place.
        const carriesKey = id === 'claude-desktop';
        const saved = before ? backup(file, carriesKey) : null;
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomic(file, after, carriesKey ? 0o600 : 0o666);
        rows.push({ host: id, status: 'written', file, backup: saved, detail: h.note + warn });
      }
    } catch (e) {
      rows.push({ host: id, status: 'error', detail: `${e.message}. Paste by hand:\n${renderHost(id, { url })}` });
    }
  }
  // Our key first (it gets its own placeholder), then every other key-shaped value the merged file carries.
  // The shapes go on the text only (a second layer); a path is never rewritten by them.
  for (const r of rows) {
    r.detail = redactKeys(redact(r.detail, key));
    for (const f of ['file', 'backup']) r[f] = redact(r[f], key);
  }
  return rows;
}

// --- stdio bridge -------------------------------------------------------------------------------

/** Split a text/event-stream body into the data payload of each event. */
export function parseSse(body) {
  const msgs = [];
  let data = [];
  for (const line of body.split(/\r?\n/)) {
    if (line === '') {
      if (data.length) msgs.push(data.join('\n'));
      data = [];
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length) msgs.push(data.join('\n'));
  return msgs;
}

const rpcError = (id, code, message, data) => JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

const failureText = (e) => `${e?.message || e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`;

/**
 * Bridge newline-delimited JSON-RPC on stdin to the Streamable HTTP endpoint and write every response
 * line to stdout. Resolves when stdin closes and every request in flight is answered.
 * A request that carries the key does not follow a redirect.
 */
export async function runShim({
  url,
  env = process.env,
  key = loadKey(env).key,
  input = process.stdin,
  output = process.stdout,
  errors = process.stderr,
  fetchImpl = globalThis.fetch,
} = {}) {
  const target = resolveUrl(url || env[MCP_ENV] || DEFAULT_MCP);
  const state = { session: null, protocol: null };
  const write = (s) => output.write(s.endsWith('\n') ? s : s + '\n');
  if (!key) errors.write(`m0id: no key (${KEY_ENV} or ~/.moid/config.json) - tools/list may work, every tools/call returns 401. Get a key: ${KEY_PAGE}\n`);

  async function forward(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write(rpcError(null, -32700, 'Parse error: stdin line is not JSON'));
      return;
    }
    const first = Array.isArray(msg) ? msg[0] : msg;
    const id = first && 'id' in first && first.method ? first.id : undefined;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (key) headers.authorization = `Bearer ${key}`;
    if (state.protocol) headers['mcp-protocol-version'] = state.protocol;
    if (state.session) headers['mcp-session-id'] = state.session;
    let res;
    try {
      res = await fetchImpl(target, { method: 'POST', headers, body: line, redirect: key ? 'manual' : 'follow', signal: timeoutSignal() });
    } catch (e) {
      if (id !== undefined) write(rpcError(id, -32000, `m0id endpoint unreachable: ${failureText(e)}${target === DEFAULT_MCP ? `. ${MCP_HINT}` : ''}`));
      return;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) state.session = sid;
    if (res.status === 202 || res.status === 204) return;
    const type = res.headers.get('content-type') || '';
    let body;
    try {
      body = await res.text();
    } catch (e) {
      // The endpoint answered and broke while sending: tell the client, do not retry (the call may already be running).
      if (id !== undefined) write(rpcError(id, -32000, `m0id endpoint broke mid-answer: ${failureText(e)}`));
      return;
    }
    let forwarded = false;
    for (const b of type.includes('text/event-stream') ? parseSse(body) : [body]) {
      if (!b.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(b);
      } catch {
        continue;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of list) {
        if (first?.method === 'initialize' && m?.id === id && m?.result?.protocolVersion) state.protocol = m.result.protocolVersion;
      }
      // A JSON-RPC envelope is passed on as it is. JSON that is not one (an API error body, not a JSON-RPC answer)
      // is answered as an error for this request, so the client is never left waiting for an id that never comes.
      if (list.every((m) => m?.jsonrpc === '2.0')) {
        write(JSON.stringify(parsed));
        forwarded = true;
      } else if (id !== undefined) {
        write(rpcError(id, -32000, `m0id endpoint answered HTTP ${res.status}`, { status: res.status, body: b.slice(0, 300) }));
        forwarded = true;
      }
    }
    if (!forwarded && id !== undefined) {
      const redirect = res.status >= 300 && res.status < 400 && key;
      write(rpcError(id, -32000, `m0id endpoint answered HTTP ${res.status}${redirect ? ' (a redirect): moid does not follow a redirect while carrying the key' : ''}`, { status: res.status, body: body.slice(0, 300) }));
    }
  }

  // Everything after an `initialize` waits for its answer, so the protocol version is known before the next POST.
  const pending = new Set();
  let initialized = Promise.resolve();
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    const isInit = /"method"\s*:\s*"initialize"/.test(line);
    const gate = initialized;
    const p = (isInit ? forward(line) : gate.then(() => forward(line))).catch((e) => errors.write(`m0id: ${e.message}\n`));
    if (isInit) initialized = p;
    pending.add(p);
    p.finally(() => pending.delete(p));
  }
  await Promise.all([...pending]);
}

// --- HTTP ---------------------------------------------------------------------------------------

const TIMEOUT_MS = 20_000;
function timeoutSignal() {
  try {
    return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
  } catch {
    return undefined;
  }
}

/** True when the answer says "this host is not the one you think": nothing came, not JSON, or a redirect. */
const silent = (r) => r.kind === 'network' || r.kind === 'shape' || r.kind === 'redirect' || (r.kind === 'http' && (r.status === 404 || r.status >= 500));

/** One failure, as one sentence. */
export function describe(r) {
  if (r.kind === 'network') return `did not answer: ${r.message}`;
  if (r.kind === 'shape') return `answered HTTP ${r.status}, but not JSON (${String(r.text).trim().slice(0, 80)})`;
  if (r.kind === 'redirect') return `answered HTTP ${r.status} (a redirect): moid does not follow a redirect while carrying the key`;
  return `HTTP ${r.status}${r.reason ? ` ${r.reason}` : ''}${r.message ? `: ${r.message}` : ''}`;
}

/** What to do about an HTTP status the hub refused with. */
export function advice(status, reason) {
  if (status === 401) return `The key was not accepted. Set it again: npx use-moid login <key> (or ${KEY_ENV}), then check with npx use-moid doctor.`;
  if (status === 402) return 'The balance is empty: nothing runs until a top-up.';
  if (status === 403) return `This key is not allowed here. moid works with a line key (mot_lk_) or a test key (mot_tk_).${reason === 'scope_missing' ? ' This one cannot read the wallet.' : ''}`;
  if (status === 429) return 'Rate or daily cap reached. Wait, or check the caps in the panel.';
  return null;
}

/**
 * One call to {base}{path}. A GET without a key follows a redirect; a call with a key, and every POST, never does (a POST
 * may carry a secret either way, e.g. the device code). Resolves to { ok: true, status, url, json } or
 * { ok: false, kind: 'network' | 'http' | 'shape' | 'redirect', ... }; an HTTP failure keeps the hub's error object.
 */
async function apiRequest({ base, path, method = 'GET', body, key = '', headers: extra = {}, fetchImpl = globalThis.fetch }) {
  const url = resolveUrl(base) + path;
  const headers = { accept: 'application/json', ...extra };
  if (key) headers.authorization = `Bearer ${key}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const manual = Boolean(key) || method !== 'GET';
  let res;
  try {
    res = await fetchImpl(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: manual ? 'manual' : 'follow', signal: timeoutSignal() });
  } catch (e) {
    return { ok: false, kind: 'network', url, message: failureText(e) };
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    return { ok: false, kind: 'network', url, status: res.status, message: failureText(e) };
  }
  if (res.status >= 300 && res.status < 400 && manual) return { ok: false, kind: 'redirect', url, status: res.status, text };
  if (res.status < 200 || res.status >= 300) {
    let err = {};
    try {
      err = JSON.parse(text)?.error;
    } catch {}
    const e = err && typeof err === 'object' ? err : {};
    return { ok: false, kind: 'http', url, status: res.status, reason: typeof e.reason === 'string' ? e.reason : null, message: typeof e.message === 'string' ? e.message : null, error: e, text };
  }
  try {
    return { ok: true, status: res.status, url, json: JSON.parse(text) };
  } catch {
    return { ok: false, kind: 'shape', url, status: res.status, text };
  }
}

/** GET {base}{path}. With a key the call carries it and never follows a redirect; without, it follows. */
export const apiGet = (o) => apiRequest({ ...o, method: 'GET' });
/** POST {base}{path} with a JSON body. Never follows a redirect. */
export const apiPost = (o) => apiRequest({ ...o, method: 'POST' });

/** One JSON-RPC POST to the MCP endpoint. Answers with the parsed JSON (first SSE event included) or the failure. */
async function mcpPost({ url, msg, key = '', headers = {}, fetchImpl = globalThis.fetch }) {
  const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: h, body: JSON.stringify(msg), redirect: key ? 'manual' : 'follow', signal: timeoutSignal() });
  } catch (e) {
    return { ok: false, kind: 'network', message: failureText(e) };
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    return { ok: false, kind: 'network', status: res.status, message: failureText(e) };
  }
  if (res.status >= 300 && res.status < 400 && key) return { ok: false, kind: 'redirect', status: res.status };
  if (res.status === 202 || res.status === 204) return { ok: true, status: res.status, json: null, sid: null };
  const sid = res.headers?.get?.('mcp-session-id') ?? null;
  const type = res.headers?.get?.('content-type') || '';
  let json = null;
  for (const b of type.includes('event-stream') ? parseSse(text) : [text]) {
    if (!b?.trim()) continue;
    try {
      json = JSON.parse(b);
      break;
    } catch {}
  }
  if (json === null) return { ok: false, kind: 'shape', status: res.status, message: `HTTP ${res.status}, not JSON` };
  return { ok: true, status: res.status, json, sid };
}

const INIT = (client) => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: client, version: VERSION } } });

/**
 * Is there an MCP gate at `url`? initialize, then tools/list. With a key the list is the one the key will see; without a key
 * a gate that asks for one is still an answer. Never throws.
 */
export async function mcpProbe({ url, key = '', fetchImpl = globalThis.fetch }) {
  const init = await mcpPost({ url, msg: INIT('moid-doctor'), key, fetchImpl });
  if (!init.ok) return { ok: false, tools: null, text: describe(init) };
  const err = init.json?.error;
  if (err) {
    const status = err.data?.status;
    if (!key && (status === 401 || status === 403)) return { ok: true, tools: null, text: `answers: the gate asks for a key (${status} ${err.data?.reason ?? err.code})` };
    return { ok: false, tools: null, text: `JSON-RPC error ${err.code}${status ? ` (HTTP ${status})` : ''}: ${err.message}` };
  }
  const info = init.json?.result?.serverInfo;
  const headers = { ...(init.sid ? { 'mcp-session-id': init.sid } : {}), ...(init.json?.result?.protocolVersion ? { 'mcp-protocol-version': init.json.result.protocolVersion } : {}) };
  await mcpPost({ url, msg: { jsonrpc: '2.0', method: 'notifications/initialized' }, key, headers, fetchImpl });
  const list = await mcpPost({ url, msg: { jsonrpc: '2.0', id: 2, method: 'tools/list' }, key, headers, fetchImpl });
  const tools = list.ok && Array.isArray(list.json?.result?.tools) ? list.json.result.tools.length : null;
  const name = info?.name ? `${info.name}${info.version ? ` ${info.version}` : ''}` : 'MCP server';
  return { ok: true, tools, text: `answers: ${name}${tools !== null ? `, ${tools} tools listed` : ''}` };
}

// --- reading the hub's answers ------------------------------------------------------------------

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') return Number.isFinite(Number(v)) ? Number(v) : null;
  return null;
};
const text = (v) => (typeof v === 'string' && v !== '' ? v : null);
const pick = (obj, keys) => {
  for (const k of keys) if (obj?.[k] !== undefined && obj[k] !== null) return obj[k];
  return null;
};
const pickNum = (obj, keys) => num(pick(obj, keys));

const USD = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const NUM = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

/** Micro-dollars as text: 100 -> $0.0001, 12000 -> $0.012, 1000000 -> $1.00. */
export function usd(micros) {
  return '$' + USD.format(Number(micros || 0) / 1e6);
}

/** A count as text: 12345 -> 12,345. */
export const count = (n) => NUM.format(Number(n) || 0);

const UNITS = { char: ['character', 'characters'], char_day: ['character-day', 'character-days'], participant_second: ['participant second', 'participant seconds'], execution: ['run', 'runs'], query: ['query', 'queries'] };

/** What the meter counts, in English, for n of them: ('call', 3) -> 'calls', ('query', 1) -> 'query'. */
export function unitLabel(unit, n) {
  const u = String(unit || '').trim().replace(/ +/g, '_');
  if (!u) return '';
  if (UNITS[u]) return UNITS[u][Number(n) === 1 ? 0 : 1];
  const s = u.replace(/_/g, ' ');
  return Number(n) === 1 ? s : s + 's';
}

/** A timestamp as the hub gives it, cut to the second: 2026-12-11T02:34:50.782631+00:00 -> 2026-12-11T02:34Z. */
export const stamp = (iso) => String(iso).replace(/\.\d+/, '').replace(/\+00:00$/, 'Z');
const compact = (v) => String(JSON.stringify(v) ?? v).slice(0, 300);

/** Plain-text table. `align` gives 'l' or 'r' per column (left by default). ASCII only. */
export function table(head, rows, align = '') {
  const right = head.map((_h, i) => align[i] === 'r');
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (cells) =>
    cells
      .map((c, i) => {
        const s = String(c ?? '');
        return right[i] ? s.padStart(w[i]) : s.padEnd(w[i]);
      })
      .join('  ')
      .trimEnd();
  return [line(head), w.map((n) => '-'.repeat(n)).join('  '), ...rows.map(line)];
}

/**
 * The balance of GET /v1/balance, in micro-dollars. The hub answers available_micros / held_micros / runway_days;
 * a dollar figure under the usual names is accepted too. null when the answer has no balance moid can read.
 */
export function readBalance(json) {
  for (const doc of [json, json?.data, json?.wallet, json?.balance]) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    const available = pickNum(doc, ['available_micros', 'availableMicros', 'balance_micros']);
    if (available !== null) {
      return { availableMicros: available, heldMicros: pickNum(doc, ['held_micros', 'heldMicros']) ?? 0, runwayDays: pickNum(doc, ['runway_days', 'runwayDays']) };
    }
    const dollars = pickNum(doc, ['available', 'available_usd', 'balance', 'usd']);
    if (dollars !== null) {
      return { availableMicros: Math.round(dollars * 1e6), heldMicros: Math.round((pickNum(doc, ['held', 'held_usd']) ?? 0) * 1e6), runwayDays: pickNum(doc, ['runway_days', 'runwayDays']) };
    }
  }
  return null;
}

/** What `moid balance` prints for one answer of /v1/balance. null when the answer cannot be read. */
export function balanceLines(json) {
  const b = readBalance(json);
  if (!b) return null;
  const out = [`Balance: ${usd(b.availableMicros)} available${b.heldMicros > 0 ? `, ${usd(b.heldMicros)} held while calls run` : ''}.`];
  if (b.availableMicros <= 0) out.push('The balance is empty: nothing runs until a top-up.');
  if (b.runwayDays !== null) out.push(`Runway: about ${count(b.runwayDays)} day${Number(b.runwayDays) === 1 ? '' : 's'} at the pace of the last 7 days.`);
  return out;
}

/**
 * Every priced item of GET /v1/pricing, in the API's order: items (live and the rest), then what has no sort position
 * (scheduled changes), then the items without a price. One row: label, unit, state, price in micro-dollars (null = no price).
 */
export function readPricing(json) {
  const out = [];
  const push = (r, from) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return;
    const per = num(r.per_units);
    const unitPrice = num(r.unit_price_micros);
    let price = num(r.display_price_micros ?? r.displayPriceMicros);
    if (price === null && unitPrice !== null && per > 0) price = (unitPrice * (num(r.display_per) ?? 1)) / per;
    out.push({
      from,
      label: text(r.label) ?? text(r.meter_id) ?? text(r.name) ?? text(r.id) ?? '',
      unit: text(r.unit) ?? text(r.meter_unit) ?? '',
      state: text(r.state) ?? (r.effective_from ? 'scheduled' : ''),
      price,
      sort: num(r.sort),
      meterId: text(r.meter_id),
      meterUnit: text(r.meter_unit),
      previous: num(r.previous_display_price_micros),
      effectiveFrom: text(r.effective_from),
    });
  };
  let found = false;
  for (const [k, from] of [['items', 'item'], ['scheduled', 'scheduled'], ['unmeasured', 'unmeasured']]) {
    if (Array.isArray(json?.[k])) {
      found = true;
      for (const r of json[k]) push(r, from);
    }
  }
  if (!found) {
    // Another name for the list: the first array of objects in the answer, or the answer itself.
    const arr = Array.isArray(json) ? json : Object.values(json && typeof json === 'object' ? json : {}).find((v) => Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object'));
    if (arr) for (const r of arr) push(r, 'item');
  }
  return out
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ((a.r.sort ?? Infinity) - (b.r.sort ?? Infinity) || a.i - b.i))
    .map((x) => x.r);
}

const stateLabel = (p) => (p.from === 'scheduled' && p.effectiveFrom ? `scheduled ${stamp(p.effectiveFrom).slice(0, 10)}` : p.state);

/** What `moid pricing` prints: the source and the date, then one row per item: label, price, unit, state. */
export function pricingLines({ json, url, now = new Date() }) {
  const rows = readPricing(json);
  const head = `Prices in ${text(json?.currency) ?? 'USD'}${text(json?.billing) ? `, ${text(json.billing)}` : ''}${json?.plans === false ? ', no plans' : ''}. Source: GET ${url}, measured ${stamp(text(json?.measured_at) ?? now.toISOString())}.`;
  if (!rows.length) return [head, '', 'The API listed no price.'];
  const body = rows.map((p) => [
    p.label,
    p.price === null ? '-' : p.previous !== null && p.previous !== undefined ? `${usd(p.price)} (was ${usd(p.previous)})` : usd(p.price),
    p.unit,
    stateLabel(p),
  ]);
  const foot = [];
  if (num(json?.min_topup_usd) !== null) foot.push(`Top up from ${usd(num(json.min_topup_usd) * 1e6)}.`);
  if (text(json?.rounding)) foot.push(text(json.rounding));
  if (rows.some((p) => p.state === 'live')) foot.push('live = billed today.');
  return [head, '', ...table(['Label', 'Price', 'Unit', 'State'], body, 'lrll'), ...(foot.length ? ['', foot.join(' ')] : [])];
}

const GROUPS = ['meter', 'key', 'line', 'day'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const utcDay = (d) => d.toISOString().slice(0, 10);

/** The dates `moid usage` asks for. Both are needed by the API: the last 30 days by default, UTC. */
export function usageRange({ from, to, groupBy } = {}, now = new Date()) {
  const bad = (m) => {
    throw new UsageError(m);
  };
  if (groupBy !== undefined && !GROUPS.includes(groupBy)) bad(`--group-by must be one of ${GROUPS.join(', ')} (got "${groupBy}")`);
  for (const [name, v] of [
    ['from', from],
    ['to', to],
  ]) {
    const ok = typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
    if (v !== undefined && !ok) bad(`--${name} must be a date as YYYY-MM-DD (got "${v}")`);
  }
  const end = to ?? utcDay(now);
  const start = from ?? utcDay(new Date(Date.parse(end + 'T00:00:00Z') - 29 * DAY_MS));
  if (end < start) bad(`--to (${end}) is before --from (${start})`);
  if ((Date.parse(end) - Date.parse(start)) / DAY_MS > 400) bad(`the range ${start} to ${end} is longer than the 400 days moid asks for at once`);
  return { from: start, to: end, groupBy: groupBy ?? 'meter' };
}

/**
 * The rows of GET /v1/usage. The hub answers { group_by, rows: [{ grp, quantity, amount_micros, events }] }.
 * null when the answer has no list moid can read.
 */
export function readUsage(json) {
  let rows = null;
  for (const k of ['rows', 'by_meter', 'items']) {
    if (Array.isArray(json?.[k])) {
      rows = json[k];
      break;
    }
  }
  if (rows === null && Array.isArray(json)) rows = json;
  if (rows === null) return null;
  const g = text(json?.group_by) ?? text(json?.groupBy);
  const out = rows.filter((r) => r && typeof r === 'object').map((r) => {
    let amount = pickNum(r, ['amount_micros', 'cost_micros', 'micros']);
    if (amount === null) amount = (n => (n === null ? null : Math.round(n * 1e6)))(pickNum(r, ['amount', 'cost', 'usd']));
    return {
      id: String(pick(r, ['grp', 'meter_id', 'meter', 'label', 'name', 'key', 'key_id', 'line', 'line_id', 'day', 'id']) ?? ''),
      label: text(r.label),
      quantity: pickNum(r, ['quantity', 'qty', 'count', 'units']),
      amountMicros: amount,
    };
  });
  if (out.some((r) => r.amountMicros === null)) return null;
  return { groupBy: g ?? 'meter', from: text(json?.from), to: text(json?.to), rows: out };
}

/** What `moid usage` prints: one row per item (item, quantity with its unit, amount), then the total. */
export function usageLines({ usage, pricing = [], from, to, groupBy, url }) {
  const by = usage.groupBy || groupBy || 'meter';
  const head = `Usage from ${usage.from ?? from} to ${usage.to ?? to} (UTC), by ${by}`;
  const source = `Source: GET ${url}${by === 'meter' && pricing.length ? '; names and units from /v1/pricing' : ''}`;
  if (!usage.rows.length) return [head, '', 'Nothing was used in this period.', source];
  const index = new Map();
  for (const p of pricing) if (p.meterId && (p.meterUnit || !index.has(p.meterId))) index.set(p.meterId, p); // a scheduled change carries no unit: the item keeps it
  const rows = usage.rows.map((r) => {
    const p = by === 'meter' ? index.get(r.id) : undefined;
    const n = r.quantity;
    const qty = n === null || n === undefined ? '-' : `${count(n)}${p?.meterUnit ? ' ' + unitLabel(p.meterUnit, n) : ''}`;
    return [p?.label ?? r.label ?? r.id, qty, usd(r.amountMicros)];
  });
  const total = usage.rows.reduce((s, r) => s + (Number(r.amountMicros) || 0), 0);
  rows.push(['Total', '', usd(total)]);
  return [head, '', ...table(['Item', 'Quantity', 'Amount'], rows, 'lrr'), source];
}

// --- account: whoami, mots, keys (LEDGER) --------------------------------------------------------

/** The address of a mot, as the hub stores the handle: bare handle -> <handle>@mot.email. */
export function motAddress(handle) {
  const h = String(handle ?? '').trim();
  if (!h) return '';
  return h.includes('@') ? h : `${h}@mot.email`;
}

/** The pulse the hub derives from the heartbeat: live / quiet / offline. */
const pulseOf = (r) => text(r.pulse) ?? (text(r.heartbeat_at) ? 'quiet' : 'offline');

/** The rows of GET /v1/lines (the mots a key may see). null when the answer has no list moid can read. */
export function readMots(json) {
  const rows = Array.isArray(json?.rows) ? json.rows : Array.isArray(json) ? json : null;
  if (!rows) return null;
  return rows.filter((r) => r && typeof r === 'object').map((r) => ({
    id: String(r.id ?? ''),
    handle: text(r.handle) ?? '',
    address: motAddress(r.handle),
    displayName: text(r.display_name) ?? '',
    status: text(r.status) ?? '',
    pulse: pulseOf(r),
    soulVersion: text(r.soul_version),
    keyPrefix: text(r.key_prefix),
  }));
}

/** What `moid mots` prints: one row per mot. Names of the columns stay mOPS grammar: mot, address, state. */
export function motsLines({ mots, url }) {
  if (!mots.length) return ['No mots on this key.', `Source: GET ${url}`];
  const rows = mots.map((m) => [m.handle || m.id, m.address, m.pulse, m.status, m.keyPrefix ?? '-', m.soulVersion ?? '-']);
  return [...table(['Mot', 'Address', 'Pulse', 'Status', 'Key', 'Soul'], rows, 'llllll'), `Source: GET ${url}`];
}

/**
 * LEDGER guard: the hub never returns a key value, so anything that looks like one in an answer is sabotage
 * (a broken hub, a proxy injecting a body). Values are stripped before a single byte is printed, and the
 * stripped fields are reported as withheld. Money fields stay out of `keys` too: LEDGER holds names and states.
 */
const SECRET_FIELDS = ['key', 'plain', 'secret', 'token', 'value', 'hash'];
// A full key value is long (the hub keeps only the prefix, so anything key-shaped longer than a prefix is a leak).
const KEY_VALUE_RE = /mot_[a-z]{2}_[A-Za-z0-9_]{20,}/g;

export function stripSecretRows(rows) {
  let withheld = 0;
  const clean = (rows ?? []).map((r) => {
    if (!r || typeof r !== 'object') return r;
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      if (SECRET_FIELDS.includes(k) && v !== null && v !== undefined) {
        withheld += 1; // never printed, never kept
        continue;
      }
      out[k] = typeof v === 'string' ? v.replace(KEY_VALUE_RE, '<withheld>') : v;
    }
    return out;
  });
  return { rows: clean, withheld };
}

/** The rows of GET /v1/keys, after the guard. null when the answer has no list moid can read. */
export function readKeys(json) {
  const rows = Array.isArray(json?.rows) ? json.rows : null;
  if (!rows) return null;
  const { rows: clean, withheld } = stripSecretRows(rows);
  return {
    rows: clean.map((r) => ({
      id: String(r.id ?? ''),
      name: text(r.name) ?? '',
      prefix: text(r.prefix) ?? '',
      kind: text(r.kind) ?? '',
      line: text(r.line) ?? '',
      status: r.revoked_at ? 'revoked' : text(r.expires_at) ? `expires ${stamp(r.expires_at).slice(0, 10)}` : 'active',
      lastUsed: text(r.last_used_at) ? stamp(r.last_used_at) : null,
    })),
    withheld,
    measuredAt: text(json.measured_at) ? stamp(json.measured_at) : null,
    testCallsLimit: num(json.test_calls_limit),
  };
}

/** What `moid keys` prints: LEDGER — names and states only, never values, never amounts. */
export function keysLines({ keys, url }) {
  const head = `LEDGER - keys of this account, names and states only${keys.measuredAt ? `, measured ${keys.measuredAt}` : ''}.`;
  const note = [];
  if (keys.withheld > 0) note.push(`${keys.withheld} value field${keys.withheld === 1 ? '' : 's'} withheld (a key value never leaves the hub).`);
  if (!keys.rows.length) return [head, '', 'No keys listed.', `Source: GET ${url}`];
  const rows = keys.rows.map((k) => [k.name || k.id, k.prefix, k.kind, k.line || '-', k.status, k.lastUsed ?? '-']);
  return [head, '', ...table(['Name', 'Prefix', 'Kind', 'Mot', 'Status', 'Last used'], rows, 'lllllr'), `Source: GET ${url}`, ...(note.length ? ['', note.join(' ')] : [])];
}

/**
 * What `moid whoami` prints. The hub has no /v1/me for a key on purpose (that one belongs to the panel session),
 * so whoami assembles what the key itself can see: the key kind, the addresses in use, and the mots behind it
 * (a key sees its own mot; a root key sees the whole account).
 */
export function whoamiLines({ mots, keyKindLabel, api, mcp }) {
  const isRoot = /^root key/.test(keyKindLabel);
  const scope = isRoot ? 'whole account' : 'this key\'s mot only';
  const head = `${keyKindLabel} on ${api}`;
  const lines = [head, `Scope: ${scope}.`, `Mots: ${mots.length}.`, ...(mots.length ? ['', ...table(['Mot', 'Address', 'Pulse', 'Status'], mots.map((m) => [m.handle || m.id, m.address, m.pulse, m.status]), 'llll')] : [])];
  lines.push('', `MCP: ${mcp}`, `Check anytime: npx use-moid doctor`);
  return lines;
}

// --- mom (memory) --------------------------------------------------------------------------------

export const MOM_SEARCH_PATH = '/v1/lines/me/memory/search';
export const MOM_INGEST_PATH = '/v1/lines/me/memory/ingest';
export const MOM_SOURCE_TYPES = ['note', 'file', 'contact', 'call', 'ptt'];
/** The memory REST paths are served through the MCP gateway only; a direct call is refused with these reasons. */
const MOM_GATEWAY_REASONS = new Set(['gateway_only', 'mem_native_read_off', 'embedding_unconfigured']);
/** The MCP tools the CLI calls when the REST paths are not public. */
export const MOM_MCP_SEARCH_TOOL = 'mRAG_search';
export const MOM_MCP_INGEST_TOOL = 'mRAG_ingest';

/** What to tell a person when mom could not run anywhere: what is missing, and what works today. */
export function momMissingHint({ warn }) {
  warn('mom has no public REST path: the memory routes answer gateway_only (they are executed by the MCP gateway).');
  warn('Tried the MCP tools instead (mRAG_search / mRAG_ingest) and they did not answer either. What to do:');
  warn('  1) check the gate: npx use-moid doctor');
  warn(`  2) or set ${MCP_ENV} to the gate you use and try again`);
  warn('  3) or run the same call from an MCP client: npx use-moid mcp --serve, then call mRAG_search / mRAG_ingest');
  warn('Nothing was written.');
}

/** One tools/call against the MCP gate: initialize -> initialized -> tools/call. Resolves to the tool result or the failure. */
export async function mcpCallTool({ url, key, tool, args, fetchImpl = globalThis.fetch, client = 'moid' }) {
  const gate = resolveUrl(url);
  const init = await mcpPost({ url: gate, msg: INIT(client), key, fetchImpl });
  if (!init.ok) return { ok: false, kind: init.kind ?? 'network', message: describe(init) };
  const err = init.json?.error;
  if (err) return { ok: false, kind: 'rpc', status: err.data?.status, message: err.message };
  const headers = {
    ...(init.sid ? { 'mcp-session-id': init.sid } : {}),
    ...(init.json?.result?.protocolVersion ? { 'mcp-protocol-version': init.json.result.protocolVersion } : {}),
  };
  await mcpPost({ url: gate, msg: { jsonrpc: '2.0', method: 'notifications/initialized' }, key, headers, fetchImpl });
  const call = await mcpPost({ url: gate, msg: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, key, headers, fetchImpl });
  if (!call.ok) return { ok: false, kind: call.kind ?? 'network', message: describe(call) };
  const cErr = call.json?.error;
  if (cErr) return { ok: false, kind: 'rpc', status: cErr.data?.status, message: cErr.message };
  const result = call.json?.result;
  if (result?.isError) {
    const first = Array.isArray(result.content) ? result.content.find((c) => typeof c?.text === 'string') : null;
    return { ok: false, kind: 'tool', message: printable(first?.text ?? 'the tool reported an error') };
  }
  return { ok: true, result };
}

/** The text of a tools/call result, flattened for a terminal. */
export function mcpResultText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const texts = parts.map((c) => (typeof c?.text === 'string' ? c.text : typeof c?.json === 'string' ? c.json : '')).filter(Boolean);
  return texts.join('\n').trim() || compact(result);
}

/**
 * mom search: try the hub's memory path first (works where a public REST path exists), then the MCP gate.
 * { mode: 'rest' | 'mcp', ... } on success; { mode: 'none' } when both roads are closed - the caller prints the hint.
 */
export async function momSearch({ api, mcp, key, query, topK = 8, fetchImpl = globalThis.fetch }) {
  const rest = await apiPost({ base: api, path: MOM_SEARCH_PATH, body: { query, top_k: topK }, key, fetchImpl });
  if (rest.ok) return { mode: 'rest', json: rest.json, url: rest.url };
  const restWhy = rest.kind === 'http' ? { status: rest.status, reason: rest.reason, message: rest.message } : describe(rest);
  const call = await mcpCallTool({ url: mcp, key, tool: MOM_MCP_SEARCH_TOOL, args: { query, top_k: topK }, fetchImpl });
  if (call.ok) return { mode: 'mcp', text: mcpResultText(call.result), tool: MOM_MCP_SEARCH_TOOL, url: gateUrl(mcp), restWhy };
  return { mode: 'none', restWhy, mcpWhy: call.message };
}

/**
 * mom add: text, a file path, or stdin ("-"). Same two roads as search. { mode, ... } or { mode: 'none' }.
 * The content travels in the request body only; the command line never carries it.
 */
export async function momAdd({ api, mcp, key, content, sourceType = 'file', title, fetchImpl = globalThis.fetch }) {
  const body = { content_text: content, source_type: sourceType };
  if (title) body.title = title;
  const rest = await apiPost({ base: api, path: MOM_INGEST_PATH, body, key, fetchImpl });
  if (rest.ok) return { mode: 'rest', json: rest.json, url: rest.url };
  const restWhy = rest.kind === 'http' ? { status: rest.status, reason: rest.reason, message: rest.message } : describe(rest);
  const call = await mcpCallTool({ url: mcp, key, tool: MOM_MCP_INGEST_TOOL, args: body, fetchImpl });
  if (call.ok) return { mode: 'mcp', text: mcpResultText(call.result), tool: MOM_MCP_INGEST_TOOL, url: gateUrl(mcp), restWhy };
  return { mode: 'none', restWhy, mcpWhy: call.message };
}

const gateUrl = (url) => resolveUrl(url);

// --- mcp config blocks ---------------------------------------------------------------------------

/**
 * What `moid mcp` prints: ready-to-paste configuration blocks for the clients moid wires.
 * Nothing is written; the key appears only as a reference to the environment variable.
 */
export function mcpConfigBlocks({ ids = Object.keys(HOSTS), url = DEFAULT_MCP } = {}) {
  return ids.map((id) => `# ${HOSTS[id]?.title ?? id}\n${renderHost(id, { url })}`);
}

// --- doctor -------------------------------------------------------------------------------------

/**
 * Check the two addresses and the key, then say what to set if a default address is silent.
 * A usable key (mot_lk_, mot_tk_) is sent once to each address in use, to say whether it is accepted; it is never printed.
 * Returns the rows it printed and the exit status: 1 when any row is an error.
 */
export async function doctor({ env = process.env, fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const api = apiBase(env);
  const mcp = mcpUrl(env);
  const loaded = loadKey(env);
  const sendable = keyUsable(loaded.key);
  const rows = [];
  const add = (status, name, text_) => rows.push({ status, name, text: text_ });

  const pricing = await apiGet({ base: api, path: '/v1/pricing', fetchImpl });
  if (pricing.ok) add('ok', 'api', `${api}${setBy(env, API_ENV)} - answers: ${readPricing(pricing.json).length} priced items, measured ${stamp(text(pricing.json?.measured_at) ?? '-')}`);
  else add('error', 'api', `${api}${setBy(env, API_ENV)} - ${describe(pricing)}`);

  const probe = await mcpProbe({ url: mcp, key: sendable ? loaded.key : '', fetchImpl });
  add(probe.ok ? 'ok' : 'error', 'mcp', `${mcp}${setBy(env, MCP_ENV)} - ${probe.text}`);

  if (loaded.problem) add('warn', 'key', `${KEY_ENV}: ${loaded.problem}`);
  else if (!loaded.key) add('warn', 'key', `${KEY_ENV}: not set - get one at ${KEY_PAGE}`);
  else {
    const where = loaded.source === 'file' ? `, saved in ${loaded.file}` : ', from the environment';
    add(sendable ? 'ok' : 'warn', 'key', `${KEY_ENV}: ${keyKind(loaded.key)}${where}${sendable ? '' : ' - moid wires a line key (mot_lk_) or a test key (mot_tk_)'}`);
  }

  if (sendable) {
    if (pricing.ok) {
      const b = await apiGet({ base: api, path: '/v1/balance', key: loaded.key, fetchImpl });
      const lines = b.ok ? balanceLines(b.json) : null;
      if (b.ok) add('ok', 'auth', `key accepted by ${hostOf(api)} - ${lines ? lines[0] : 'balance in a shape moid does not know: ' + compact(b.json)}`);
      else add('error', 'auth', `${b.kind === 'network' ? `not checked, ${hostOf(api)} did not answer` : `key refused by ${hostOf(api)}`} - ${describe(b)}`);
    } else add('warn', 'auth', `not checked: ${hostOf(api)} did not answer`);
  }

  const found = detectHosts(env);
  add('info', 'clients', found.length ? `found: ${found.map((id) => HOSTS[id].title).join(', ')}` : `none found - wire one with: npx use-moid install --host ${Object.keys(HOSTS).join(',')}`);

  for (const r of rows) log(`${r.status.padEnd(5)} ${r.name.padEnd(7)} ${r.text}`);

  // The fallback is suggested only for a default address that stayed silent, and only after it was checked.
  const needApi = isDefault(api, DEFAULT_API) && !pricing.ok;
  const needMcp = isDefault(mcp, DEFAULT_MCP) && !probe.ok;
  if (needApi || needMcp) {
    const fApi = needApi ? await apiGet({ base: FALLBACK_API, path: '/v1/pricing', fetchImpl }) : { ok: true };
    const fMcp = needMcp ? await mcpProbe({ url: FALLBACK_MCP, fetchImpl }) : { ok: true };
    const lines = [''];
    if (fApi.ok && fMcp.ok) lines.push('Checked: the same hub answers on mot3r.com.');
    else lines.push(`Checked: mot3r.com does not answer either (${[fApi.ok ? null : `api.mot3r.com ${describe(fApi)}`, fMcp.ok ? null : `mcp.mot3r.com ${fMcp.text}`].filter(Boolean).join('; ')}). Check the connection.`);
    lines.push(...fallbackHint({ api: needApi, mcp: needMcp }));
    for (const l of lines) log(l);
  }
  return { rows, exitCode: rows.some((r) => r.status === 'error') ? 1 : 0 };
}

// --- login with a code (RFC 8628 device authorization) -------------------------------------------

export const DEVICE_START = '/v1/auth/device/start';
export const DEVICE_POLL = '/v1/auth/device/poll';
/** Said when the hub sends no warning of its own. */
export const DEVICE_WARNING = 'Open the activation page yourself and type this code there. Never approve a code someone else sent you.';
const DEVICE_TTL_S = 600;
const POLL_MIN_S = 1;
const POLL_MAX_S = 120;
const SLOW_DOWN_S = 5; // RFC 8628 3.5: slow_down adds 5 seconds to the interval, for this and every later poll
const USER_CODE_RE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;
/** Text from the hub, safe for a terminal: printable ASCII only (no escape sequences, no bidi controls), bounded. */
const printable = (v) => String(v ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 300);
const clampInterval = (v) => Math.min(POLL_MAX_S, Math.max(POLL_MIN_S, Math.round(num(v) ?? 5)));

/**
 * The activation page, as an address that is safe to print and to hand to a browser launcher: https (http only on a
 * loopback address), no user, no query, no fragment, and only plain characters in the host and the path. Anything
 * else is null: moid then refuses the answer instead of showing it.
 */
export function browserSafeUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    return null;
  }
  const loopback = LOOPBACK.includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) return null;
  if (u.username || u.password || u.search || u.hash) return null;
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(u.host) || !/^[A-Za-z0-9._~/-]*$/.test(u.pathname)) return null;
  return u.href;
}

/**
 * Open the activation page in the default browser. No shell is involved: the address goes to the launcher as one
 * argument (rundll32 url.dll on Windows, open on macOS, xdg-open elsewhere), and only an address browserSafeUrl()
 * accepts. The code is never part of the address. Returns whether a launcher was started; a failure is silent.
 */
export function openBrowser(url, { plat = osPlatform(), spawnImpl = spawn } = {}) {
  const safe = browserSafeUrl(url);
  if (!safe) return false;
  const [cmd, args] = plat === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', safe]] : plat === 'darwin' ? ['open', [safe]] : ['xdg-open', [safe]];
  try {
    const child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Log in with a code: POST {api}/v1/auth/device/start, print where to go and the code to type there, then
 * POST {api}/v1/auth/device/poll every `interval` seconds (slow_down adds 5 s) until the hub hands over a line key, says
 * no, or the code expires. The key is saved like `login <key>` and never printed: it is added to `secrets`, which the
 * caller's printing redacts, before anything else happens with it. Resolves to { ok: true, key, file } or { ok: false, code }.
 */
export async function deviceLogin({ env = process.env, fetchImpl = globalThis.fetch, say, warn, now = new Date(), sleep = sleepMs, clock = Date.now, open = openBrowser, noBrowser = false, secrets = [] } = {}) {
  const api = apiBase(env);
  const headers = { 'user-agent': `moid/${VERSION} (node ${process.version}; ${osPlatform()})` };
  const start = await apiPost({ base: api, path: DEVICE_START, body: {}, headers, fetchImpl });
  if (!start.ok) return { ok: false, code: reportFailure({ what: 'login could not start', r: start, base: api, dflt: DEFAULT_API, warn }) };

  const j = start.json || {};
  const deviceCode = typeof j.device_code === 'string' ? j.device_code : '';
  if (deviceCode) secrets.push(deviceCode); // whoever holds it can collect the key: it is never printed either
  const userCode = printable(j.user_code).toUpperCase();
  const uri = browserSafeUrl(j.verification_uri);
  if (!deviceCode || !USER_CODE_RE.test(userCode) || !uri) {
    warn(`login: ${start.url} answered in a shape moid does not know yet (device_code, user_code, verification_uri).`);
    return { ok: false, code: 1 };
  }
  const expiresIn = Math.min(3600, Math.max(1, num(j.expires_in) ?? DEVICE_TTL_S));
  let interval = clampInterval(j.interval);

  say(`Open ${uri} and sign in.`);
  say(`Type this code there: ${userCode}`);
  say(printable(j.warning) || DEVICE_WARNING);
  if (!noBrowser && open(uri)) warn('(the page is opening in your browser; the code is not in the address, type it yourself)');
  warn(`Waiting for approval. The code works for ${Math.round(expiresIn / 60)} min; Ctrl+C stops.`);

  const deadline = clock() + expiresIn * 1000;
  let shaky = false;
  for (;;) {
    await sleep(interval * 1000);
    if (clock() >= deadline) {
      warn('login: the code expired before it was approved. Run npx use-moid login for a new one.');
      return { ok: false, code: 1 };
    }
    const r = await apiPost({ base: api, path: DEVICE_POLL, body: { device_code: deviceCode }, headers, fetchImpl });
    if (r.ok) {
      const key = typeof r.json?.key === 'string' ? r.json.key.trim() : '';
      if (key) secrets.push(key);
      if (!keyUsable(key)) {
        warn(`login: the code was approved, but ${r.url} sent ${key ? keyKind(key) : 'no key'} instead of a line key (mot_lk_). Nothing was saved.`);
        return { ok: false, code: 1 };
      }
      const file = saveKey(envPaths(env), key, now);
      say(`Signed in: ${keyKind(key)}, saved in ${file}.`);
      return { ok: true, key, file };
    }
    if (r.kind === 'http' && r.status === 400 && r.reason === 'authorization_pending') continue;
    if (r.kind === 'http' && ((r.status === 400 && r.reason === 'slow_down') || r.status === 429)) {
      interval = clampInterval(Math.max(interval + SLOW_DOWN_S, num(r.error?.interval) ?? 0));
      continue;
    }
    if (r.kind === 'http' && r.status < 500) {
      const why = {
        expired_token: 'the code expired before it was approved. Run npx use-moid login for a new one.',
        access_denied: 'the request was denied on the activation page. Nothing was saved.',
        device_code_used: 'this code was already used. Run npx use-moid login for a new one.',
        device_code_not_found: 'the hub does not know this code any more. Run npx use-moid login for a new one.',
      }[r.reason];
      if (why) {
        warn(`login: ${why}`);
        return { ok: false, code: 1 };
      }
      return { ok: false, code: reportFailure({ what: 'login failed', r, base: api, dflt: DEFAULT_API, warn }) };
    }
    if (r.kind === 'redirect') return { ok: false, code: reportFailure({ what: 'login failed', r, base: api, dflt: DEFAULT_API, warn }) };
    // nothing came, not JSON, or a 5xx: the hub may be restarting; keep asking until the code expires
    if (!shaky) warn(`login: ${describe(r)} (${r.url}); still waiting.`);
    shaky = true;
  }
}

// --- CLI ----------------------------------------------------------------------------------------

/** The arguments of one run. An unknown option or one without a value throws. */
export function parseArgs(argv) {
  const out = { _: [] };
  const flags = { '--dry-run': 'dryRun', '--help': 'help', '--version': 'version', '--no-browser': 'noBrowser', '--json': 'json', '--serve': 'serve' };
  const valued = { '--host': 'hosts', '--hosts': 'hosts', '--url': 'url', '--from': 'from', '--to': 'to', '--group-by': 'groupBy', '--top-k': 'topK', '--source-type': 'sourceType', '--limit': 'limit', '--name': 'name', '--redirect': 'redirect' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') out.help = true;
    else if (a === '-v') out.version = true;
    else if (flags[a]) out[flags[a]] = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq === -1 ? a : a.slice(0, eq);
      if (!valued[name]) throw new Error(`unknown option ${name}`);
      const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined || (eq === -1 && value.startsWith('--'))) throw new Error(`${name} needs a value`);
      if (valued[name] === 'hosts') out.hosts = String(value).split(',').map((s) => s.trim()).filter(Boolean);
      else out[valued[name]] = value;
    } else out._.push(a);
  }
  if (out.topK !== undefined) {
    const n = Number(out.topK);
    if (!Number.isInteger(n) || n < 1 || n > 25) throw new UsageError('--top-k must be a whole number from 1 to 25');
    out.topK = n;
  }
  if (out.limit !== undefined) {
    const n = Number(out.limit);
    if (!Number.isInteger(n) || n < 1 || n > 500) throw new UsageError('--limit must be a whole number from 1 to 500');
    out.limit = n;
  }
  return out;
}

export const HELP = `moid ${VERSION} - the command for m0id: one identity for your agents.

  npx use-moid                no key: log in with a code, then go on. With a key: wire the clients found here, show the balance
  moid login [--no-browser]
                          log in with a code: open the activation page, sign in, type the code shown here; the key is saved
                          in ~/.moid/config.json by itself and never shown. --no-browser: do not open the page for you
  moid login <key> | -    save a key you already have (-: from stdin, asked hidden on a terminal); MOID_KEY wins over the file
  moid logout             remove the saved key from ~/.moid/config.json (rotate the key in the panel if it leaked)
  moid whoami             who this key is: the key kind, the addresses in use, the mots behind it
  moid mots               the mots (persistent identities) this key sees, with addresses and state
  moid keys               LEDGER: the keys of the account, names and states only - never values, never amounts
  moid balance            what is left on the prepaid wallet
  moid usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group-by meter|key|line|day]
                          what was used, item by item (the last 30 days by default)
  moid pricing            every item the API prices: label, price, unit, state
  moid mom search "<question>" [--top-k 1-25]
                          search mom, the memory of your mots (through the hub, else the MCP gate)
  moid mom add <file|->|"<text>" [--source-type note|file|contact|call|ptt]
                          put text (a file path, "-" for stdin, or literal text) into mom
  moid install [--host ${Object.keys(HOSTS).join(',')}] [--url URL] [--dry-run]
                          write the moid entry into your MCP clients
  moid oidc register --name "<app name>" --redirect <redirect_uri>[,<another>]
                          register your app for "Sign in with m0id" (the hub registers from a panel
                          session today; until it takes a key, moid says exactly that and writes nothing)
  moid mcp [--serve] [--host ...]
                          print ready-to-paste MCP config blocks (Claude Code, Cursor, VS Code, Claude Desktop);
                          --serve: run the stdio bridge to ${DEFAULT_MCP} instead (reads ${KEY_ENV} or the saved key; ${MCP_ENV} overrides the address)
  moid print <client>     show one client's config, write nothing
  moid hosts              supported clients
  moid doctor             check both addresses and the key (the key is sent to the addresses in use, never printed)

Every command answers --json with the same fact its text shows. Nothing secret is ever printed: values are
redacted on the way out, and the command line never carries a key or memory text.

Get a key: ${KEY_PAGE}
Addresses: ${DEFAULT_API} and ${DEFAULT_MCP}. ${API_ENV} and ${MCP_ENV} override them; moid never changes host on its own.
MIT License.`;

/** The key from a hidden prompt (a terminal) or the next line of stdin. Nothing is echoed anywhere. */
function readKey({ input = process.stdin, output = process.stderr } = {}) {
  const tty = input?.isTTY && typeof input.setRawMode === 'function';
  if (!tty) {
    return new Promise((resolveLine) => {
      const rl = createInterface({ input, crlfDelay: Infinity });
      let got = false;
      rl.once('line', (l) => {
        if (got) return;
        got = true;
        rl.close();
        resolveLine(String(l));
      });
      rl.once('close', () => {
        if (got) return;
        got = true;
        resolveLine('');
      });
    });
  }
  return new Promise((resolveLine) => {
    let line = '';
    const stop = (fn, arg) => {
      try {
        input.setRawMode(false);
      } catch {}
      input.off('data', onData);
      input.off('end', onEnd);
      fn(arg);
    };
    // A paste arrives as one chunk ("mot_lk_...\r"), so every character of a chunk is looked at, not the chunk.
    const onData = (chunk) => {
      for (const c of String(chunk)) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          output.write('\n'); // Enter is not echoed in raw mode: the next line starts on its own line
          return stop(resolveLine, line);
        }
        if (c === '\u0003') return stop(() => { output.write('\n'); process.exit(130); });
        if (c === '\u007f' || c === '\b') line = line.slice(0, -1);
        else line += c;
      }
    };
    const onEnd = () => stop(resolveLine, line);
    input.on('data', onData);
    input.on('end', onEnd);
    try {
      input.setRawMode(true);
      input.setEncoding('utf8');
      input.resume();
    } catch {
      stop((_) => resolveLine(''));
    }
  });
}

/** The first non-empty line of stdin (`echo $MOID_KEY | npx use-moid login -`). A terminal gets the hidden prompt instead. */
function readStdinKey(input = process.stdin) {
  if (input?.isTTY && typeof input.setRawMode === 'function') return readKey({ input });
  return new Promise((resolveLine) => {
    let all = '';
    input.on('data', (c) => (all += c));
    input.on('error', () => resolveLine(all));
    input.on('end', () => {
      const line = all.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
      resolveLine(line ?? '');
    });
    if (input.resume) input.resume();
  });
}

async function runInstall({ a, env, loaded, say, warn }) {
  const kind = keyKind(loaded.key);
  if (loaded.source !== 'env') {
    warn(
      loaded.source === 'file'
        ? `note: the key comes from ${loaded.file}. Claude Code and Cursor read it from the ${KEY_ENV} variable instead, so set that variable before you start them.`
        : `note: ${KEY_ENV} is not set and no key is saved. Claude Code and Cursor read the key from that variable, so set it before you start them. Get a key at ${KEY_PAGE}`,
    );
  } else if (kind.startsWith('test')) {
    warn('note: a test key lists the tools and runs the trial families only. Attaching needs a line key (mot_lk_).');
  }
  const rows = install({ hosts: a.hosts, url: a.url || env[MCP_ENV] || DEFAULT_MCP, env, dryRun: a.dryRun });
  if (!rows.length) say(`No supported client found. Pick one: npx use-moid install --host ${Object.keys(HOSTS).join(',')}`);
  for (const r of rows) {
    say(`\n[${r.status}] ${HOSTS[r.host]?.title || r.host}${r.file ? ` - ${r.file}` : ''}${r.backup ? ` (backup: ${r.backup})` : ''}`);
    if (r.detail) say(r.detail.replace(/^/gm, '  '));
  }
  const failed = rows.some((r) => r.status === 'error');
  // 14.12: the first thing the agent does with this key. A key from the code login is the m0tor's own line key, not a cable:
  // the gate answers line_attach with 403 for it, and its MCP instructions start the agent with mIRC_list instead.
  if (!failed) say(`\nNext: restart the client, then tell your agent: ${FIRST_PROMPT}\nCheck anytime: npx use-moid doctor`);
  return failed;
}

/** Print a failed call: what happened, what to do, and what to set when a default address stayed silent. */
function reportFailure({ what, r, base, dflt, warn }) {
  warn(`${what}: ${describe(r)}${r.url ? ` (${r.url})` : ''}`);
  const tip = r.kind === 'http' ? advice(r.status, r.reason) : null;
  if (tip) warn(tip);
  if (isDefault(base, dflt) && silent(r)) for (const l of fallbackHint({ api: dflt === DEFAULT_API, mcp: dflt === DEFAULT_MCP })) warn(l);
  return 1;
}

/**
 * One run of the command. Returns the exit status: 0 done, 1 a step failed, 2 the command line was wrong.
 * `io` carries what a test replaces: log, error, env, fetch, now, stdin.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const now = io.now ?? new Date();
  const stdin = io.stdin ?? process.stdin;
  const loaded = loadKey(env);
  const typed = argv.find((x) => /^mot_[A-Za-z0-9_]+$/.test(x)); // a key given on the command line is never echoed
  const secrets = []; // what a run learns on the way (the device code, the key it brings) is never echoed either
  const scrub = (s) => [loaded.key, typed, ...secrets].reduce((t, k) => redact(t, k), String(s));
  const say = (s) => log(scrub(s));
  const warn = (s) => error(scrub(s));
  // `--json`: the same fact as the text, as machine-readable JSON. Text goes through the same redaction.
  const emit = (data, lines) => {
    if (a.json) log(scrub(JSON.stringify(data, null, 2)));
    else log(scrub((lines ?? []).join('\n')));
  };

  let a;
  try {
    a = parseArgs(argv);
  } catch (e) {
    warn(`moid: ${e.message}\n\n${HELP}`);
    return 2;
  }
  const cmd = a._[0];
  if (a.version) {
    log(VERSION);
    return 0;
  }
  if (a.help || cmd === 'help') {
    log(HELP);
    return 0;
  }

  const device = { env, fetchImpl, say, warn, now, sleep: io.sleep, clock: io.clock, open: io.openBrowser, secrets };
  try {
    if (!cmd) {
      if (loaded.problem) warn(`warning: ${loaded.problem}`);
      let current = loaded;
      if (!loaded.key) {
        say(ABOUT);
        const d = await deviceLogin({ ...device, noBrowser: a.noBrowser });
        if (!d.ok) {
          for (const l of NO_KEY) warn(l);
          return d.code;
        }
        current = { key: d.key, source: 'file', file: d.file, problem: null };
      }
      const failed = await runInstall({ a, env, loaded: current, say, warn });
      const code = await runBalance({ a, env, loaded: current, fetchImpl, emit, warn });
      return failed || code ? 1 : 0;
    }
    if (cmd === 'hosts') {
      say(Object.entries(HOSTS).map(([id, h]) => `${id.padEnd(15)} ${h.title}`).join('\n'));
      return 0;
    }
    if (cmd === 'print') {
      if (!HOSTS[a._[1]]) {
        warn(`usage: npx use-moid print <client> - try: ${Object.keys(HOSTS).join(',')}`);
        return 2;
      }
      say(renderHost(a._[1], { url: a.url || env[MCP_ENV] || DEFAULT_MCP }));
      return 0;
    }
    if (cmd === 'login') {
      if (a._.length > 2) {
        warn('usage: npx use-moid login [--no-browser] | npx use-moid login <key> | npx use-moid login -');
        return 2;
      }
      let key = a._[1];
      if (key === undefined) {
        const d = await deviceLogin({ ...device, noBrowser: a.noBrowser });
        if (!d.ok) return d.code;
        if (env[KEY_ENV]) warn(`note: ${KEY_ENV} is set in this shell and wins over the saved file.`);
        say('Next: npx use-moid  (wires the clients found here and shows the balance)');
        return 0;
      }
      if (key === '-') {
        if (stdin?.isTTY) warn('login: paste the key (mot_lk_ or mot_tk_) and press Enter - it is not shown as you type.');
        key = (await readStdinKey(stdin)).trim();
      }
      if (!key) {
        warn(`login: no key was given. Run npx use-moid login to log in with a code, or pipe a key: npx use-moid login -. Get one at ${KEY_PAGE}`);
        return 2;
      }
      if (!keyUsable(key)) {
        warn(`That is not a key moid can save: ${keyKind(key)}. A key starts with mot_lk_ (line) or mot_tk_ (test). Get one at ${KEY_PAGE}`);
        return 2;
      }
      const file = saveKey(envPaths(env), key, now);
      say(`Saved: ${keyKind(key)}, in ${file}. Only the format was checked; nothing was sent.`);
      if (env[KEY_ENV]) warn(`note: ${KEY_ENV} is set in this shell and wins over the saved file.`);
      say('Next: npx use-moid  (wires the clients found here and shows the balance)');
      return 0;
    }
    if (cmd === 'install') return (await runInstall({ a, env, loaded, say, warn })) ? 1 : 0;
    if (cmd === 'mcp') {
      // 0.2: plain `mcp` prints the config blocks; the stdio bridge moved to `mcp --serve` (install writes that form).
      if (a.serve) {
        await runShim({ url: a.url || env[MCP_ENV] || DEFAULT_MCP, env, key: loaded.key, fetchImpl });
        return 0;
      }
      const ids = a.hosts?.length ? a.hosts : ['claude-code', 'cursor', 'vscode', 'claude-desktop'];
      const unknown = ids.filter((id) => !HOSTS[id]);
      if (unknown.length) {
        warn(`usage: npx use-moid mcp [--serve] [--host ...] - clients: ${Object.keys(HOSTS).join(',')}`);
        return 2;
      }
      const url = a.url || env[MCP_ENV] || DEFAULT_MCP;
      const note = 'Restart the client after pasting; the key rides in MOID_KEY, not in these blocks.';
      if (a.json) emit({ command: 'mcp', url, note, blocks: Object.fromEntries(ids.map((id) => [id, renderHost(id, { url })])) });
      else {
        say(mcpConfigBlocks({ ids, url }).join('\n\n'));
        say('');
        say(note);
      }
      return 0;
    }
    if (cmd === 'logout') {
      const file = keyFile(envPaths(env));
      if (loaded.source === 'env') {
        rmSync(file, { force: true }); // clean the file anyway, but say what still holds a key
        warn(`logout: ${KEY_ENV} is set in this shell and still carries a key; unset it to be signed out.`);
        return 0;
      }
      if (!existsSync(file)) {
        say(`Already signed out: ${file} has no key.`);
        return 0;
      }
      rmSync(file, { force: true });
      say(`Signed out: the key saved in ${file} was removed.`);
      warn('The key still exists on the hub side. If it leaked, rotate it in the panel (POST /v1/keys/:id/rotate needs the panel).');
      return 0;
    }
    if (cmd === 'whoami') {
      if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
      const r = await apiGet({ base: apiBase(env), path: '/v1/lines', key: loaded.key, fetchImpl });
      if (!r.ok) return reportFailure({ what: 'whoami failed', r, base: apiBase(env), dflt: DEFAULT_API, warn });
      const mots = readMots(r.json);
      if (!mots) return warn(`whoami: ${r.url} answered in a shape moid does not know yet: ${compact(r.json)}`), 1;
      const lines = whoamiLines({ mots, keyKindLabel: keyKind(loaded.key), api: apiBase(env), mcp: mcpUrl(env) });
      emit({ command: 'whoami', key_kind: keyKind(loaded.key), api: apiBase(env), mcp: mcpUrl(env), mots }, lines);
      return 0;
    }
    if (cmd === 'mots') {
      if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
      const r = await apiGet({ base: apiBase(env), path: '/v1/lines', key: loaded.key, fetchImpl });
      if (!r.ok) return reportFailure({ what: 'mots failed', r, base: apiBase(env), dflt: DEFAULT_API, warn });
      const mots = readMots(r.json);
      if (!mots) return warn(`mots: ${r.url} answered in a shape moid does not know yet: ${compact(r.json)}`), 1;
      emit({ command: 'mots', source: `GET ${r.url}`, mots }, motsLines({ mots, url: r.url }));
      return 0;
    }
    if (cmd === 'keys') {
      if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
      const r = await apiGet({ base: apiBase(env), path: '/v1/keys', key: loaded.key, fetchImpl });
      if (!r.ok) {
        if (r.kind === 'http' && r.status === 403 && r.reason === 'key_kind_not_allowed') {
          warn(`keys: the hub lists the account's keys to the root key (mot_sk_) only; a ${keyKind(loaded.key)} is refused (key_kind_not_allowed).`);
          warn('LEDGER stays what it is: names and states, never values.');
          return 1;
        }
        return reportFailure({ what: 'keys failed', r, base: apiBase(env), dflt: DEFAULT_API, warn });
      }
      const keys = readKeys(r.json);
      if (!keys) return warn(`keys: ${r.url} answered in a shape moid does not know yet: ${compact(r.json)}`), 1;
      emit({ command: 'keys', source: `GET ${r.url}`, withheld: keys.withheld, keys: keys.rows }, keysLines({ keys, url: r.url }));
      return 0;
    }
    if (cmd === 'mom') {
      if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
      const sub = a._[1];
      const api = apiBase(env);
      const gate = a.url || env[MCP_ENV] || DEFAULT_MCP;
      if (sub === 'search') {
        const query = a._[2];
        if (!query) {
          warn('usage: npx use-moid mom search "<question>" [--top-k 1-25]');
          return 2;
        }
        const r = await momSearch({ api, mcp: gate, key: loaded.key, query, topK: a.topK ?? 8, fetchImpl });
        if (r.mode === 'none') {
          warn(`mom search failed. REST: ${typeof r.restWhy === 'string' ? r.restWhy : `HTTP ${r.restWhy.status} ${r.restWhy.reason ?? r.restWhy.message ?? ''}`.trim()}. MCP: ${r.mcpWhy}.`);
          momMissingHint({ warn });
          return 1;
        }
        const head = r.mode === 'rest' ? `Searched mom over GET-equivalent REST (${r.url}).` : `Searched mom through the MCP gate (${r.url}, tool ${r.tool}).`;
        const body = r.mode === 'rest' ? compact(r.json) : r.text;
        say(`${head}\n\n${scrub(body)}`);
        if (!a.json) return 0;
        emit({ command: 'mom search', mode: r.mode, source: r.url, query, top_k: a.topK ?? 8, result: r.mode === 'rest' ? r.json : r.text });
        return 0;
      }
      if (sub === 'add') {
        const target = a._[2];
        if (!target) {
          warn('usage: npx use-moid mom add <file|->|"<text>" [--source-type note|file|contact|call|ptt]');
          return 2;
        }
        const sourceType = MOM_SOURCE_TYPES.includes(a.sourceType) ? a.sourceType : undefined;
        if (a.sourceType !== undefined && !sourceType) {
          warn(`mom add: --source-type must be one of ${MOM_SOURCE_TYPES.join(', ')} (got "${a.sourceType}")`);
          return 2;
        }
        let content;
        let title;
        if (target === '-') {
          content = (await readStdinKey(stdin)) || ''; // stdin reuse: first non-empty input, nothing echoed
          if (!content) {
            warn('mom add: stdin was empty; nothing was written.');
            return 2;
          }
        } else if (existsSync(target)) {
          content = readFileSync(target, 'utf8');
          title = basename(target);
          warn(`mom add: reading ${title} (${content.length} characters) as ${sourceType ?? 'file'}.`);
        } else {
          content = target; // literal text on the command line
        }
        if (!content.trim()) {
          warn('mom add: nothing to add (empty content).');
          return 2;
        }
        const r = await momAdd({ api, mcp: gate, key: loaded.key, content, sourceType: sourceType ?? 'file', title, fetchImpl });
        if (r.mode === 'none') {
          warn(`mom add failed. REST: ${typeof r.restWhy === 'string' ? r.restWhy : `HTTP ${r.restWhy.status} ${r.restWhy.reason ?? r.restWhy.message ?? ''}`.trim()}. MCP: ${r.mcpWhy}.`);
          momMissingHint({ warn });
          return 1;
        }
        const head = r.mode === 'rest' ? `Added to mom over REST (${r.url}).` : `Added to mom through the MCP gate (${r.url}, tool ${r.tool}).`;
        const body = r.mode === 'rest' ? compact(r.json) : r.text;
        say(`${head}\n\n${scrub(body)}`);
        if (a.json) emit({ command: 'mom add', mode: r.mode, source: r.url, source_type: sourceType ?? 'file', title: title ?? null, result: r.mode === 'rest' ? r.json : r.text });
        return 0;
      }
      warn('usage: npx use-moid mom search "<question>" | npx use-moid mom add <file|->|"<text>"');
      return 2;
    }
    if (cmd === 'oidc') {
      const sub = a._[1];
      if (sub !== 'register') {
        warn('usage: npx use-moid oidc register --name "<app name>" --redirect <redirect_uri>[,<another>]');
        return 2;
      }
      if (!a.name || !a.redirect) {
        warn('usage: npx use-moid oidc register --name "<app name>" --redirect <redirect_uri>[,<another>]');
        return 2;
      }
      if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
      const uris = a.redirect.split(',').map((s) => s.trim()).filter(Boolean);
      const api = apiBase(env);
      const r = await apiPost({ base: api, path: '/v1/oidc/clients', key: loaded.key, body: { client_name: a.name, redirect_uris: uris }, fetchImpl });
      if (r.ok) {
        emit({ command: 'oidc register', source: `POST ${r.url}`, client: r.json }, [
          `Registered "${r.json.client_name ?? a.name}" as ${r.json.client_id ?? '(the hub sent no client_id)'}.`,
          `Redirect URIs: ${(r.json.redirect_uris ?? uris).join(', ')}`,
          `Source: POST ${r.url}`,
        ]);
        return 0;
      }
      if (r.kind === 'http' && (r.status === 401 || r.status === 403)) {
        // Stub, per the 0.2 order: the hub registers OIDC clients from a PANEL SESSION (PANEL_COOKIE),
        // not from a key. Until the hub takes a key here, the CLI says exactly what is missing.
        warn('oidc register: this hub has no key-authenticated registration endpoint yet (stub).');
        warn('What the hub reads today: POST /v1/oidc/clients with the panel session cookie (PANEL_COOKIE), owner or admin of the account.');
        warn('What is needed to make this command work: let POST /v1/oidc/clients accept a Bearer key (mot_lk_ or mot_sk_) of the same account.');
        warn('Nothing was registered. Meanwhile: register the app in the m0id panel (the same form: client name and redirect URIs), then wire it with moid-oidc.');
        return 1;
      }
      return reportFailure({ what: 'oidc register failed', r, base: api, dflt: DEFAULT_API, warn });
    }
    if (cmd === 'doctor') return (await doctor({ env, fetchImpl, log: say })).exitCode;
    // `return await`: a refusal raised inside the command must land in this try, not escape as a rejected promise.
    if (cmd === 'balance') return await runBalance({ a, env, loaded, fetchImpl, emit, warn });
    if (cmd === 'usage') return await runUsage({ a, env, loaded, fetchImpl, now, emit, warn });
    if (cmd === 'pricing') return await runPricing({ env, fetchImpl, now, emit, warn });
  } catch (e) {
    warn(`moid: ${e.message}`);
    return e instanceof UsageError ? 2 : 1;
  }
  warn(`unknown command "${cmd}"\n\n${HELP}`);
  return 2;
}

async function runBalance({ a, env, loaded, fetchImpl, emit, warn }) {
  const api = apiBase(env);
  if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
  const r = await apiGet({ base: api, path: '/v1/balance', key: loaded.key, fetchImpl });
  if (!r.ok) return reportFailure({ what: 'balance failed', r, base: api, dflt: DEFAULT_API, warn });
  const lines = balanceLines(r.json);
  if (!lines) return warn(`balance: ${r.url} answered in a shape moid does not know yet: ${compact(r.json)}`), 1;
  emit({ command: 'balance', source: `GET ${r.url}${setBy(env, API_ENV)}`, balance: r.json }, [...lines, `Source: GET ${r.url}${setBy(env, API_ENV)}`]);
  return 0;
}

async function runUsage({ a, env, loaded, fetchImpl, now, emit, warn }) {
  const range = usageRange({ from: a.from, to: a.to, groupBy: a.groupBy }, now);
  const api = apiBase(env);
  if (!loaded.key) return warn(`No key: ${KEY_ENV} is not set and ${loaded.file} has none. Get one at ${KEY_PAGE}, then: npx use-moid login <key>`), 1;
  const r = await apiGet({ base: api, path: `/v1/usage?from=${range.from}&to=${range.to}&group_by=${range.groupBy}`, key: loaded.key, fetchImpl });
  if (!r.ok) return reportFailure({ what: 'usage failed', r, base: api, dflt: DEFAULT_API, warn });
  const usage = readUsage(r.json);
  if (!usage) return warn(`usage: ${r.url} answered in a shape moid does not know yet: ${compact(r.json)}`), 1;
  const p = await apiGet({ base: api, path: '/v1/pricing', fetchImpl });
  if (!p.ok) warn(`names and units come from /v1/pricing, which did not answer: ${describe(p)}`);
  const lines = usageLines({ usage, pricing: p.ok ? readPricing(p.json) : [], from: range.from, to: range.to, groupBy: range.groupBy, url: r.url });
  emit({ command: 'usage', source: `GET ${r.url}`, from: range.from, to: range.to, group_by: range.groupBy, usage: r.json }, lines);
  return 0;
}

async function runPricing({ env, fetchImpl, now, emit, warn }) {
  const api = apiBase(env);
  const r = await apiGet({ base: api, path: '/v1/pricing', fetchImpl });
  if (!r.ok) return reportFailure({ what: 'pricing failed', r, base: api, dflt: DEFAULT_API, warn });
  const lines = pricingLines({ json: r.json, url: r.url, now });
  if (readPricing(r.json).length === 0) return warn(`pricing: ${r.url} listed no price: ${compact(r.json)}`), 1;
  emit({ command: 'pricing', source: `GET ${r.url}`, pricing: r.json }, lines);
  return 0;
}

// npm puts a symlink (or a .cmd shim) in .bin, so process.argv[1] - the link - and import.meta.url - the file behind
// it - differ on Linux and macOS. Both are resolved to their real path before they are compared, or `npx use-moid`
// would start, match nothing and exit 0 without a word.
const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
    const b = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  main().then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (e) => {
      console.error(`moid: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
