#!/usr/bin/env node
/**
 * Smoke test: starts the MCP server over stdio with the official SDK client and a
 * free sk-test- key, then calls every tool against the live API.
 *
 *   npm run smoke                      # against https://api.grahaapi.com
 *   GRAHAAPI_BASE_URL=http://localhost:8000 npm run smoke
 *
 * Also runs before `npm publish` (prepublishOnly). Exit code 0 = all checks passed.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../index.js', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BASE_URL = process.env.GRAHAAPI_BASE_URL || 'https://api.grahaapi.com';

let failed = 0;
let passed = 0;
function check(condition, label, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail ? `\n        ${String(detail).slice(0, 600).replace(/\n/g, '\n        ')}` : ''}`);
  }
}

const textOf = (result) => (result?.content || []).map((c) => c.text).join('\n');
/** The JSON payload of a tool result (test-mode results carry a notice block first). */
function payloadOf(result) {
  for (const block of [...(result?.content || [])].reverse()) {
    try {
      return JSON.parse(block.text);
    } catch {
      // not the JSON block
    }
  }
  return undefined;
}

async function startServer(apiKey) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...getDefaultEnvironment(), GRAHAAPI_API_KEY: apiKey, GRAHAAPI_BASE_URL: BASE_URL },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr.on('data', (chunk) => { stderr += chunk; });
  const client = new Client({ name: 'grahaapi-mcp-smoke', version });
  const protocolErrors = [];
  client.onerror = (err) => protocolErrors.push(err);
  await client.connect(transport);
  return { client, stderr: () => stderr, protocolErrors };
}

// ── 0. Package sanity: a CRLF shebang breaks `npx` on macOS/Linux ─────────────
console.log(`GrahaAPI MCP server ${version}: smoke test against ${BASE_URL}\n`);
console.log('package');
const source = readFileSync(SERVER);
check(source.toString('utf8').startsWith('#!/usr/bin/env node\n'), 'index.js starts with a Unix shebang line');
check(!source.includes(13), 'index.js has LF line endings (no CR bytes)');

// ── 1. Handshake and tool list ───────────────────────────────────────────────
const { client, stderr, protocolErrors } = await startServer('sk-test-smoke');
console.log('\nhandshake');
const info = client.getServerVersion();
check(info?.name === 'grahaapi' && info?.version === version, `server reports grahaapi ${version}`, JSON.stringify(info));
check(/sample chart/.test(client.getInstructions() || ''), 'instructions warn about test-mode sample data');
check(/Test mode \(sk-test- key\)/.test(stderr()), 'test-mode notice logged to stderr');

const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
const EXPECTED = ['get_kundli', 'get_panchang', 'get_dasha', 'get_kundli_milan', 'get_bhrigu_nadi', 'get_ai_interpretation',
  'get_planet_positions', 'get_sign_changes', 'get_retrogrades', 'get_aspects', 'get_eclipses', 'get_sun_moon_times', 'search_endpoints', 'call_endpoint'];
check(EXPECTED.every((n) => names.includes(n)) && names.length === EXPECTED.length, `tools/list returns the ${EXPECTED.length} tools`, names.join(', '));
check(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.openWorldHint === true), 'every tool is annotated readOnlyHint + openWorldHint');

// ── 2. Every tool with valid arguments ───────────────────────────────────────
console.log('\ntools (sk-test- key: real structure, fixed sample chart)');
const birth = { dob: '1990-06-15', tob: '10:30', lat: 28.6139, lon: 77.209, tz: 5.5 };

// Test mode honours `language` only on API versions that include that fix: ask the
// API directly, so the Hindi check is strict wherever the API supports it.
const direct = await fetch(`${BASE_URL.replace(/\/+$/, '')}/v1/ai/interpret-kundli`, {
  method: 'POST',
  headers: { Authorization: 'Bearer sk-test-smoke', 'Content-Type': 'application/json' },
  body: JSON.stringify({ birth, language: 'hi' }),
}).then((r) => r.json()).catch(() => null);
const apiHonoursLanguage = direct?.meta?.language === 'hi';

