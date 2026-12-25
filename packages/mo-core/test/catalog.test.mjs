// mo.core/v1 conformance. node:test only, no dependencies, no network.
// The first groups run the rules on the shipped core, brand files and their composition. The sabotage groups break
// one rule at a time on a copy and demand that exactly that rule goes red: a guard that never fails proves nothing.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import {
  CONTRACT,
  buildIndex,
  composeCatalog,
  countCatalog,
  loadBrands,
  loadCatalog,
  loadCore,
  resolveName,
  validateAll,
  validateCatalog,
  validateCore,
} from '../validate.mjs';
import { expectedBySurface } from '../drift.mjs';

const core = loadCore();
const brands = loadBrands();
const catalog = loadCatalog();
const clone = () => structuredClone(catalog);
const find = (c, name) => c.tools.find((t) => t.name === name);
const codes = (problems) => new Set(problems.map((m) => m.split(':')[0]));
const brand = (bs, id) => bs.find((b) => b.brand === id);

describe('the shipped core', () => {
  test('conforms to every core rule: brand-neutral, no surfaces, no aliases', () => {
    assert.deepEqual(validateCore(core), []);
  });

  test('is mo.core/v1', () => {
    assert.equal(core.contract, CONTRACT);
  });

  test('every tool runs today: nothing parked, flagged, local or internal is left in the frame', () => {
    assert.deepEqual(Object.keys(core.statuses), ['live']);
    for (const t of catalog.tools) assert.equal(t.status, 'live', t.name);
  });
});

describe('the shipped brand files', () => {
  test('one file per brand, named after the brand id', () => {
    const files = readdirSync(new URL('../brands/', import.meta.url)).filter((f) => f.endsWith('.json')).sort();
    assert.deepEqual(files, ['3t3r.json', 'mosadd.json', 'mot3r.json']);
    assert.deepEqual(brands.map((b) => `${b.brand}.json`), files);
  });

  test('the core, every brand file and their composition conform', () => {
    assert.deepEqual(validateAll(core, brands), []);
  });
});

describe('the composed catalog', () => {
  test('conforms to every rule', () => {
    assert.deepEqual(validateCatalog(catalog), []);
  });

  // Frozen on purpose: adding or dropping a tool is a decision, so it must show up in review as a changed number.
  test('counts are frozen', () => {
    assert.deepEqual(countCatalog(catalog), { tools: 124, aliases: 29, unchanged: 97 });
    assert.equal(core.tools.length, 122);
  });

  // The hosted gate list is public: GET https://api.mot3r.com/v1/tools (no key) gave these 119 names on 2026-11-30.
  // The live list wins; when it moves, brands/mot3r.json and this number move with it.
  test('names per surface are frozen; the hosted gate maps the 119 names of its public list', () => {
    const sizes = Object.fromEntries([...expectedBySurface(catalog)].map(([id, names]) => [id, names.size]));
    assert.deepEqual(sizes, { '3t3r': 5, mosadd: 86, mot: 119 });
  });

  test('every canonical name and every alias is a different string (one name, one tool)', () => {
    const { byName } = buildIndex(catalog);
    const { tools, aliases } = countCatalog(catalog);
    assert.equal(byName.size, tools + aliases);
  });

  test('an old name resolves to its canonical tool, a canonical name to itself, an unknown name to nothing', () => {
    assert.equal(resolveName(catalog, 'line_attach').tool.name, 'mot_attach');
    assert.equal(resolveName(catalog, 'line_attach').via, 'alias');
    assert.equal(resolveName(catalog, 'mRAG_search').tool.name, 'mom_search');
    assert.equal(resolveName(catalog, 'memory_search').tool.name, 'mom_search');
    assert.equal(resolveName(catalog, 'energy_state').tool.name, 'wallet_state');
    assert.equal(resolveName(catalog, 'wallet_state').via, 'canonical');
    assert.equal(resolveName(catalog, 'mDM_send').via, 'canonical');
    assert.equal(resolveName(catalog, 'orb_my_people').tool.name, 'orb_people');
    assert.equal(resolveName(catalog, 'no_such_tool'), null);
  });

  test('an alias two brands serve is one alias with both surfaces', () => {
    const a = find(catalog, 'mom_search').aliases.find((x) => x.name === 'mRAG_search');
    assert.deepEqual(a.surfaces, ['mosadd', 'mot']);
  });

  test('composition does not change its inputs', () => {
    const c0 = structuredClone(core);
    const b0 = structuredClone(brands);
    composeCatalog(core, brands);
    assert.deepEqual(core, c0);
    assert.deepEqual(brands, b0);
  });

  test('every module of the frame list is present and the unbuilt one is known', () => {
    const used = new Set(catalog.tools.map((t) => t.module));
    const unused = catalog.modules.map((m) => m.id).filter((id) => !used.has(id));
    // mo has no MCP tool (inner agent); anything else unused is a mistake.
    assert.deepEqual(unused.sort(), ['mo']);
  });
});

