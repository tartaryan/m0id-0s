// use-moid 0.2.2 — the dry run hides every key, not only ours; Claude Desktop's moved data folder on Windows;
// claude.exe outside PATH; the version constant follows package.json.
// The keys below are made up for the test: each has the shape of a real one, none of them is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { VERSION, KEY_ENV, KEY_HIDDEN, FOREIGN_KEY_HIDDEN, HOSTS, envPaths, detectHosts, install, findClaude, redactKeys, mergeJson } from '../moid.mjs';

const OUR_KEY = 'mot_lk_live_' + 'a'.repeat(64);
// Three keys of other servers, the way they sat in ~/.cursor/mcp.json on 13.12.2026 (values invented here).
const FOREIGN = {
  mosadd: 'mosadd_sk_live_' + '0123456789abcdef'.repeat(3),
  hub: 'm0s_lk_' + 'Zq81'.repeat(8),
  mot: 'mot_lk_live_' + 'b7'.repeat(20),
};
const BEARER_ONLY = 'eyJhbGciOiJIUzI1NiJ9.' + 'x'.repeat(40);
// Any string with the shape of a key: what must never reach the screen or a log.
const ANY_KEY = /(?:mosadd_sk_|mot_[a-z]{2}_|m0s_[a-z]{2}_)[A-Za-z0-9_-]{8,}/;

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'moid-022-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    env: { MOID_USER_HOME: home, MOID_HOME: join(home, '.moid'), APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'), PATH: '' },
  };
}

function cursorWithForeignKeys(home) {
  mkdirSync(join(home, '.cursor'), { recursive: true });
  const file = join(home, '.cursor', 'mcp.json');
  writeFileSync(
    file,
    JSON.stringify(
      {
        mcpServers: {
          mosadd_main: { url: 'https://mcp.mosadd.com/mcp', headers: { Authorization: `Bearer ${FOREIGN.mosadd}` } },
          hub_line: { url: 'https://mcp.mot3r.com/mcp', headers: { Authorization: `Bearer ${FOREIGN.hub}` } },
          other_tool: { command: 'node', args: ['x.mjs'], env: { MOT_KEY: FOREIGN.mot } },
          bearer_only: { url: 'https://example.test/mcp', headers: { Authorization: `Bearer ${BEARER_ONLY}` } },
        },
      },
      null,
      2,
    ),
  );
  return file;
}

test('install --dry-run on a file with three foreign keys shows none of them, keeps the other servers by name', (t) => {
  const { home, env } = tempHome(t);
  const file = cursorWithForeignKeys(home);
  const before = readFileSync(file, 'utf8');
  const rows = install({ hosts: ['cursor'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'dry-run');
  const shown = JSON.stringify(rows);
  for (const [name, k] of Object.entries(FOREIGN)) assert.ok(!shown.includes(k), `the ${name} key is not shown`);
  assert.ok(!shown.includes(BEARER_ONLY), 'a bearer token of another shape is not shown either');
  assert.ok(!shown.includes(OUR_KEY), 'our own key is not shown');
  assert.doesNotMatch(shown, ANY_KEY, 'nothing in the dry run has the shape of a key');
  assert.ok(shown.includes('left unchanged'), 'the other servers are said to stay as they are');
  for (const name of ['mosadd_main', 'hub_line', 'other_tool', 'bearer_only', 'moid']) assert.ok(shown.includes(name), `the server ${name} is still listed`);
  assert.ok(shown.includes('${env:MOID_KEY}'), 'the reference to the variable stays readable');
  assert.equal(readFileSync(file, 'utf8'), before, 'a dry run writes nothing');
});

test('the command line: `moid install --host cursor --dry-run` prints no key-shaped string', (t) => {
  const { home, env } = tempHome(t);
  cursorWithForeignKeys(home);
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'moid.mjs');
  const r = spawnSync(process.execPath, [bin, 'install', '--host', 'cursor', '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, ...env, [KEY_ENV]: OUR_KEY, PATH: process.env.PATH },
  });
  assert.equal(r.status, 0, r.stderr);
  const all = r.stdout + r.stderr;
  assert.ok(all.includes('[dry-run] Cursor'), all);
  assert.doesNotMatch(all, ANY_KEY);
  assert.ok(!all.includes(BEARER_ONLY));
});

test('redactKeys hides every key shape and leaves references and ordinary text alone', () => {
  for (const k of [...Object.values(FOREIGN), 'sk-ant-' + 'Q'.repeat(30), 'ghp_' + 'A'.repeat(36)]) {
    assert.equal(redactKeys(`x ${k} y`), `x ${FOREIGN_KEY_HIDDEN} y`, k.slice(0, 7));
  }
  assert.equal(redactKeys('Authorization: Bearer ${env:MOID_KEY}'), 'Authorization: Bearer ${env:MOID_KEY}');
  assert.equal(redactKeys(KEY_HIDDEN), KEY_HIDDEN);
  assert.equal(redactKeys('m0id key (mot_...)'), 'm0id key (mot_...)');
  assert.equal(redactKeys(undefined), undefined);
});

test('Claude Desktop that moved its data to %LOCALAPPDATA%\\Claude-Data: install writes the file the app reads', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const { home, env } = tempHome(t);
  const id = 'claude_pzs8test';
  // What this machine looked like on 13.12.2026: the old folders hold only a marker, the data lives in Claude-Data.
  const roaming = join(home, 'AppData', 'Roaming', 'Claude');
  mkdirSync(roaming, { recursive: true });
  writeFileSync(join(roaming, `.user-data-left.${id}`), '');
  const moved = join(home, 'AppData', 'Local', 'Claude-Data', id);
  mkdirSync(moved, { recursive: true });
  const cfg = join(moved, 'claude_desktop_config.json');
  writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  assert.deepEqual(HOSTS['claude-desktop'].files(envPaths(env)), [cfg]);
  assert.ok(detectHosts(env).includes('claude-desktop'));
  const rows = install({ hosts: ['claude-desktop'], env: { ...env, [KEY_ENV]: OUR_KEY } });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  assert.equal(rows[0].file, cfg);
  const written = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.ok(written.mcpServers.moid && written.mcpServers.other, 'moid added, the other server kept');
  assert.ok(!existsSync(join(roaming, 'claude_desktop_config.json')), 'nothing is written next to the marker');
});