const calls = [
  ['get_kundli', birth, (d) => d.data?.ascendant?.sign && d.data?.planets?.Moon],
  ['get_panchang', { date: '2026-10-11', lat: 28.6139, lon: 77.209, tz: 5.5 }, (d) => d.data?.tithi?.name && d.data?.sun_rise],
  ['get_dasha', birth, (d) => d.data?.current?.mahadasha?.lord],
  ['get_kundli_milan', { person1: birth, person2: { dob: '1993-08-22', tob: '14:15', lat: 26.9124, lon: 75.7873, tz: 5.5 } }, (d) => typeof d.data?.ashtakoot?.total === 'number' && d.data?.mangal_dosha],
  ['get_bhrigu_nadi', { moon_sign: 'Scorpio' }, (d) => d.data?.predictions?.career?.outlook],
  ['get_ai_interpretation', { ...birth, language: 'en' }, (d) => d.data?.interpretation?.summary && d.meta?.language === 'en'],
  ['get_ai_interpretation', { ...birth, language: 'hi' }, (d) => d.data?.interpretation?.summary && (d.meta?.language === 'hi' || !apiHonoursLanguage)],
  ['get_planet_positions', { moments: ['2027-01-14T15:30'], bodies: ['Sun', 'Moon'], timezone: 'Asia/Kolkata' }, (d) => d.data?.moments?.[0]?.bodies?.Sun?.longitude !== undefined && d.meta?.engine === 'Amogh'],
  ['get_sign_changes', { from_date: '2027-01-01', to_date: '2027-12-31', bodies: 'Jupiter, Saturn' }, (d) => d.data?.events?.[0]?.enters?.sign],
  ['get_retrogrades', { from_date: '2027-01-01', to_date: '2027-12-31', bodies: ['Mercury'], zodiac: 'tropical' }, (d) => d.data?.periods?.[0]?.begins?.at],
  ['get_aspects', { from_date: '2027-01-01', to_date: '2027-03-31', body_a: 'Moon', body_b: 'Sun', angles: [0, 180] }, (d) => d.data?.events?.[0]?.at],
  ['get_eclipses', { from_date: '2027-01-01', to_date: '2027-12-31', lat: 28.6139, lon: 77.209 }, (d) => d.data?.eclipses?.[0]?.greatest?.at],
  ['get_sun_moon_times', { from_date: '2027-01-14', lat: 28.6139, lon: 77.209 }, (d) => d.data?.days?.[0]?.sunrise?.at],
  ['call_endpoint', { method: 'POST', path: '/v1/numerology/full', body: { name: 'Rahul Sharma', dob: '1990-06-15' } }, (d) => d.data && Object.keys(d.data).length > 0],
  ['call_endpoint', { method: 'GET', path: '/v1/tarot/decks' }, (d) => d.data],
];
for (const [name, args, shapeOk] of calls) {
  const result = await client.callTool({ name, arguments: args });
  const data = payloadOf(result);
  const label = `${name}${args.language ? ` (${args.language})` : ''}${name === 'call_endpoint' ? ` ${args.method} ${args.path}` : ''}`;
  check(!result.isError && data?.success === true && data?.meta?.mode === 'test' && Boolean(shapeOk(data)), `${label}: success, meta.mode "test", expected fields`, textOf(result));
  check(/^TEST MODE/.test(result.content?.[0]?.text || ''), `${label}: leads with the test-mode notice`);
  if (args.language === 'hi' && !apiHonoursLanguage) {
    console.log('  note  this API version answers test-mode requests in the example\'s language, so the "hi" response check is skipped');
  }
}

const search = await client.callTool({ name: 'search_endpoints', arguments: { query: 'name numerology' } });
const found = payloadOf(search);
check(!search.isError && found?.endpoints?.length > 0 && found.endpoints.every((e) => e.path.startsWith('/v1/numerology/')), `search_endpoints "name numerology": ${found?.matches} matches, top ${found?.endpoints?.[0]?.path}`, textOf(search));
const catalog = payloadOf(await client.callTool({ name: 'search_endpoints', arguments: { query: 'kundli', limit: 50 } }));
check(catalog?.endpoints?.every((e) => !/^\/v1\/(admin|auth|me|account|demo|site|founding)\b/.test(e.path)), 'search never lists account/admin endpoints');