describe('sabotage: each composed-catalog rule goes red when it is broken', () => {
  /** [rule code, what is broken, how] */
  const cases = [
    ['C1', 'wrong contract id', (c) => void (c.contract = 'mo.core/v2')],
    ['C2', 'duplicate module id', (c) => void c.modules.push({ ...c.modules[0] })],
    ['C2', 'duplicate surface id', (c) => void c.surfaces.push({ ...c.surfaces[0] })],
    ['N1', 'canonical name with a dash and capitals', (c) => void (find(c, 'mot_attach').name = 'Mot-Attach')],
    ['N1', 'canonical name with capitals after the prefix', (c) => void (find(c, 'mot_attach').name = 'mot_Attach')],
    ['N2', 'two tools with the same canonical name', (c) => void (c.tools[1].name = c.tools[0].name)],
    ['N2', 'canonical names that differ only in case', (c) => void (find(c, 'mIRC_get').name = 'mirc_list')],
    ['N3', 'prefix that is not registered', (c) => void (find(c, 'mot_attach').name = 'zzz_attach')],
    ['N4', 'registered prefix nobody uses', (c) => void (c.prefixes.zzz = 'unused')],
    ['T1', 'module outside the list', (c) => void (find(c, 'mot_attach').module = 'nowhere')],
    ['T2', 'status outside the list', (c) => void (find(c, 'mot_attach').status = 'maybe')],
    ['T3', 'empty summary', (c) => void (find(c, 'mot_attach').summary = '')],
    ['T3', 'summary without a full stop', (c) => void (find(c, 'mot_attach').summary = 'Plug a session in')],
    ['T3', 'summary of two sentences', (c) => void (find(c, 'mot_attach').summary = 'Plug a session in. Then wait.')],
    ['T3', 'summary longer than the limit', (c) => void (find(c, 'mot_attach').summary = 'Plug ' + 'a '.repeat(150) + 'session in.')],
    ['T3', 'summary that names a legacy name', (c) => void (find(c, 'mot_attach').summary = 'Same as line_send but for attaching.')],
    ['T4', 'summary with a non-ASCII letter', (c) => void (find(c, 'mot_attach').summary = 'Plug a session in — now.')],
    ['T4', 'summary that names a product', (c) => void (find(c, 'mot_attach').summary = 'Plug a session into mosADD.')],
    ['T4', 'summary of a brand tool that names its product', (c) => void (find(c, 'orb_people').summary = 'List the circle on the 3T3R sphere.')],
    ['T4', 'non-ASCII note', (c) => void (find(c, 'mot_attach').note = 'Note: naïve.')],
    ['T5', 'unknown field on a tool', (c) => void (find(c, 'mot_attach').alias = 'line_attach')],
    ['S1', 'as_is names an unknown surface', (c) => void (find(c, 'mAYL_list').as_is = ['mosadd', 'nowhere'])],
    ['S2', 'tool that no surface serves', (c) => void delete find(c, 'mAYL_list').as_is],
    ['A1', 'alias without a name', (c) => void find(c, 'mot_attach').aliases.push({ surfaces: ['mot'] })],
    ['A2', 'alias equal to its own canonical name', (c) => void find(c, 'mot_attach').aliases.push({ name: 'mot_attach', surfaces: ['mot'] })],
    ['A3', 'the same alias under two tools', (c) => void find(c, 'mot_release').aliases.push({ name: 'line_attach', surfaces: ['mot'] })],
    ['A3', 'the same alias twice under one tool', (c) => void find(c, 'mot_attach').aliases.push({ name: 'line_attach', surfaces: ['mot'] })],
    ['A4', 'alias equal to the canonical name of another tool', (c) => void find(c, 'mot_attach').aliases.push({ name: 'mot_send', surfaces: ['mot'] })],
    ['A5', 'alias with no surface', (c) => void (find(c, 'mot_attach').aliases[0].surfaces = [])],
    ['A5', 'alias on an unknown surface', (c) => void (find(c, 'mot_attach').aliases[0].surfaces = ['nowhere'])],
  ];

  for (const [code, what, mutate] of cases) {
    test(`${code}: ${what}`, () => {
      const c = clone();
      mutate(c);
      const got = codes(validateCatalog(c));
      assert.ok(got.has(code), `rule ${code} stayed green: ${what}; got ${[...got].join(', ') || 'nothing'}`);
    });
  }

  test('the unbroken copy is still green, so the cases above are not red by accident', () => {
    assert.deepEqual(validateCatalog(clone()), []);
  });
});

