// mo.core/v1: load the brand-neutral core and the brand files, check them, compose them, resolve names.
// No dependencies, no network, no I/O except the load* functions.
//
//   catalog.json      the core: modules, statuses, prefixes, tools. Names no product.
//   brands/<id>.json  one product: its surfaces, the core tools it serves (as they are, or under older names that
//                     keep working there) and the few tools only that product has.
//
// composeCatalog() merges both into one catalog of the full shape (tools with as_is and aliases per surface).
// validateCatalog() checks that shape; validateCore() and validateBrand() check the split; validateAll() runs all three.
import { readFileSync, readdirSync } from 'node:fs';

export const CONTRACT = 'mo.core/v1';

// Canonical name: <prefix>_<word>[_<word>...]. The prefix may keep capitals (family prefixes such as mDM);
// every word after it is lowercase. This is a subset of the MCP tool-name rule ^[a-zA-Z0-9_-]{1,64}$.
export const CANONICAL_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[a-z0-9]+)+$/;
export const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
// Legacy names may be anything a surface ever listed, including dots.
export const ALIAS_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// Product brands. The core never names one; a brand file may name its own product.
export const BRAND_RE = /mosadd|mot3r|3t3r|m0s/i;

export const SUMMARY_MAX = 200;
const TOOL_KEYS = new Set(['name', 'module', 'status', 'summary', 'note', 'as_is', 'aliases']);
const ALIAS_KEYS = new Set(['name', 'surfaces', 'note']);
const CORE_KEYS = new Set(['contract', 'stage', 'as_of', 'about', 'modules', 'statuses', 'prefixes', 'tools']);
const CORE_TOOL_KEYS = new Set(['name', 'module', 'status', 'summary', 'note']);
const BRAND_KEYS = new Set(['contract', 'brand', 'name', 'as_of', 'about', 'surfaces', 'prefixes', 'tools', 'serves']);
const SERVE_KEYS = new Set(['tool', 'as_is', 'aliases']);
const ID_RE = /^[a-z0-9-]+$/;

const CORE_URL = new URL('./catalog.json', import.meta.url);
const readJson = (url) => JSON.parse(readFileSync(url, 'utf8'));

/** The core file as it is on disk. */
export function loadCore(url = CORE_URL) {
  return readJson(url);
}

/** Every brands/*.json next to the core, sorted by file name. A missing folder means no brands. */
export function loadBrands(dir = new URL('./brands/', CORE_URL)) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return files.map((f) => readJson(new URL(f, dir)));
}