// ── 3. Curated tools still match the live request schemas ────────────────────
console.log('\ncurated tools vs live OpenAPI request schemas');
const BIRTH = ['dob', 'tob', 'lat', 'lon', 'tz', 'timezone'];
const SENDS = {
  get_kundli: BIRTH,
  get_panchang: BIRTH,
  get_dasha: BIRTH,
  get_kundli_milan: ['person1', 'person2'].flatMap((p) => BIRTH.map((f) => `${p}.${f}`)),
  get_bhrigu_nadi: ['moon_sign', ...BIRTH],
  get_ai_interpretation: [...BIRTH.map((f) => `birth.${f}`), 'language'],
  // the Amogh tools send their own arguments as they are
  ...Object.fromEntries(['get_planet_positions', 'get_sign_changes', 'get_retrogrades', 'get_aspects', 'get_eclipses', 'get_sun_moon_times']
    .map((n) => [n, Object.keys(tools.find((t) => t.name === n)?.inputSchema?.properties || {})])),
};
for (const tool of tools.filter((t) => SENDS[t.name])) {
  const endpoint = tool._meta?.['grahaapi.com/endpoint'];
  const detail = payloadOf(await client.callTool({ name: 'search_endpoints', arguments: { query: endpoint || '?' } }));
  const live = detail?.endpoints?.length === 1 ? detail.endpoints[0] : undefined;
  const unknown = live ? SENDS[tool.name].filter((f) => !(f in (live.fields || {}))) : [];
  const unsent = live ? (live.required || []).filter((f) => !SENDS[tool.name].includes(f)) : [];
  check(Boolean(live) && !unknown.length && !unsent.length, `${tool.name} -> ${endpoint}`, !live ? `endpoint not found: ${JSON.stringify(detail)}` : `fields not in the live schema: ${unknown.join(', ') || '-'}; required but never sent: ${unsent.join(', ') || '-'}`);
}

// ── 4. Failures come back as readable isError results ────────────────────────
console.log('\nerror handling');
const bad = [
  ['call_endpoint', { method: 'GET', path: '/v1/admin/status' }, /ENDPOINT_NOT_ALLOWED/, 'admin path refused'],
  ['call_endpoint', { method: 'POST', path: '/v1/kundli/full', body: { dob: '1990-06-15' } }, /INVALID_ARGUMENTS.*body\.lat is required/s, 'invalid body reported field by field'],
  ['call_endpoint', { method: 'POST', path: '/v1/kundli/fulll', body: {} }, /UNKNOWN_ENDPOINT.*\/v1\/kundli\/full/s, 'unknown path rejected with a suggestion'],
  ['get_kundli', { dob: '15/06/1990', lat: 28.6, lon: 77.2 }, /INVALID_ARGUMENTS.*dob must be in the format YYYY-MM-DD/s, 'bad date rejected before calling the API'],
  ['get_sign_changes', { from_date: '2027-01-01', to_date: '2027-12-31', of: 'longitude' }, /INVALID_ARGUMENTS.*longitudes together/s, 'degree search without a degree rejected'],
  ['get_eclipses', { from_date: '2027-01-01', to_date: '2027-12-31', lat: 28.6 }, /INVALID_ARGUMENTS.*lat and lon together/s, 'half a place rejected'],
];
for (const [name, args, pattern, label] of bad) {
  const result = await client.callTool({ name, arguments: args });
  check(result.isError === true && pattern.test(textOf(result)), `${label}: ${textOf(result).split('\n')[0]}`, textOf(result));
}
check(protocolErrors.length === 0, 'no protocol errors (stdout carried only JSON-RPC)', protocolErrors.map(String).join('\n'));
await client.close();

// The API's own error code reaches the model too (live 401 for a malformed key).
const badKey = await startServer('not-a-real-key');
const denied = await badKey.client.callTool({ name: 'get_kundli', arguments: birth });
check(denied.isError === true && /GrahaAPI error INVALID_KEY_FORMAT \(HTTP 401\)/.test(textOf(denied)), `API error surfaced: ${textOf(denied).split('\n')[0]}`, textOf(denied));
await badKey.client.close();

console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