test('Claude Desktop without a moved folder: the old rule stands (Roaming)', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
  assert.deepEqual(HOSTS['claude-desktop'].files(envPaths(env)), [join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')]);
});

test('claude.exe in ~/.local/bin is found when PATH does not have it, and install runs that file', (t) => {
  const { home, env } = tempHome(t);
  assert.equal(findClaude(env), null);
  assert.ok(!detectHosts(env).includes('claude-code'));
  const bin = join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, '');
  assert.equal(findClaude(env), bin);
  assert.ok(detectHosts(env).includes('claude-code'));
  const used = [];
  const rows = install({ hosts: ['claude-code'], env: { ...env, [KEY_ENV]: OUR_KEY }, run: (b, args) => (used.push(b), { ok: true, out: '' }) });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  assert.ok(used.length > 0 && used.every((b) => b === bin), 'every call goes to the claude found in ~/.local/bin');
});

test('the version constant is the package version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.ok(/^0\.2\.[2-9]$/.test(VERSION), VERSION);
});

// --- foreign secrets that no key shape knows (all values invented, none is real) ---------------------------------
const ODD = {
  env: 'zz_live_' + 'Q9w8E7r6T5y4U3i2O1p0',
  basic: 'dXNlcjpwYXNzd29yZHBhc3N3b3Jk',
  xapi: 'qwertyuiop1234567890asdfg',
  flagValue: 'hunter2hunter2hunter2',
  tokenEq: 'tok1234567890abcdefgh',
  query: 'abcd9876543210wxyz',
  userinfo: 'pa55w0rdpa55w0rd',
  prefixed: 'X_mot_lk_' + 'Hh7'.repeat(8),
  deep: 'plainsecretvalue99887766',
};

function fixtureWithOddSecrets(home) {
  mkdirSync(join(home, '.cursor'), { recursive: true });
  const file = join(home, '.cursor', 'mcp.json');
  writeFileSync(
    file,
    JSON.stringify(
      {
        mcpServers: {
          a: { command: 'node', args: ['--api-key', ODD.flagValue, `--token=${ODD.tokenEq}`], env: { STRIPE: ODD.env, P: ODD.prefixed } },
          b: { url: `https://svc.test/mcp?token=${ODD.query}&api_key=${ODD.query}`, headers: { Authorization: `Basic ${ODD.basic}`, 'X-API-Key': ODD.xapi } },
          c: { url: `https://user:${ODD.userinfo}@svc.test/mcp` },
        },
        someSetting: { nested: ODD.deep },
      },
      null,
      2,
    ),
  );
  return file;
}