describe('sabotage: each split rule goes red when it is broken', () => {
  const coreTool = (c, name) => c.tools.find((t) => t.name === name);
  /** [rule code, what is broken, how: (core, brands) => void] */
  const cases = [
    ['K1', 'the core lists surfaces', (c) => void (c.surfaces = [{ id: 'x', label: 'x' }])],
    ['K1', 'a core tool carries an alias', (c) => void (coreTool(c, 'mot_attach').aliases = [{ name: 'line_attach', surfaces: ['mot'] }])],
    ['K1', 'a core tool says where it is served', (c) => void (coreTool(c, 'mAYL_list').as_is = ['mot'])],
    ['K2', 'a core summary names a product', (c) => void (coreTool(c, 'mot_attach').summary = 'Plug a session into mot3r.')],
    ['K2', 'a module summary names a product', (c) => void (c.modules[0].summary = 'Tunnels, as in 3T3R.')],
    ['K2', 'a core note names a product', (c) => void (coreTool(c, 'mot_attach').note = 'Served by mosADD only.')],
    ['K3', 'a core prefix text with a non-ASCII letter', (c) => void (c.prefixes.mot = 'A tunnel (mot) — attach.')],
    ['B1', 'a brand file with the wrong contract', (_, b) => void (brand(b, 'mot3r').contract = 'mo.core/v2')],
    ['B1', 'a brand file with an unknown field', (_, b) => void (brand(b, 'mot3r').aliases = [])],
    ['B1', 'two brands with the same surface id', (_, b) => void brand(b, 'mosadd').surfaces.push({ id: 'mot', label: 'x' })],
    ['B1', 'two brand files with the same brand id', (_, b) => void (brand(b, 'mosadd').brand = 'mot3r')],
    ['B2', 'a brand redefines a core prefix', (_, b) => void (brand(b, '3t3r').prefixes.mot = 'A tunnel.')],
    ['B2', 'a brand redefines a core tool', (_, b) => void brand(b, '3t3r').tools.push({ name: 'mot_attach', module: 'mots', status: 'live', summary: 'Attach.' })],
    ['B2', 'a brand tool carries its own aliases', (_, b) => void (brand(b, '3t3r').tools[0].aliases = [{ name: 'x_y', surfaces: ['3t3r'] }])],
    ['B3', 'a brand serves a tool that does not exist', (_, b) => void brand(b, 'mot3r').serves.push({ tool: 'no_such_tool', as_is: ['mot'] })],
    ['B3', 'a brand serves on a surface of another brand', (_, b) => void brand(b, 'mot3r').serves.push({ tool: 'waves_search', as_is: ['3t3r'] })],
    ['B3', 'a brand serves the same tool twice', (_, b) => void brand(b, 'mot3r').serves.push({ tool: 'cable_commands', as_is: ['mot'] })],
    ['B3', 'a brand lists the same alias twice for one tool', (_, b) => void brand(b, 'mot3r').serves.find((e) => e.tool === 'mot_attach').aliases.push({ name: 'line_attach', surfaces: ['mot'] })],
    ['B3', 'a brand defines a tool it does not serve', (_, b) => void (brand(b, '3t3r').serves = brand(b, '3t3r').serves.filter((e) => e.tool !== 'waves_search'))],
    ['S2', 'a core tool no brand serves', (_, b) => void (brand(b, 'mot3r').serves = brand(b, 'mot3r').serves.filter((e) => e.tool !== 'vault_get'))],
  ];

  for (const [code, what, mutate] of cases) {
    test(`${code}: ${what}`, () => {
      const c = structuredClone(core);
      const b = structuredClone(brands);
      mutate(c, b);
      const got = codes(validateAll(c, b));
      assert.ok(got.has(code), `rule ${code} stayed green: ${what}; got ${[...got].join(', ') || 'nothing'}`);
    });
  }

  test('the unbroken copies are still green, so the cases above are not red by accident', () => {
    assert.deepEqual(validateAll(structuredClone(core), structuredClone(brands)), []);
  });
});