/** The composed catalog: the core plus every brand file next to it. */
export function loadCatalog(url = CORE_URL) {
  return composeCatalog(loadCore(url), loadBrands(new URL('./brands/', url)));
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const prefixOf = (name) => name.slice(0, name.indexOf('_'));
const nonAscii = (s) => /[^\x20-\x7e]/.test(s);

/**
 * Merge the core and the brand files into one catalog of the full shape. Pure: the inputs are not changed.
 * The same alias on the same tool from two brands becomes one alias with both surfaces.
 * Broken references are left out here and reported by validateBrand().
 */
export function composeCatalog(core, brands = []) {
  const tools = [...(core.tools ?? []), ...brands.flatMap((b) => (Array.isArray(b.tools) ? b.tools : []))].map((t) =>
    isObj(t) ? { ...t } : t,
  );
  const byName = new Map(tools.filter(isObj).map((t) => [t.name, t]));
  for (const b of brands) {
    for (const e of Array.isArray(b.serves) ? b.serves : []) {
      const t = isObj(e) ? byName.get(e.tool) : undefined;
      if (!t) continue;
      if (Array.isArray(e.as_is)) t.as_is = [...(t.as_is ?? []), ...e.as_is];
      for (const a of Array.isArray(e.aliases) ? e.aliases : []) {
        if (!isObj(a)) continue;
        t.aliases = t.aliases ? [...t.aliases] : [];
        const i = t.aliases.findIndex((x) => x.name === a.name);
        const surfaces = Array.isArray(a.surfaces) ? a.surfaces : [];
        if (i === -1) t.aliases.push({ ...a, surfaces: [...surfaces] });
        else t.aliases[i] = { ...t.aliases[i], ...(a.note && !t.aliases[i].note ? { note: a.note } : {}), surfaces: [...t.aliases[i].surfaces, ...surfaces] };
      }
    }
  }
  const prefixes = { ...(core.prefixes ?? {}) };
  for (const b of brands) if (isObj(b.prefixes)) for (const [k, v] of Object.entries(b.prefixes)) if (!Object.hasOwn(prefixes, k)) prefixes[k] = v;
  return {
    contract: core.contract,
    stage: core.stage,
    as_of: core.as_of,
    about: core.about,
    brands: brands.map((b) => b.brand),
    modules: core.modules,
    surfaces: brands.flatMap((b) => (Array.isArray(b.surfaces) ? b.surfaces : []).map((s) => (isObj(s) ? { ...s, brand: b.brand } : s))),
    statuses: core.statuses,
    prefixes,
    tools,
  };
}

/** Every string in a value, keys included, with the path where it was found. */
function* strings(v, path = '') {
  if (typeof v === 'string') yield [path, v];
  else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* strings(v[i], `${path}[${i}]`);
  else if (isObj(v))
    for (const [k, x] of Object.entries(v)) {
      yield [`${path}.${k} (key)`, k];
      yield* strings(x, `${path}.${k}`);
    }
}

/** Problems of the core file alone (K1...). The core is brand-neutral: no surfaces, no aliases, no product names. */
export function validateCore(core) {
  const p = [];
  const bad = (code, msg) => p.push(`${code}: ${msg}`);
  if (!isObj(core)) return ['K1: core is not an object'];
  // K1 shape: brand data (surfaces, as_is, aliases) lives in brands/*.json, never in the core
  for (const k of Object.keys(core)) if (!CORE_KEYS.has(k)) bad('K1', `core has field "${k}"; surfaces and brand data belong in brands/*.json`);
  for (const t of Array.isArray(core.tools) ? core.tools : [])
    if (isObj(t)) for (const k of Object.keys(t)) if (!CORE_TOOL_KEYS.has(k)) bad('K1', `core tool ${t.name}: field "${k}" belongs in a brand file (serves)`);
  // K2 no product brand anywhere in the core
  // K3 plain ASCII everywhere in the core
  for (const [path, s] of strings(core)) {
    const m = BRAND_RE.exec(s);
    if (m) bad('K2', `core names a product brand ("${m[0]}") at ${path || '.'}`);
    if (nonAscii(s)) bad('K3', `core text must be plain ASCII at ${path || '.'}`);
  }
  return p;
}

/** Problems of one brand file (B1...), checked against the core and the ids already taken by other brands. */
export function validateBrand(brand, core, taken = { brands: new Set(), surfaces: new Set(), prefixes: new Set() }) {
  const p = [];
  const id = isObj(brand) && typeof brand.brand === 'string' ? brand.brand : '?';
  const bad = (code, msg) => p.push(`${code}: brand ${id}: ${msg}`);
  if (!isObj(brand)) return ['B1: brand file is not an object'];

  // B1 header and surfaces
  for (const k of Object.keys(brand)) if (!BRAND_KEYS.has(k)) bad('B1', `unknown field "${k}"`);
  if (brand.contract !== CONTRACT) bad('B1', `contract must be ${CONTRACT}, got ${JSON.stringify(brand.contract)}`);
  if (typeof brand.brand !== 'string' || !ID_RE.test(brand.brand)) bad('B1', 'brand id must be lowercase letters, digits and dashes');
  else if (taken.brands.has(brand.brand)) bad('B1', 'brand id is used by another brand file');
  if (typeof brand.name !== 'string' || brand.name.trim() === '') bad('B1', 'name is missing');
  const own = new Set();
  if (!Array.isArray(brand.surfaces) || brand.surfaces.length === 0) bad('B1', 'surfaces must be a non-empty array');
  else
    for (const s of brand.surfaces) {
      if (!isObj(s) || typeof s.id !== 'string' || !ID_RE.test(s.id) || typeof s.label !== 'string') bad('B1', `surface invalid: ${JSON.stringify(s)}`);
      else if (own.has(s.id) || taken.surfaces.has(s.id)) bad('B1', `surface id "${s.id}" is used twice`);
      else own.add(s.id);
    }
  for (const [path, s] of strings(brand)) if (nonAscii(s)) bad('B1', `text must be plain ASCII at ${path}`);

  // B2 own prefixes and tools: only what this product alone has; never redefine the core
  const coreTools = new Set((core.tools ?? []).map((t) => t?.name));
  const corePrefixes = new Set(Object.keys(core.prefixes ?? {}));
  if (brand.prefixes !== undefined && !isObj(brand.prefixes)) bad('B2', 'prefixes must be an object');
  for (const pre of Object.keys(isObj(brand.prefixes) ? brand.prefixes : {})) {
    if (corePrefixes.has(pre)) bad('B2', `prefix "${pre}" is already in the core`);
    else if (taken.prefixes.has(pre)) bad('B2', `prefix "${pre}" is already registered by another brand`);
  }
  const ownTools = new Set();
  if (brand.tools !== undefined && !Array.isArray(brand.tools)) bad('B2', 'tools must be an array');
  for (const t of Array.isArray(brand.tools) ? brand.tools : []) {
    if (!isObj(t) || typeof t.name !== 'string') {
      bad('B2', `tool without a name: ${JSON.stringify(t)}`);
      continue;
    }
    for (const k of Object.keys(t)) if (!CORE_TOOL_KEYS.has(k)) bad('B2', `tool ${t.name}: field "${k}" belongs in serves`);
    if (coreTools.has(t.name)) bad('B2', `tool ${t.name} is already in the core`);
    const pre = prefixOf(t.name);
    if (pre && !Object.hasOwn(brand.prefixes ?? {}, pre) && !corePrefixes.has(pre)) bad('B2', `tool ${t.name}: prefix "${pre}" is registered neither here nor in the core`);
    ownTools.add(t.name);
  }

  // B3 serves: which tool, on which of this brand's own surfaces, under which name
  if (!Array.isArray(brand.serves) || brand.serves.length === 0) bad('B3', 'serves must be a non-empty array');
  const served = new Set();
  for (const e of Array.isArray(brand.serves) ? brand.serves : []) {
    if (!isObj(e) || typeof e.tool !== 'string') {
      bad('B3', `serves entry without a tool: ${JSON.stringify(e)}`);
      continue;
    }
    for (const k of Object.keys(e)) if (!SERVE_KEYS.has(k)) bad('B3', `serves ${e.tool}: unknown field "${k}"`);
    if (!coreTools.has(e.tool) && !ownTools.has(e.tool)) bad('B3', `serves unknown tool ${e.tool}`);
    if (served.has(e.tool)) bad('B3', `serves ${e.tool} twice; use one entry per tool`);
    served.add(e.tool);
    if (e.as_is === undefined && e.aliases === undefined) bad('B3', `serves ${e.tool}: give as_is or aliases`);
    const surfaces = [...(Array.isArray(e.as_is) ? e.as_is : []), ...(Array.isArray(e.aliases) ? e.aliases.flatMap((a) => (isObj(a) && Array.isArray(a.surfaces) ? a.surfaces : [])) : [])];
    for (const sf of surfaces) if (!own.has(sf)) bad('B3', `serves ${e.tool} on surface "${sf}", which is not a surface of this brand`);
    const names = new Set();
    for (const a of Array.isArray(e.aliases) ? e.aliases : []) {
      if (!isObj(a)) continue;
      if (names.has(a.name)) bad('B3', `serves ${e.tool}: alias ${a.name} is listed twice`);
      names.add(a.name);
    }
  }
  for (const t of ownTools) if (!served.has(t)) bad('B3', `tool ${t} is defined here but this brand does not serve it`);
  return p;
}

/** All problems of a catalog, as strings that start with a rule code (C1...). Empty array = conformant. */
export function validateCatalog(c) {
  const p = [];
  const bad = (code, msg) => p.push(`${code}: ${msg}`);

  // C1 header
  if (!isObj(c)) return ['C1: catalog is not an object'];
  if (c.contract !== CONTRACT) bad('C1', `contract must be ${CONTRACT}, got ${JSON.stringify(c.contract)}`);
  for (const k of ['modules', 'surfaces']) if (!Array.isArray(c[k]) || c[k].length === 0) bad('C1', `${k} must be a non-empty array`);
  for (const k of ['statuses', 'prefixes']) if (!isObj(c[k]) || Object.keys(c[k]).length === 0) bad('C1', `${k} must be a non-empty object`);
  if (!Array.isArray(c.tools) || c.tools.length === 0) {
    bad('C1', 'tools must be a non-empty array');
    return p;
  }
  if (p.length) return p;

  // C2 registries: ids unique and well formed
  const moduleIds = new Set();
  for (const m of c.modules) {
    if (!isObj(m) || typeof m.id !== 'string' || !ID_RE.test(m.id)) bad('C2', `module id invalid: ${JSON.stringify(m)}`);
    else if (moduleIds.has(m.id)) bad('C2', `duplicate module id: ${m.id}`);
    else moduleIds.add(m.id);
  }
  const surfaceIds = new Set();
  for (const s of c.surfaces) {
    if (!isObj(s) || typeof s.id !== 'string' || !ID_RE.test(s.id)) bad('C2', `surface id invalid: ${JSON.stringify(s)}`);
    else if (surfaceIds.has(s.id)) bad('C2', `duplicate surface id: ${s.id}`);
    else surfaceIds.add(s.id);
  }

  // Index first: aliases and canonical names are checked against each other.
  const canonical = new Map(); // lower-case name -> tool
  for (const t of c.tools) if (isObj(t) && typeof t.name === 'string') canonical.set(t.name.toLowerCase(), t);
  const aliasOwner = new Map(); // alias -> tool name
  const usedPrefixes = new Set();

  for (const t of c.tools) {
    if (!isObj(t) || typeof t.name !== 'string') {
      bad('N1', `tool without a name: ${JSON.stringify(t)}`);
      continue;
    }
    const n = t.name;

    // N1..N4 canonical name
    if (!CANONICAL_RE.test(n) || !MCP_NAME_RE.test(n)) bad('N1', `canonical name has the wrong shape: ${n}`);
    else {
      const pre = prefixOf(n);
      usedPrefixes.add(pre);
      if (!Object.hasOwn(c.prefixes, pre)) bad('N3', `${n}: prefix "${pre}" is not registered in prefixes`);
    }
    if (canonical.get(n.toLowerCase()) !== t) bad('N2', `duplicate canonical name (case-insensitive): ${n}`);

    // T1..T5 fields
    for (const k of Object.keys(t)) if (!TOOL_KEYS.has(k)) bad('T5', `${n}: unknown field "${k}"`);
    if (!moduleIds.has(t.module)) bad('T1', `${n}: module "${t.module}" is not in the module list`);
    if (!Object.hasOwn(c.statuses, t.status)) bad('T2', `${n}: status "${t.status}" is not in statuses`);
    const s = t.summary;
    if (typeof s !== 'string' || s.trim() === '') bad('T3', `${n}: summary is missing`);
    else {
      if (s.length > SUMMARY_MAX) bad('T3', `${n}: summary is longer than ${SUMMARY_MAX} characters`);
      if (!/[.!?]$/.test(s)) bad('T3', `${n}: summary must end with a full stop`);
      if (/[.!?]\s+[A-Z]/.test(s) || /\n/.test(s)) bad('T3', `${n}: summary must be one sentence`);
      if (nonAscii(s)) bad('T4', `${n}: summary must be plain ASCII English`);
      if (BRAND_RE.test(s)) bad('T4', `${n}: summary names a product`);
    }
    if (t.note !== undefined && (typeof t.note !== 'string' || nonAscii(t.note))) bad('T4', `${n}: note must be plain ASCII text`);

    // S1/S2 surfaces
    const known = new Set();
    if (t.as_is !== undefined) {
      if (!Array.isArray(t.as_is) || t.as_is.length === 0) bad('S1', `${n}: as_is must be a non-empty array when present`);
      else
        for (const sf of t.as_is) {
          if (!surfaceIds.has(sf)) bad('S1', `${n}: as_is names unknown surface "${sf}"`);
          if (known.has(sf)) bad('S1', `${n}: as_is repeats surface "${sf}"`);
          known.add(sf);
        }
    }

    // A1..A5 aliases
    if (t.aliases !== undefined && (!Array.isArray(t.aliases) || t.aliases.length === 0)) bad('A1', `${n}: aliases must be a non-empty array when present`);
    for (const a of Array.isArray(t.aliases) ? t.aliases : []) {
      if (!isObj(a) || typeof a.name !== 'string' || !ALIAS_RE.test(a.name)) {
        bad('A1', `${n}: alias has the wrong shape: ${JSON.stringify(a)}`);
        continue;
      }
      for (const k of Object.keys(a)) if (!ALIAS_KEYS.has(k)) bad('A1', `${n}: alias ${a.name} has unknown field "${k}"`);
      if (a.name === n) bad('A2', `${n}: alias repeats its own canonical name`);
      if (aliasOwner.has(a.name)) bad('A3', `alias "${a.name}" appears under both ${aliasOwner.get(a.name)} and ${n}`);
      else aliasOwner.set(a.name, n);
      const other = canonical.get(a.name.toLowerCase());
      if (other && other !== t) bad('A4', `alias "${a.name}" of ${n} is the canonical name of ${other.name}`);
      if (!Array.isArray(a.surfaces) || a.surfaces.length === 0) bad('A5', `${n}: alias ${a.name} must list the surfaces that serve it`);
      else {
        const seen = new Set();
        for (const sf of a.surfaces) {
          if (!surfaceIds.has(sf)) bad('A5', `${n}: alias ${a.name} names unknown surface "${sf}"`);
          if (seen.has(sf)) bad('A5', `${n}: alias ${a.name} repeats surface "${sf}"`);
          seen.add(sf);
          known.add(sf);
        }
      }
      if (a.note !== undefined && (typeof a.note !== 'string' || nonAscii(a.note))) bad('T4', `${n}: alias ${a.name} note must be plain ASCII text`);
    }

    if (known.size === 0) bad('S2', `${n}: no surface serves this tool today (no as_is, no alias)`);
  }

  // N4 a registered prefix nobody uses is registry drift
  for (const pre of Object.keys(c.prefixes)) if (!usedPrefixes.has(pre)) bad('N4', `prefix "${pre}" is registered but no tool uses it`);

  // T3 a summary must not point at a legacy name: it would go stale on the first rename
  if (aliasOwner.size) {
    const re = new RegExp(`(?<![A-Za-z0-9_.])(?:${[...aliasOwner.keys()].map(esc).join('|')})(?![A-Za-z0-9_])`);
    for (const t of c.tools) {
      const m = typeof t?.summary === 'string' ? re.exec(t.summary) : null;
      if (m) bad('T3', `${t.name}: summary mentions legacy name "${m[0]}"; use ${aliasOwner.get(m[0])}`);
    }
  }
  return p;
}

/** Every problem of the split and of the composed result: validateCore + validateBrand per file + validateCatalog. */
export function validateAll(core, brands) {
  const p = [...validateCore(core)];
  const taken = { brands: new Set(), surfaces: new Set(), prefixes: new Set() };
  for (const b of brands) {
    p.push(...validateBrand(b, core, taken));
    if (isObj(b)) {
      if (typeof b.brand === 'string') taken.brands.add(b.brand);
      for (const s of Array.isArray(b.surfaces) ? b.surfaces : []) if (isObj(s)) taken.surfaces.add(s.id);
      for (const k of Object.keys(isObj(b.prefixes) ? b.prefixes : {})) taken.prefixes.add(k);
    }
  }
  p.push(...validateCatalog(composeCatalog(core, brands)));
  return p;
}

/**
 * Name tables of a catalog:
 *   byName: canonical name or alias -> { tool, via: 'canonical' | 'alias' }
 * Use it to accept an old name and answer with the canonical tool (aliases keep working in tools/call).
 */
export function buildIndex(c) {
  const byName = new Map();
  for (const t of c.tools) {
    byName.set(t.name, { tool: t, via: 'canonical' });
    for (const a of t.aliases ?? []) byName.set(a.name, { tool: t, via: 'alias' });
  }
  return { byName };
}

export function resolveName(c, name) {
  return buildIndex(c).byName.get(name) ?? null;
}

export function countCatalog(c) {
  return {
    tools: c.tools.length,
    aliases: c.tools.reduce((n, t) => n + (t.aliases?.length ?? 0), 0),
    unchanged: c.tools.filter((t) => t.as_is?.length).length,
  };
}