// Every value and every fragment longer than 6 characters (a sliding window) must be absent.
function assertNoneOf(output, values, label) {
  for (const v of values) {
    assert.ok(!output.includes(v), `${label}: whole value shown`);
    for (let i = 0; i + 7 <= v.length; i++) assert.ok(!output.includes(v.slice(i, i + 7)), `${label}: fragment "${v.slice(i, i + 7)}" shown`);
  }
}

test('dry run: secrets of other servers that no key shape knows are not in the output at all', (t) => {
  const { home, env } = tempHome(t);
  fixtureWithOddSecrets(home);
  const rows = install({ hosts: ['cursor'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun: true });
  const shown = JSON.stringify(rows);
  assertNoneOf(shown, Object.values(ODD), 'dry run');
  for (const name of ['a', 'b', 'c', 'moid', 'someSetting']) assert.ok(shown.includes(name), `${name} is named`);
  assert.ok(shown.includes('values not shown'));
});

test('dry run on a broken JSON file with a secret in it: the error says no content of the file', (t) => {
  const { home, env } = tempHome(t);
  mkdirSync(join(home, '.cursor'), { recursive: true });
  const file = join(home, '.cursor', 'mcp.json');
  const bad = `{ "mcpServers": { "a": { "env": { "K": "${ODD.env}" ${ODD.deep} } } } }`;
  writeFileSync(file, bad);
  for (const dryRun of [true, false]) {
    const rows = install({ hosts: ['cursor'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun });
    assert.equal(rows[0].status, 'error', JSON.stringify(rows));
    assertNoneOf(JSON.stringify(rows), [ODD.env, ODD.deep], `broken file (dryRun=${dryRun})`);
    assert.match(rows[0].detail, /not plain JSON/);
    assert.equal(readFileSync(file, 'utf8'), bad, 'the file is left untouched');
  }
  assert.throws(() => mergeJson(bad, ['mcpServers', 'moid'], {}), (e) => /^not plain JSON( \([a-z0-9 ,]+\))?; left untouched$/.test(e.message) && !e.message.includes(ODD.env));
});

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const f = join(d, n);
      const st = statSync(f);
      if (st.isDirectory()) {
        out[f + '/'] = true;
        walk(f);
      } else out[f] = readFileSync(f, 'utf8') + '|' + st.mtimeMs;
    }
  };
  walk(dir);
  return out;
}

test('dry run creates and changes no file (snapshot of the whole home before and after)', (t) => {
  const { home, env } = tempHome(t);
  fixtureWithOddSecrets(home);
  mkdirSync(join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
  const before = snapshot(home);
  install({ hosts: ['cursor', 'vscode', 'claude-desktop', 'claude-code'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun: true });
  assert.deepEqual(snapshot(home), before);
});

test('a real install keeps the other entries byte for byte and writes the real, unmasked key', (t) => {
  const { home, env } = tempHome(t);
  const file = fixtureWithOddSecrets(home);
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const rows = install({ hosts: ['cursor'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun: false });
  assert.equal(rows[0].status, 'written', JSON.stringify(rows));
  const after = JSON.parse(readFileSync(file, 'utf8'));
  for (const n of ['a', 'b', 'c']) assert.equal(JSON.stringify(after.mcpServers[n]), JSON.stringify(before.mcpServers[n]), `server ${n} unchanged`);
  assert.equal(JSON.stringify(after.someSetting), JSON.stringify(before.someSetting));
  assert.ok(after.mcpServers.moid);
  // Claude Desktop is the host that carries the real key in its file.
  const rows2 = install({ hosts: ['claude-desktop'], env: { ...env, [KEY_ENV]: OUR_KEY }, dryRun: false });
  const cd = rows2[0].file;
  assert.ok(readFileSync(cd, 'utf8').includes(OUR_KEY), 'the real key is in the written file');
  assert.ok(!readFileSync(cd, 'utf8').includes(KEY_HIDDEN));
  assert.ok(!JSON.stringify(rows2).includes(OUR_KEY), 'and not in the report');
});

test('redactKeys: a key right after an underscore or a word character is hidden too', () => {
  assert.equal(redactKeys(`a ${ODD.prefixed} b`), `a X_${FOREIGN_KEY_HIDDEN} b`);
  assert.equal(redactKeys('zmosadd_sk_' + 'ab12'.repeat(4)), 'z' + FOREIGN_KEY_HIDDEN);
});
