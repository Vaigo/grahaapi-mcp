#!/usr/bin/env node
/**
 * GrahaAPI MCP server: astrology and planetary-position tools for any MCP host, over stdio.
 *
 *   GRAHAAPI_API_KEY=sk-test-anything npx -y grahaapi-mcp
 *
 * Tools
 *   Curated, one API call each: get_kundli, get_panchang, get_dasha,
 *   get_kundli_milan, get_bhrigu_nadi, get_ai_interpretation.
 *   Amogh Engine, one API call each: get_planet_positions, get_sign_changes,
 *   get_retrogrades, get_aspects, get_eclipses, get_sun_moon_times.
 *   Generic: search_endpoints (reads the live OpenAPI catalog, fetched once
 *   and cached) and call_endpoint (any public /v1/ endpoint in that catalog).
 *
 * Every failure (HTTP 4xx/5xx, network, timeout, bad arguments) comes back as
 * a tool result with isError: true and the error code + message, so the model
 * can read it and react. Logs go to stderr only: stdout carries the protocol.
 *
 * The SDK's low-level Server is used on purpose: tool schemas are plain JSON
 * Schema (no zod), and the same small validator checks curated-tool arguments
 * and call_endpoint bodies (against the live OpenAPI request schemas).
 */

import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

// ── Configuration ────────────────────────────────────────────────────────────

const { version: VERSION } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const API_KEY = (process.env.GRAHAAPI_API_KEY || '').trim();
const BASE_URL = (process.env.GRAHAAPI_BASE_URL || 'https://api.grahaapi.com').trim().replace(/\/+$/, '');
const TIMEOUT_MS = 30_000;
const USER_AGENT = `grahaapi-mcp/${VERSION}`;
const MAX_TEXT_CHARS = 100_000; // one tool result must not flood the host's context
const SIGNUP_URL = 'https://grahaapi.com/signup';

const log = (message) => process.stderr.write(`[grahaapi-mcp] ${message}\n`);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

if (!API_KEY) {
  log('GRAHAAPI_API_KEY is not set.');
  log(`Get a free key at ${SIGNUP_URL} (sk-test- keys are free and unlimited), then put it in the "env" block of this server in your MCP host config.`);
  process.exit(1);
}

let BASE_ORIGIN;
try {
  const parsed = new URL(BASE_URL);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('not http(s)');
  BASE_ORIGIN = parsed.origin;
} catch {
  log(`GRAHAAPI_BASE_URL is not a valid http(s) URL: "${BASE_URL}"`);
  process.exit(1);
}

if (!/^sk-(test|prod)-/.test(API_KEY)) {
  log('Warning: GRAHAAPI_API_KEY should start with sk-test- or sk-prod-; the API rejects other keys.');
}
const TEST_KEY = API_KEY.startsWith('sk-test-');
if (TEST_KEY) {
  log('Test mode (sk-test- key): free and unlimited, real response structure, but every value is computed from a fixed sample chart (see meta.sample_chart), not from your inputs. Use an sk-prod- key for real readings.');
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

/**
 * Calls GrahaAPI. Never throws: resolves to { ok: true, data } or
 * { ok: false, error: { code, message, status?, details?, retry_after_seconds? } }.
 */
async function apiRequest(method, path, { query, body, signal, auth = true } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [name, value] of Object.entries(query || {})) url.searchParams.set(name, value);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const cancel = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', cancel, { once: true });

  let res;
  let text;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(auth ? { Authorization: `Bearer ${API_KEY}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text(); // inside the try: the timeout also covers reading the body
  } catch (err) {
    if (signal?.aborted) return failure({ code: 'CANCELLED', message: 'The request was cancelled by the client.' });
    if (controller.signal.aborted) return failure({ code: 'TIMEOUT', message: `GrahaAPI did not respond within ${TIMEOUT_MS / 1000} seconds.` });
    return failure({ code: 'NETWORK_ERROR', message: `Could not reach ${BASE_ORIGIN} (${networkReason(err)}).` });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }

  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = undefined;
  }
  if (!res.ok || (isPlainObject(json) && json.success === false)) return failure(apiError(res, json, text));
  if (json === undefined || json === null) {
    return failure({ status: res.status, code: 'BAD_RESPONSE', message: 'GrahaAPI returned an empty or non-JSON response.', details: clip(text || '', 300) });
  }
  return { ok: true, data: json };
}

const failure = (error) => ({ ok: false, error });

function networkReason(err) {
  const cause = err?.cause;
  return cause?.code || cause?.message || err?.message || 'network error';
}

/** Normalises the API's error envelope {success: false, error: {code, message, ...}}. */
function apiError(res, json, text) {
  const out = { status: res.status, code: `HTTP_${res.status}`, message: res.statusText || 'Request failed' };
  const err = isPlainObject(json) ? json.error : undefined;
  if (isPlainObject(err)) {
    const { code, message, ...rest } = err;
    if (code) out.code = String(code);
    if (message) out.message = String(message);
    if (Array.isArray(rest.detail)) rest.detail = rest.detail.map(validationIssue);
    if (Object.keys(rest).length) out.details = rest;
  } else if (typeof err === 'string') {
    out.message = err;
  } else if (isPlainObject(json) && json.detail !== undefined) {
    if (typeof json.detail === 'string') out.message = json.detail;
    else out.details = Array.isArray(json.detail) ? json.detail.map(validationIssue) : json.detail;
  } else if (json === undefined && text) {
    out.details = clip(text, 300); // e.g. an HTML error page from a proxy
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) out.retry_after_seconds = retryAfter;
  return out;
}

/** Pydantic issue {loc: ["body", "birth", "dob"], msg} -> "birth.dob: Field required". */
function validationIssue(issue) {
  if (!isPlainObject(issue)) return issue;
  const where = (issue.loc || []).filter((part, i) => !(i === 0 && part === 'body')).join('.');
  return `${where || 'body'}: ${issue.msg || issue.type || 'invalid'}`;
}

// ── Tool results ─────────────────────────────────────────────────────────────

function hintFor(code, status) {
  if (['MISSING_API_KEY', 'INVALID_API_KEY', 'INVALID_KEY_FORMAT'].includes(code) || status === 401) {
    return `Check GRAHAAPI_API_KEY in this server's MCP config: keys start with sk-test- (free test mode) or sk-prod-. Get one at ${SIGNUP_URL}.`;
  }
  if (code === 'QUOTA_EXCEEDED') return 'The monthly quota of this key\'s plan is used up. sk-test- keys stay free and unlimited; plans: https://grahaapi.com/pricing';
  if (code === 'RATE_LIMITED' || status === 429) return 'Too many requests per minute for this plan: wait retry_after seconds, then retry.';
  if (code === 'VALIDATION_ERROR' || status === 422) return 'Fix the fields listed in details and retry (search_endpoints with the exact path lists every field).';
  if (code === 'TIMEOUT') return 'Retry once; if it keeps timing out, request less data.';
  if (code === 'NETWORK_ERROR') return 'Check the internet connection (and GRAHAAPI_BASE_URL if you set it), then retry.';
  if (status >= 500) return 'GrahaAPI had a server-side problem. Retry in a moment; if it persists, contact support@grahaapi.com.';
  return undefined;
}

/** isError tool result. API errors say "GrahaAPI error"; checks done locally say "Error". */
function errorResult(error) {
  const head = error.status
    ? `GrahaAPI error ${error.code} (HTTP ${error.status}): ${error.message}`
    : `${['TIMEOUT', 'NETWORK_ERROR', 'CANCELLED', 'BAD_RESPONSE'].includes(error.code) ? 'GrahaAPI error' : 'Error'} ${error.code}: ${error.message}`;
  const lines = [head];
  if (error.retry_after_seconds) lines.push(`Retry after: ${error.retry_after_seconds} seconds`);
  const hint = error.hint ?? hintFor(error.code, error.status);
  if (hint) lines.push(`Hint: ${hint}`);
  if (error.details !== undefined) lines.push(`Details: ${typeof error.details === 'string' ? error.details : JSON.stringify(error.details)}`);
  return { content: [{ type: 'text', text: lines.join('\n') }], isError: true };
}

const localError = (code, message, extra = {}) => errorResult({ code, message, ...extra });

function invalidArguments(problems, hint) {
  const list = problems.slice(0, 20);
  return localError('INVALID_ARGUMENTS', `${list.join('; ')}${problems.length > list.length ? ` (+${problems.length - list.length} more)` : ''}.`, hint ? { hint } : {});
}

function textResult(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length > MAX_TEXT_CHARS) {
    text = `${text.slice(0, MAX_TEXT_CHARS)}… [truncated: the full response is ${text.length} characters]`;
  }
  return { content: [{ type: 'text', text }] };
}

/** API data as a tool result; test-mode data gets a leading notice so it is never passed off as a real reading. */
function dataResult(data) {
  const result = textResult(data);
  const meta = isPlainObject(data) ? data.meta : undefined;
  if (isPlainObject(meta) && meta.mode === 'test') {
    const s = isPlainObject(meta.sample_chart) ? meta.sample_chart : null;
    const chart = s ? ` (${[s.dob, s.tob].filter(Boolean).join(' ')}${s.place ? `, ${s.place}` : ''})` : '';
    result.content.unshift({
      type: 'text',
      text: `TEST MODE (sk-test- key): the structure below is real, but every value is computed from a fixed sample chart${chart}, not from the inputs sent. Do not present it as the user's own reading; an sk-prod- key returns real results.`,
    });
  }
  return result;
}

// ── Validation (the JSON Schema subset used by the tools and the OpenAPI spec) ──

const DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';
const TIME_PATTERN = '^([01]?\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?$';
const PATTERN_HINTS = { [DATE_PATTERN]: 'YYYY-MM-DD', [TIME_PATTERN]: 'HH:MM (24-hour)' };

function isCalendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function deref(schema, components) {
  let s = schema;
  for (let i = 0; i < 8 && isPlainObject(s) && typeof s.$ref === 'string'; i++) {
    s = components?.[s.$ref.split('/').pop()];
  }
  return isPlainObject(s) ? s : {};
}

/** For Optional fields (anyOf [X, null]) the non-null branch; otherwise the schema itself. */
function nonNull(schema, components) {
  const s = deref(schema, components);
  const alternatives = s.anyOf || s.oneOf;
  if (!Array.isArray(alternatives)) return s;
  const real = alternatives.map((a) => deref(a, components)).filter((a) => a.type !== 'null');
  return real.length === 1 ? real[0] : s;
}

const TYPE_NAMES = {
  string: 'a string', number: 'a number', integer: 'an integer', boolean: 'true or false',
  object: 'an object', array: 'an array', null: 'null',
};

function hasType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * Collects human-readable problems with `value` against `schema`.
 * Unlike plain JSON Schema, an object with declared properties rejects
 * unknown keys unless additionalProperties allows them: the API would
 * silently ignore them (e.g. "timezone" instead of "tz" would quietly fall
 * back to IST), so they are reported instead.
 */
function validate(schema, value, where, opts, problems = []) {
  const s = deref(schema, opts.components);
  const label = where || 'arguments';

  for (const part of s.allOf || []) validate(part, value, where, opts, problems);

  const alternatives = s.anyOf || s.oneOf;
  if (Array.isArray(alternatives)) {
    for (const alt of alternatives) {
      if (validate(alt, value, where, opts, []).length === 0) return problems;
    }
    const real = alternatives.map((a) => deref(a, opts.components)).filter((a) => a.type !== 'null');
    if (real.length === 1) validate(real[0], value, where, opts, problems);
    else problems.push(`${label} does not match any allowed form`);
    return problems;
  }

  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    problems.push(`${label} must be one of ${s.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    return problems;
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => hasType(t, value))) {
      problems.push(`${label} must be ${types.map((t) => TYPE_NAMES[t] || t).join(' or ')}`);
      return problems;
    }
  }

  if (typeof value === 'number') {
    const min = s.minimum ?? s.exclusiveMinimum;
    const max = s.maximum ?? s.exclusiveMaximum;
    const tooLow = (s.minimum !== undefined && value < s.minimum) || (s.exclusiveMinimum !== undefined && value <= s.exclusiveMinimum);
    const tooHigh = (s.maximum !== undefined && value > s.maximum) || (s.exclusiveMaximum !== undefined && value >= s.exclusiveMaximum);
    if (tooLow || tooHigh) {
      problems.push(min !== undefined && max !== undefined
        ? `${label} must be between ${min} and ${max}`
        : `${label} must be ${tooLow ? `at least ${min}` : `at most ${max}`}`);
    }
  }

  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength) {
      problems.push(s.minLength === 1 ? `${label} must not be empty` : `${label} must be at least ${s.minLength} characters`);
    }
    if (s.maxLength !== undefined && value.length > s.maxLength) problems.push(`${label} must be at most ${s.maxLength} characters`);
    if (opts.patterns && s.pattern && !new RegExp(s.pattern).test(value)) {
      problems.push(PATTERN_HINTS[s.pattern] ? `${label} must be in the format ${PATTERN_HINTS[s.pattern]}` : `${label} has the wrong format`);
    } else if (opts.patterns && s.format === 'date' && !isCalendarDate(value)) {
      problems.push(`${label} is not a real calendar date`);
    }
  }

  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) problems.push(`${label} needs at least ${s.minItems} item(s)`);
    if (s.maxItems !== undefined && value.length > s.maxItems) problems.push(`${label} allows at most ${s.maxItems} items`);
    if (s.items) value.forEach((item, i) => problems.length < 25 && validate(s.items, item, `${label}[${i}]`, opts, problems));
  }

  if (isPlainObject(value) && isPlainObject(s.properties)) {
    const join = (key) => (where ? `${where}.${key}` : key);
    for (const key of s.required || []) {
      if (value[key] === undefined) problems.push(`${join(key)} is required`);
    }
    const unknown = [];
    for (const [key, v] of Object.entries(value)) {
      if (s.properties[key]) validate(s.properties[key], v, join(key), opts, problems);
      else if (isPlainObject(s.additionalProperties)) validate(s.additionalProperties, v, join(key), opts, problems);
      else if (s.additionalProperties !== true) unknown.push(key);
    }
    if (unknown.length) {
      problems.push(`unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map(join).join(', ')} (allowed in ${where || 'the arguments'}: ${Object.keys(s.properties).join(', ')})`);
    }
  }
  return problems;
}

// ── Curated tools ────────────────────────────────────────────────────────────

const TZ_HELP = 'UTC offset in hours in effect at that place on that date, daylight saving included (India 5.5, Nepal 5.75, London 0 or 1, New York -5 or -4). If omitted, the API takes it from lat/lon: the place\'s own time zone on that date, daylight saving included (5.5 anywhere in India).';
const ZONE_HELP = 'IANA time zone name such as "Asia/Kolkata" or "America/New_York", instead of tz: the API then uses that zone\'s offset on that date. It wins over tz.';
const zoneProperty = { type: 'string', minLength: 1, maxLength: 64, description: ZONE_HELP };

const birthProperties = (whose = 'the person') => ({
  dob: { type: 'string', format: 'date', pattern: DATE_PATTERN, description: `Date of birth of ${whose}, YYYY-MM-DD.` },
  tob: { type: 'string', pattern: TIME_PATTERN, description: 'Local time of birth, HH:MM (24-hour). Optional: if unknown, omit it; the chart is then cast for sunrise and meta.accuracy is "unreliable" for time-sensitive results.' },
  lat: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude of the birth place in decimal degrees, north positive (New Delhi: 28.6139).' },
  lon: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude of the birth place in decimal degrees, east positive (New Delhi: 77.209).' },
  tz: { type: 'number', minimum: -12, maximum: 14, description: TZ_HELP },
  timezone: zoneProperty,
});

const birthObject = (description, whose) => ({
  type: 'object',
  description,
  properties: birthProperties(whose),
  required: ['dob', 'lat', 'lon'],
  additionalProperties: false,
});

const birthBody = (a) => ({
  dob: a.dob,
  ...(a.tob ? { tob: a.tob } : {}),
  lat: a.lat,
  lon: a.lon,
  // Neither sent: the API finds the place's own zone from lat/lon. Never fill in a default here,
  // a birth in New York would silently be read on the Indian clock.
  ...(a.tz === undefined ? {} : { tz: a.tz }),
  ...(a.timezone === undefined ? {} : { timezone: a.timezone }),
});

// What the Amogh tools share. Rahu and Ketu are the lunar nodes.
const BODIES = ['Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn', 'Rahu', 'Ketu', 'Uranus', 'Neptune', 'Pluto'];
const TURNING_BODIES = BODIES.filter((b) => !['Sun', 'Moon', 'Rahu', 'Ketu'].includes(b));
const ZODIAC_HELP = '"sidereal" (default): the zodiac of Vedic astrology, Lahiri ayanamsa. "tropical": the zodiac of Western astrology.';
const zodiacProperty = { type: 'string', enum: ['sidereal', 'tropical'], description: ZODIAC_HELP };
const clockProperties = {
  timezone: { type: 'string', minLength: 1, maxLength: 64, description: 'IANA time zone name (e.g. "Asia/Kolkata") the dates and answers are in. Without timezone and tz they are in UTC.' },
  tz: { type: 'number', minimum: -12, maximum: 14, description: 'Fixed UTC offset in hours, instead of timezone (India 5.5).' },
};
const rangeProperties = {
  from_date: { type: 'string', format: 'date', pattern: DATE_PATTERN, description: 'First date, YYYY-MM-DD (years 1800 to 2399).' },
  to_date: { type: 'string', format: 'date', pattern: DATE_PATTERN, description: 'Last date, YYYY-MM-DD, included.' },
};
const bodyList = (names, description) => ({ type: 'array', minItems: 1, maxItems: names.length, items: { type: 'string', enum: names }, description });

const SIGNS = ['Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces'];
// Hindi and transliterated names an agent may pass, normalised to the English name the API
// expects. Mirrors SIGN_ALIASES in backend/app/core/signs.py: keep the two lists in step
// (backend/tests/test_bhrigu_nadi.py checks that they match).
const SIGN_ALIASES = {
  Aries: ['मेष', 'mesh', 'mesha'],
  Taurus: ['वृषभ', 'वृष', 'vrishabh', 'vrishabha', 'vrish', 'vrushabh'],
  Gemini: ['मिथुन', 'mithun', 'mithuna'],
  Cancer: ['कर्क', 'कर्कट', 'kark', 'karka', 'karkat'],
  Leo: ['सिंह', 'simha', 'simh', 'singh', 'sinh'],
  Virgo: ['कन्या', 'kanya'],
  Libra: ['तुला', 'tula'],
  Scorpio: ['वृश्चिक', 'vrishchik', 'vrishchika', 'vrischik', 'vrischika', 'vrushchik'],
  Sagittarius: ['धनु', 'धनुष', 'dhanu', 'dhanus', 'dhanush'],
  Capricorn: ['मकर', 'makar', 'makara'],
  Aquarius: ['कुम्भ', 'कुंभ', 'kumbh', 'kumbha'],
  Pisces: ['मीन', 'meen', 'meena'],
};

// Same matching as the API: letter case, extra whitespace, Unicode normalisation form,
// zero-width characters and a trailing "राशि" / "rashi" are ignored.
const SIGN_INVISIBLE = /[​‌‍⁠﻿]/g;
const SIGN_RASHI_SUFFIX = /(?:\s*(?:राशि|राशी)|\s+(?:rashi|raashi|rasi))$/u;
const signMatchForm = (value) => value.normalize('NFKC').replace(SIGN_INVISIBLE, '')
  .split(/\s+/).filter(Boolean).join(' ').toLowerCase().replace(SIGN_RASHI_SUFFIX, '').trim();
const SIGN_LOOKUP = new Map(SIGNS.flatMap((name) => [name, ...SIGN_ALIASES[name]].map((s) => [signMatchForm(s), name])));

function normaliseSign(value) {
  if (typeof value !== 'string') return value;
  return SIGN_LOOKUP.get(signMatchForm(value)) || value.trim();
}

/** Optional arguments sent as null or "" count as omitted. */
function dropEmpty(value) {
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined || v === '') continue;
    out[key] = isPlainObject(v) ? dropEmpty(v) : v;
  }
  return out;
}

const CURATED_TOOLS = [
  {
    name: 'get_kundli',
    title: 'Birth chart (kundli)',
    endpoint: ['POST', '/v1/kundli/full'],
    description:
      'Vedic birth chart (kundli) for one person: sidereal zodiac, Lahiri ayanamsa. Returns the ascendant (lagna) sign and degree; the 12 houses with their signs; ' +
      'every planet (Sun to Ketu, plus Uranus, Neptune, Pluto) with sign, degree, house, nakshatra and pada, navamsa sign, dignity, retrograde/combust flags ' +
      'and short sign/house interpretations; the Moon nakshatra; detected yogas; the running Vimshottari dasha from mahadasha down to prana with dates; ' +
      'and a lagna personality line. Names come in English with a Hindi twin (sign + sign_hi). If tob is omitted the chart is cast for sunrise and ' +
      'meta.accuracy is "unreliable": ascendant and houses are then not trustworthy, so say so.',
    inputSchema: { type: 'object', properties: birthProperties(), required: ['dob', 'lat', 'lon'], additionalProperties: false },
    toBody: (a) => birthBody(a),
  },
  {
    name: 'get_panchang',
    title: 'Panchang for a date',
    endpoint: ['POST', '/v1/panchang/full'],
    description:
      'Panchang (Hindu almanac) for a date and place. Returns tithi (with paksha), nakshatra (with pada and lord), yoga and karana, each with the local ' +
      'time it ends; vara (weekday) and its lord; the lunar month (purnimanta, with the amanta month alongside); Moon phase; local sunrise and sunset. ' +
      'Values are for sunrise unless a time is given.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', format: 'date', pattern: DATE_PATTERN, description: 'Date, YYYY-MM-DD.' },
        time: { type: 'string', pattern: TIME_PATTERN, description: 'Optional local time HH:MM (24-hour) to compute the panchang for; defaults to sunrise, the traditional reference.' },
        lat: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude of the place in decimal degrees, north positive.' },
        lon: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude of the place in decimal degrees, east positive.' },
        tz: { type: 'number', minimum: -12, maximum: 14, description: TZ_HELP },
        timezone: zoneProperty,
      },
      required: ['date', 'lat', 'lon'],
      additionalProperties: false,
    },
    toBody: ({ date, time, ...place }) => birthBody({ dob: date, tob: time, ...place }),
  },
  {
    name: 'get_dasha',
    title: 'Current dasha periods',
    endpoint: ['POST', '/v1/dasha/current'],
    description:
      'Running Vimshottari dasha for a person: the current mahadasha, antardasha, pratyantar, sookshma and prana, each with its planet (lord), start and ' +
      'end dates and days remaining, plus the Moon\'s birth nakshatra and its lord. Without tob the shorter periods are less reliable (see meta.accuracy). ' +
      'For the full life sequence, find the dasha timeline endpoints with search_endpoints.',
    inputSchema: { type: 'object', properties: birthProperties(), required: ['dob', 'lat', 'lon'], additionalProperties: false },
    toBody: (a) => birthBody(a),
  },
  {
    name: 'get_kundli_milan',
    title: 'Kundli milan (compatibility)',
    endpoint: ['POST', '/v1/milan/full'],
    description:
      'Kundli milan (marriage compatibility) of two people by the traditional Ashtakoot method. Returns all 8 koots (varna, vashya, tara, yoni, graha maitri, ' +
      'gana, bhakoot, nadi) with score and maximum, the total out of 36 with percentage and verdict; Manglik (Mangal dosha) status of both people with ' +
      'cancellations and whether they cancel each other; nakshatra compatibility; a 0-100 Vedic score with grade; and an overall recommendation. ' +
      'person1 is the boy (groom) and person2 the girl (bride): Ashtakoot scores some koots by these roles.',
    inputSchema: {
      type: 'object',
      properties: {
        person1: birthObject('Birth details of the boy (groom).', 'the boy'),
        person2: birthObject('Birth details of the girl (bride).', 'the girl'),
      },
      required: ['person1', 'person2'],
      additionalProperties: false,
    },
    toBody: (a) => ({ person1: birthBody(a.person1), person2: birthBody(a.person2) }),
  },
  {
    name: 'get_bhrigu_nadi',
    title: 'Bhrigu Nadi predictions',
    endpoint: ['POST', '/v1/bhrigu/predictions'],
    description:
      'Bhrigu Nadi predictions from the Moon sign alone: no birth time needed. Pass moon_sign, or dob + lat + lon (and tz) to have the Moon sign computed; ' +
      'moon_sign wins if both are given. Returns the Moon sign, Saturn\'s current sign, the current Saturn phase for that Moon sign (Sade Sati beginning, ' +
      'peak or ending, or normal, with intensity and months remaining), an outlook, short prediction and confidence % for career, health, finance and ' +
      'relationships, current positions of the main planets, and the next upcoming planetary events (sign changes, retrogrades).',
    inputSchema: {
      type: 'object',
      properties: {
        moon_sign: { type: 'string', enum: SIGNS, description: 'Moon sign (rashi) in English. Hindi names such as "वृश्चिक" are also accepted.' },
        ...birthProperties(),
      },
      additionalProperties: false,
    },
    prepare: (a) => (a.moon_sign === undefined ? a : { ...a, moon_sign: normaliseSign(a.moon_sign) }),
    check: (a) => (a.moon_sign !== undefined || (a.dob !== undefined && a.lat !== undefined && a.lon !== undefined)
      ? []
      : ['pass moon_sign, or dob + lat + lon (tz is taken from the place when omitted)']),
    toBody: (a) => (a.moon_sign !== undefined ? { moon_sign: a.moon_sign } : birthBody(a)),
  },
  {
    name: 'get_ai_interpretation',
    title: 'Astro Shivanii AI interpretation',
    endpoint: ['POST', '/v1/ai/interpret-kundli'],
    description:
      'Astro Shivanii AI interpretation of a birth chart in one language (language "en", the default, or "hi"). Returns a summary, the ascendant (lagna) ' +
      'personality, the lagna lord and its house, key themes, strong and weak planets, yogas with their meaning, a one-line insight for each classical ' +
      'planet, and the running mahadasha/antardasha. Each call counts as 1 API call and 1 AI call; for both languages make two calls. For a free-form ' +
      'question about the chart, use call_endpoint with POST /v1/ai/chat and {"birth": {...}, "question": "...", "language": "en"}.',
    inputSchema: {
      type: 'object',
      properties: {
        ...birthProperties(),
        language: { type: 'string', enum: ['en', 'hi'], description: 'Response language: "en" (English, default) or "hi" (Hindi). One language per call.' },
      },
      required: ['dob', 'lat', 'lon'],
      additionalProperties: false,
    },
    toBody: (a) => ({ birth: birthBody(a), language: a.language ?? 'en' }),
  },

  // ── Amogh Engine: positions and moments of the sky, no birth chart needed ──
  {
    name: 'get_planet_positions',
    title: 'Planet positions (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/positions'],
    description:
      'Where the Sun, Moon, planets, Rahu and Ketu stand at 1 to 100 moments, from the Amogh Engine. For each: longitude, sign and degree, nakshatra with ' +
      'pada and lord (sidereal only), latitude, speed in degrees a day, retrograde flag, distance from the Earth, right ascension and declination. Leave ' +
      'moments out for the sky right now. Sidereal (Vedic, default) or tropical (Western). For a whole range of dates use call_endpoint with ' +
      'POST /v1/ephemeris/table.',
    inputSchema: {
      type: 'object',
      properties: {
        moments: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' }, description: 'Local date-times as YYYY-MM-DDTHH:MM, e.g. ["2027-01-14T15:30"]. One with its own offset or Z is that exact moment. Omit for now.' },
        bodies: bodyList(BODIES, 'Only these bodies. Default: all twelve.'),
        zodiac: zodiacProperty,
        ...clockProperties,
      },
      additionalProperties: false,
    },
    toBody: (a) => a,
  },
  {
    name: 'get_sign_changes',
    title: 'When planets change sign, nakshatra or reach a degree (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/crossings'],
    description:
      'The exact moments, to the second, when planets enter a new sign (transits / gochar / ingress), a new nakshatra or pada, or stand on a given degree, ' +
      'between two dates. Every pass of a retrograde loop is included, with motion direct or retrograde. Examples: when Jupiter or Saturn changes sign in ' +
      '2027; when Saturn reaches a natal Moon (of "longitude", longitudes [123.45]). Up to 10 years in one call; up to 366 days with the Moon.',
    inputSchema: {
      type: 'object',
      properties: {
        ...rangeProperties,
        bodies: bodyList(BODIES, 'Only these bodies. Default: all except the Moon.'),
        of: { type: 'string', enum: ['sign', 'nakshatra', 'pada', 'longitude'], description: 'What is entered. Default "sign". nakshatra and pada are sidereal only; "longitude" needs longitudes.' },
        longitudes: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'number', minimum: 0, exclusiveMaximum: 360 }, description: 'Only with of "longitude": the exact degrees, 0 up to 360, in the chosen zodiac.' },
        zodiac: zodiacProperty,
        ...clockProperties,
      },
      required: ['from_date', 'to_date'],
      additionalProperties: false,
    },
    check: (a) => ((a.of === 'longitude') === (a.longitudes !== undefined) ? [] : ['send longitudes together with of "longitude", and only then']),
    toBody: (a) => a,
  },
  {
    name: 'get_retrogrades',
    title: 'Retrograde periods (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/retrogrades'],
    description:
      'When planets turn retrograde and direct again between two dates, to the second, with the sign and degree of each station and the length in days. ' +
      'Every period that touches the range is given whole. Mercury to Pluto; up to 10 years in one call.',
    inputSchema: {
      type: 'object',
      properties: { ...rangeProperties, bodies: bodyList(TURNING_BODIES, 'Only these planets. Default: all eight.'), zodiac: zodiacProperty, ...clockProperties },
      required: ['from_date', 'to_date'],
      additionalProperties: false,
    },
    toBody: (a) => a,
  },
  {
    name: 'get_aspects',
    title: 'Exact aspects between two bodies (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/aspects'],
    description:
      'The exact moments two bodies stand at given angles between two dates: conjunctions (0), sextiles (60), squares (90), trines (120), oppositions ' +
      '(180) or any angle you name. Moon and Sun with 0 and 180 are the new and full moons. Up to 10 years in one call; up to 366 days with the Moon.',
    inputSchema: {
      type: 'object',
      properties: {
        ...rangeProperties,
        body_a: { type: 'string', enum: BODIES, description: 'The first body.' },
        body_b: { type: 'string', enum: BODIES, description: 'The second body, another one.' },
        angles: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'number', minimum: 0, maximum: 180 }, description: 'Angles in degrees, 0 to 180. Default [0, 60, 90, 120, 180].' },
        zodiac: zodiacProperty,
        ...clockProperties,
      },
      required: ['from_date', 'to_date', 'body_a', 'body_b'],
      additionalProperties: false,
    },
    toBody: (a) => a,
  },
  {
    name: 'get_eclipses',
    title: 'Solar and lunar eclipses (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/eclipses'],
    description:
      'Solar and lunar eclipses between two dates: type, greatest moment, magnitude and sign. With lat and lon each one also has a "local" part: whether ' +
      'that place sees it, from when to when, how much of the disc is covered and how high it stands. Up to 5 years (1,830 days) in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        ...rangeProperties,
        of: { type: 'string', enum: ['both', 'sun', 'moon'], description: 'Eclipses of the sun, of the moon, or both (default).' },
        lat: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude of a place (with lon): what it sees of each eclipse.' },
        lon: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude of that place, east positive.' },
        zodiac: zodiacProperty,
        timezone: { type: 'string', minLength: 1, maxLength: 64, description: 'IANA time zone of the dates and answers. Without timezone and tz it is the zone of the place, or UTC when no place is given.' },
        tz: clockProperties.tz,
      },
      required: ['from_date', 'to_date'],
      additionalProperties: false,
    },
    check: (a) => ((a.lat === undefined) === (a.lon === undefined) ? [] : ['send lat and lon together, or neither']),
    toBody: (a) => a,
  },
  {
    name: 'get_sun_moon_times',
    title: 'Sunrise, sunset, moonrise, moonset (Amogh Engine)',
    endpoint: ['POST', '/v1/ephemeris/rise-set'],
    description:
      'Sunrise, sunset, moonrise, moonset and day length of any place, to the second, for 1 to 366 days from a date. moonrise or moonset is null on the ' +
      'days without one, and "sun" says so where the Sun does not rise or set in the polar regions.',
    inputSchema: {
      type: 'object',
      properties: {
        from_date: { type: 'string', format: 'date', pattern: DATE_PATTERN, description: 'First local date, YYYY-MM-DD.' },
        days: { type: 'integer', minimum: 1, maximum: 366, description: 'How many days, 1 to 366 (default 1).' },
        lat: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude of the place in decimal degrees, north positive.' },
        lon: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude of the place in decimal degrees, east positive.' },
        tz: { type: 'number', minimum: -12, maximum: 14, description: TZ_HELP },
        timezone: zoneProperty,
      },
      required: ['from_date', 'lat', 'lon'],
      additionalProperties: false,
    },
    toBody: (a) => ({ ...a, days: a.days ?? 1 }),
  },
];

async function runCuratedTool(tool, rawArgs, signal) {
  let args = dropEmpty(isPlainObject(rawArgs) ? rawArgs : {});
  // Some clients send nested objects (person1, person2) and lists (bodies) as strings.
  for (const [key, prop] of Object.entries(tool.inputSchema.properties)) {
    if (typeof args[key] !== 'string') continue;
    const text = args[key].trim();
    if (prop.type === 'array' && !text.startsWith('[')) {
      const parts = text.split(',').map((v) => v.trim()).filter(Boolean);
      args[key] = prop.items?.type === 'number' ? parts.map(Number) : parts;
    } else if ((prop.type === 'object' && text.startsWith('{')) || prop.type === 'array') {
      try {
        args[key] = dropEmpty(JSON.parse(text));
      } catch {
        // left as a string: validate() reports it
      }
    }
  }
  if (tool.prepare) args = tool.prepare(args);
  const problems = validate(tool.inputSchema, args, '', { patterns: true });
  if (!problems.length && tool.check) problems.push(...tool.check(args));
  if (problems.length) return invalidArguments(problems);

  const [method, path] = tool.endpoint;
  const res = await apiRequest(method, path, { body: tool.toBody(args), signal });
  return res.ok ? dataResult(res.data) : errorResult(res.error);
}

// ── Endpoint catalog (live OpenAPI spec, fetched once per process) ───────────

// Account, auth, admin and site plumbing: never reachable through this server.
const BLOCKED_PREFIXES = ['/v1/admin', '/v1/auth', '/v1/me', '/v1/account', '/v1/demo', '/v1/site', '/v1/founding', '/v1/webhooks'];
const isBlocked = (path) => BLOCKED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

let catalogPromise = null;

/** Resolves to the endpoint catalog or rejects with an error object for errorResult. */
function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = apiRequest('GET', '/openapi.json', { auth: false }).then((res) => {
      if (!res.ok) {
        throw {
          ...res.error,
          code: 'CATALOG_UNAVAILABLE',
          message: `Could not load the GrahaAPI endpoint catalog (${res.error.code}: ${res.error.message})`,
          hint: hintFor(res.error.code, res.error.status) || 'Retry in a moment.',
        };
      }
      if (!isPlainObject(res.data?.paths)) throw { code: 'CATALOG_UNAVAILABLE', message: 'The GrahaAPI endpoint catalog has an unexpected format.' };
      return buildCatalog(res.data);
    });
    catalogPromise.catch(() => { catalogPromise = null; }); // retry on the next call
  }
  return catalogPromise;
}

function buildCatalog(spec) {
  const components = spec.components?.schemas || {};
  const endpoints = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!path.startsWith('/v1/') || isBlocked(path)) continue;
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      if (!isPlainObject(op)) continue;
      const params = (op.parameters || []).filter((p) => p && (p.in === 'query' || p.in === 'path'));
      const content = op.requestBody?.content || {};
      const contentTypes = Object.keys(content);
      const bodySchema = content['application/json']?.schema;
      const tag = (op.tags || [])[0] || '';
      const pathParams = [];
      const pattern = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{([^}]+)\}/g, (_, name) => {
        pathParams.push(name);
        return '([^/]+)';
      });
      const entry = {
        method: method.toUpperCase(),
        path,
        regex: new RegExp(`^${pattern}$`),
        pathParams,
        module: tag.replace(/^Vedic Astrology\s*[—-]\s*/, ''),
        summary: op.summary || '',
        description: (op.description || '').replace(/\s+/g, ' ').trim(),
        params,
        bodySchema,
        components,
        ai: path.startsWith('/v1/ai/'),
      };
      if (contentTypes.length && !bodySchema) {
        entry.unsupported = `${entry.method} ${path} takes a file upload (${contentTypes.join(', ')}), which this MCP server does not send. Use the REST API directly.`;
      } else if (params.some((p) => p.name === 'webhook_url' && p.required)) {
        entry.unsupported = `${entry.method} ${path} delivers data to a webhook URL; webhook delivery is only available over the REST API.`;
      }
      entry.haystack = {
        path: path.toLowerCase(),
        segments: path.toLowerCase().split(/[/{}_-]+/).filter(Boolean),
        summary: entry.summary.toLowerCase(),
        module: tag.toLowerCase(),
        description: entry.description.toLowerCase(),
      };
      endpoints.push(entry);
    }
  }
  // Static paths before templated ones, so /v1/tarot/cards never matches a {param} route first.
  endpoints.sort((a, b) => a.pathParams.length - b.pathParams.length);
  return { endpoints, components };
}

// ── search_endpoints ─────────────────────────────────────────────────────────

// Everyday words an agent may use, mapped to the API's own vocabulary.
const SYNONYMS = {
  horoscope: ['rashifal'], horoscopes: ['rashifal'], zodiac: ['rashifal'],
  birth: ['kundli'], chart: ['kundli'], natal: ['kundli'],
  compatibility: ['milan'], matching: ['milan'], match: ['milan'], marriage: ['milan'],
  almanac: ['panchang'], calendar: ['panchang'], festival: ['festivals'],
  auspicious: ['muhurta'], muhurat: ['muhurta'], timing: ['muhurta'],
  period: ['dasha'], periods: ['dasha'], mahadasha: ['dasha'],
  gemstone: ['gemstones'], gem: ['gemstones'], mantra: ['mantras'], remedy: ['remedies'], upay: ['upayas'],
  annual: ['varshphal'], solar: ['varshphal'], yearly: ['varshphal'],
  horary: ['prashna'], question: ['prashna', 'chat'],
  sadesati: ['sade-sati'], shani: ['saturn'],
  palm: ['palmistry'], card: ['tarot'], cards: ['tarot'],
  number: ['numerology'], numbers: ['numerology'],
  strength: ['shadbala'], rectify: ['rectification'], birthtime: ['rectification'],
  wealth: ['dhana'], rajyoga: ['rajyog'], yogas: ['yoga'], transit: ['transits'],
  planets: ['positions'], positions: ['ephemeris'], retrograde: ['retrogrades'], ingress: ['crossings'],
  moonrise: ['rise-set'], sunrise: ['rise-set'], eclipse: ['eclipses'], conjunction: ['aspects'], amogh: ['ephemeris'],
};
const STOPWORDS = new Set(['v1', 'get', 'post', 'api', 'endpoint', 'endpoints', 'the', 'for', 'and', 'of', 'to', 'in', 'by', 'with', 'my', 'me', 'an', 'is', 'on', 'from']);

function searchCatalog(catalog, query, limit) {
  const tokens = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u))]
    .filter((t) => (t.length > 1 || /\d/.test(t)) && !STOPWORDS.has(t));
  const scored = [];
  for (const e of catalog.endpoints) {
    let score = 0;
    let matched = 0;
    for (const token of tokens) {
      let best = tokenScore(e.haystack, token);
      for (const syn of SYNONYMS[token] || []) best = Math.max(best, tokenScore(e.haystack, syn) * 0.6);
      if (best > 0) matched += 1;
      score += best;
    }
    if (matched) scored.push({ e, matched, score });
  }
  scored.sort((a, b) => b.matched - a.matched || b.score - a.score || a.e.path.length - b.e.path.length);
  return { total: scored.length, results: scored.slice(0, limit).map((s) => s.e) };
}

function tokenScore(h, token) {
  if (h.segments.includes(token)) return 6;
  if (h.path.includes(token)) return 4;
  if (h.summary.includes(token)) return 3;
  if (h.module.includes(token)) return 2;
  if (h.description.includes(token)) return 1;
  return 0;
}

/** Dotted list of required body fields, e.g. ["person1.dob", "person1.lat", ...]. */
function requiredFields(schema, components, prefix = '', depth = 0) {
  const s = deref(schema, components);
  if (depth > 3) return [];
  const out = [];
  for (const name of s.required || []) {
    const full = prefix ? `${prefix}.${name}` : name;
    const child = nonNull(s.properties?.[name], components);
    let nested = [];
    if (isPlainObject(child.properties)) nested = requiredFields(child, components, full, depth + 1);
    else if (child.type === 'array' && child.items) nested = requiredFields(child.items, components, `${full}[]`, depth + 1);
    out.push(...(nested.length ? nested : [full]));
  }
  return out;
}

function typeLabel(s, components) {
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (s.type === 'array') return `array of ${typeLabel(nonNull(s.items, components), components)}`;
  if (isPlainObject(s.properties)) return 'object';
  return Array.isArray(s.type) ? s.type.join(' | ') : s.type || 'any';
}

function describeSchema(raw, required, components) {
  const outer = deref(raw, components);
  const s = nonNull(raw, components);
  const bits = [typeLabel(s, components), required ? 'required' : 'optional'];
  const def = raw?.default ?? outer.default;
  if (def !== undefined && def !== null && def !== '') bits.push(`default ${JSON.stringify(def)}`);
  if (s.minimum !== undefined || s.maximum !== undefined) bits.push(`range ${s.minimum ?? '…'} to ${s.maximum ?? '…'}`);
  if (s.maxLength !== undefined) bits.push(`max ${s.maxLength} chars`);
  const description = raw?.description || outer.description || s.description || '';
  return `${bits.join(', ')}${description ? ` — ${clip(description.replace(/\s+/g, ' '), 220)}` : ''}`;
}

function fieldDocs(schema, components, prefix = '', depth = 0, out = {}) {
  const s = deref(schema, components);
  if (!isPlainObject(s.properties) || depth > 2) return out;
  const required = new Set(s.required || []);
  for (const [name, raw] of Object.entries(s.properties)) {
    const full = prefix ? `${prefix}.${name}` : name;
    out[full] = describeSchema(raw, required.has(name), components);
    const inner = nonNull(raw, components);
    if (isPlainObject(inner.properties)) fieldDocs(inner, components, full, depth + 1, out);
    else if (inner.type === 'array' && inner.items) fieldDocs(inner.items, components, `${full}[]`, depth + 1, out);
  }
  return out;
}

function paramDocs(entry, where) {
  const list = entry.params.filter((p) => p.in === where);
  if (!list.length) return undefined;
  return Object.fromEntries(list.map((p) => [p.name, describeSchema({ ...p.schema, description: p.description || p.schema?.description }, p.required, entry.components)]));
}

function describeEndpoint(e, detailed) {
  const out = { method: e.method, path: e.path, module: e.module, summary: e.summary };
  if (e.description) out.description = detailed ? clip(e.description, 1200) : clip(e.description, 240);
  if (e.bodySchema) {
    out.required = requiredFields(e.bodySchema, e.components);
    if (detailed) out.fields = fieldDocs(e.bodySchema, e.components);
    const example = deref(e.bodySchema, e.components).example;
    if (example !== undefined) out.example_body = example;
  }
  const pathParams = paramDocs(e, 'path');
  const queryParams = paramDocs(e, 'query');
  if (pathParams) out.path_params = pathParams;
  if (queryParams) out.query_params = queryParams;
  if (e.ai) out.counts_as = '1 API call + 1 AI call';
  if (e.unsupported) {
    out.callable = false;
    out.note = e.unsupported;
  }
  return out;
}

async function searchEndpoints(rawArgs) {
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  const problems = validate(SEARCH_TOOL.inputSchema, args, '', {});
  if (problems.length) return invalidArguments(problems);

  let catalog;
  try {
    catalog = await loadCatalog();
  } catch (error) {
    return errorResult(error);
  }
  const query = args.query.trim();
  const limit = args.limit ?? 10;

  // An exact path ("/v1/numerology/full" or "POST /v1/numerology/full") returns full field details.
  const exact = query.match(/^(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/v1\/\S+)$/i);
  if (exact) {
    const method = exact[1]?.toUpperCase();
    const path = exact[2].split('?')[0].replace(/\/+$/, '');
    const hits = catalog.endpoints.filter((e) => (!method || e.method === method) && (e.path === path || e.regex.test(path)));
    if (hits.length) {
      return textResult({ query, matches: hits.length, endpoints: hits.map((e) => describeEndpoint(e, true)) });
    }
  }

  const { total, results } = searchCatalog(catalog, query, limit);
  if (!results.length) {
    return textResult({
      query,
      matches: 0,
      endpoints: [],
      tip: `No endpoint matched. Modules: ${[...new Set(catalog.endpoints.map((e) => e.module))].join(', ')}.`,
    });
  }
  return textResult({
    query,
    matches: total,
    showing: results.length,
    endpoints: results.map((e) => describeEndpoint(e, false)),
    next: 'Call call_endpoint with method, path and body (shaped like example_body). Search for an exact path such as "/v1/numerology/full" to see every field with its description.',
  });
}

// ── call_endpoint ────────────────────────────────────────────────────────────

/** Splits "/v1/x?y=1" or a full GrahaAPI URL into a clean pathname + query params. */
function parsePath(raw) {
  let value = raw.trim();
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return { error: 'path is not a valid URL' };
    }
    if (url.origin !== BASE_ORIGIN) return { error: `call_endpoint only calls GrahaAPI (${BASE_ORIGIN}); pass a path such as "/v1/numerology/full"` };
    value = url.pathname + url.search;
  }
  if (value.startsWith('v1/')) value = `/${value}`;
  const [pathname, search = ''] = value.split(/\?(.*)/s, 2);
  if (!pathname.startsWith('/v1/')) return { error: 'path must start with /v1/, e.g. "/v1/numerology/full"' };
  if (!/^\/v1(\/[A-Za-z0-9_\-.~]+)+\/?$/.test(pathname) || /\/\.{1,2}(\/|$)/.test(pathname)) {
    return { error: `"${pathname}" is not a valid endpoint path (letters, digits, "-", "_" and "/" only; fill in path parameters such as {card_id})` };
  }
  return { pathname: pathname.replace(/\/+$/, ''), query: Object.fromEntries(new URLSearchParams(search)) };
}

function queryValue(param, value) {
  const s = nonNull(param.schema, undefined);
  const text = String(value);
  if (typeof value === 'object' && value !== null) return { error: `query parameter ${param.name} must be a single value` };
  if (s.type === 'integer' && !/^-?\d+$/.test(text)) return { error: `query parameter ${param.name} must be an integer` };
  if (s.type === 'number' && !Number.isFinite(Number(text))) return { error: `query parameter ${param.name} must be a number` };
  if (s.type === 'boolean' && !['true', 'false'].includes(text)) return { error: `query parameter ${param.name} must be true or false` };
  return { value: text };
}

async function callEndpoint(rawArgs, signal) {
  const args = isPlainObject(rawArgs) ? { ...rawArgs } : {};
  if (typeof args.method === 'string') args.method = args.method.trim().toUpperCase();
  for (const key of ['body', 'query']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      const text = args[key].trim();
      if (key === 'query' && !text.startsWith('{')) {
        args.query = Object.fromEntries(new URLSearchParams(text.replace(/^\?/, '')));
        continue;
      }
      try {
        args[key] = JSON.parse(text);
      } catch {
        return invalidArguments([`${key} must be a JSON object`]);
      }
    } else if (args[key] === null || args[key] === '') {
      delete args[key];
    }
  }
  const problems = validate(CALL_TOOL.inputSchema, args, '', {});
  if (problems.length) return invalidArguments(problems);

  const parsed = parsePath(args.path);
  if (parsed.error) return invalidArguments([parsed.error]);
  const { pathname } = parsed;
  if (isBlocked(pathname)) {
    return localError('ENDPOINT_NOT_ALLOWED', `${pathname} is an account/admin path, not part of the public astrology API. This server only calls public endpoints; use search_endpoints to find one.`);
  }

  let catalog;
  try {
    catalog = await loadCatalog();
  } catch (error) {
    return errorResult(error);
  }
  const candidates = catalog.endpoints.filter((e) => e.regex.test(pathname));
  if (!candidates.length) {
    const close = searchCatalog(catalog, pathname.replace(/^\/v1\//, '').replace(/[/_-]+/g, ' '), 3).results;
    return localError('UNKNOWN_ENDPOINT', `${args.method} ${pathname} is not a public GrahaAPI endpoint.`, {
      hint: close.length ? `Did you mean ${close.map((e) => `${e.method} ${e.path}`).join(', ')}? Use search_endpoints to find the right one.` : 'Use search_endpoints to find the right endpoint.',
    });
  }
  const entry = candidates.find((e) => e.method === args.method);
  if (!entry) {
    return localError('METHOD_NOT_ALLOWED', `${pathname} does not accept ${args.method}; use ${[...new Set(candidates.map((e) => e.method))].join(' or ')}.`);
  }
  if (entry.unsupported) return localError('UNSUPPORTED_ENDPOINT', entry.unsupported);

  const issues = [];

  // Path parameters
  const pathValues = pathname.match(entry.regex).slice(1);
  entry.pathParams.forEach((name, i) => {
    const param = entry.params.find((p) => p.in === 'path' && p.name === name);
    if (nonNull(param?.schema).type === 'integer' && !/^-?\d+$/.test(pathValues[i])) issues.push(`path parameter ${name} must be an integer`);
  });

  // Query parameters: the path's own "?a=b" plus the query argument (which wins)
  const queryIn = { ...parsed.query, ...(args.query || {}) };
  const queryParams = entry.params.filter((p) => p.in === 'query');
  const query = {};
  for (const [name, value] of Object.entries(queryIn)) {
    if (value === null || value === undefined || value === '') continue;
    const param = queryParams.find((p) => p.name === name);
    if (!param) {
      issues.push(`unknown query parameter ${name} (${queryParams.length ? `allowed: ${queryParams.map((p) => p.name).join(', ')}` : 'this endpoint takes none'})`);
      continue;
    }
    const checked = queryValue(param, value);
    if (checked.error) issues.push(checked.error);
    else query[name] = checked.value;
  }
  for (const p of queryParams) if (p.required && query[p.name] === undefined) issues.push(`query parameter ${p.name} is required`);
  if (query.webhook_url) issues.push('webhook_url is not supported here: webhook delivery is only available over the REST API');

  // Body
  let body;
  if (entry.bodySchema) {
    body = args.body ?? {};
    if (!isPlainObject(body)) issues.push('body must be a JSON object');
    else {
      validate(entry.bodySchema, body, 'body', { components: entry.components }, issues);
      if (body.webhook_url) issues.push('body.webhook_url is not supported here: webhook delivery is only available over the REST API (omit it to get results directly)');
    }
  } else if (args.body !== undefined && !(isPlainObject(args.body) && !Object.keys(args.body).length)) {
    issues.push(`${entry.method} ${entry.path} takes no request body${queryParams.length ? `; pass ${queryParams.map((p) => p.name).join(', ')} in query` : ''}`);
  }

  if (issues.length) {
    return invalidArguments(issues, `Search for "${entry.path}" with search_endpoints to see every field and an example body.`);
  }

  const res = await apiRequest(entry.method, pathname, { query, body, signal });
  return res.ok ? dataResult(res.data) : errorResult(res.error);
}

// ── Tool registry ────────────────────────────────────────────────────────────

const SEARCH_TOOL = {
  name: 'search_endpoints',
  title: 'Search GrahaAPI endpoints',
  description:
    'Search every public GrahaAPI endpoint: numerology, tarot, muhurta, transits, KP, Lal Kitab, remedies, varshphal, nakshatra, prashna, ' +
    'ashtakavarga, shadbala, raj yoga, rashifal, rectification, more Astro Shivanii AI readings, and the full kundli, panchang, dasha and milan ' +
    'modules. Search by keywords such as "name numerology", "sade sati" or "marriage muhurta". Returns method, path, summary, required fields and ' +
    'an example request body for each match. Search for an exact path (e.g. "/v1/numerology/name-correction") to get every field with its ' +
    'description. Reads the public API catalog; does not use your quota.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, description: 'Keywords, or an exact endpoint path for full field details.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum number of endpoints to return (default 10).' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  run: (args) => searchEndpoints(args),
};

const CALL_TOOL = {
  name: 'call_endpoint',
  title: 'Call a GrahaAPI endpoint',
  description:
    'Call any public GrahaAPI endpoint found with search_endpoints, e.g. method "POST", path "/v1/numerology/full", body ' +
    '{"name": "Rahul Sharma", "dob": "1990-06-15"}. The body is checked against the endpoint\'s schema before sending, and missing or unknown ' +
    'fields are reported so you can fix them and retry. Put query parameters (e.g. year for /v1/varshphal/*) in query and fill path ' +
    'parameters into the path. Account and admin paths are refused; the palm-image upload and webhook delivery are only available over the ' +
    'REST API. Each call counts as 1 API call (plus 1 AI call for /v1/ai/* endpoints).',
  inputSchema: {
    type: 'object',
    properties: {
      method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method shown by search_endpoints.' },
      path: { type: 'string', description: 'Endpoint path starting with /v1/, path parameters filled in, e.g. "/v1/numerology/full" or "/v1/tarot/card/0".' },
      body: { type: 'object', description: 'JSON request body for POST endpoints (shaped like example_body from search_endpoints). Omit for GET.' },
      query: { type: 'object', description: 'Query parameters, e.g. {"year": 2026} for /v1/varshphal/* endpoints.' },
    },
    required: ['method', 'path'],
    additionalProperties: false,
  },
  run: (args, signal) => callEndpoint(args, signal),
};

const TOOLS = [
  ...CURATED_TOOLS.map((tool) => ({ ...tool, run: (args, signal) => runCuratedTool(tool, args, signal) })),
  SEARCH_TOOL,
  CALL_TOOL,
];

const INSTRUCTIONS = [
  'GrahaAPI: Vedic astrology calculations (sidereal zodiac, Lahiri ayanamsa), and exact planetary positions and sky events from the Amogh Engine.',
  'Use the curated tools first: get_kundli (birth chart), get_panchang (almanac for a date), get_dasha (running planetary periods), get_kundli_milan (marriage compatibility), get_bhrigu_nadi (Moon-sign predictions, no birth time needed) and get_ai_interpretation (Astro Shivanii AI reading).',
  'For the sky itself, without a birth chart, use the Amogh tools: get_planet_positions, get_sign_changes (transits, ingresses, a planet reaching a degree), get_retrogrades, get_aspects (new and full moons included), get_eclipses and get_sun_moon_times. They take zodiac "sidereal" (Vedic, default) or "tropical" (Western). Never work these out from memory: planetary dates are easy to get wrong.',
  'For anything else (numerology, tarot, muhurta, transits, KP, Lal Kitab, remedies, varshphal and more), find the endpoint with search_endpoints, then call it with call_endpoint.',
  'Inputs: dates YYYY-MM-DD, times HH:MM in 24-hour local time, lat/lon in decimal degrees. The API does not geocode place names: supply the coordinates yourself. Leave tz and timezone out and the API finds the place\'s own clock from lat/lon, daylight saving included.',
  'Birth time is optional. Without it the chart is cast for sunrise and meta.accuracy is "unreliable" for time-sensitive results: tell the user.',
  ...(TEST_KEY ? ['This server uses a test key (sk-test-): responses have the real structure, but every value comes from a fixed sample chart (meta.sample_chart), not from the inputs sent. Never present those values as the user\'s own reading.'] : []),
].join('\n');

// ── Server ───────────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: 'grahaapi',
    title: 'GrahaAPI',
    version: VERSION,
    websiteUrl: 'https://grahaapi.com/mcp-server',
    description: 'Vedic astrology tools: kundli, panchang, dasha, kundli milan, Bhrigu Nadi, Astro Shivanii AI, exact planetary positions and sky events from the Amogh Engine, and every public GrahaAPI endpoint.',
  },
  { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);

// Twelve curated tools + search_endpoints + call_endpoint, all read-only.
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, readOnlyHint: true, openWorldHint: true },
    ...(tool.endpoint ? { _meta: { 'grahaapi.com/endpoint': tool.endpoint.join(' ') } } : {}),
  })),
}));

// Failures come back as isError tool results the agent can read, e.g.
// "GrahaAPI error QUOTA_EXCEEDED (HTTP 429): Monthly API limit reached for the Free plan (1000/1000) ..."
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args } = request.params;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
  try {
    return await tool.run(args, extra?.signal);
  } catch (err) {
    log(`Unexpected error in ${name}: ${err?.stack || err}`);
    return localError('INTERNAL_ERROR', `grahaapi-mcp hit an unexpected error: ${err?.message || err}`);
  }
});

await server.connect(new StdioServerTransport());
log(`GrahaAPI MCP server ${VERSION} ready (${BASE_ORIGIN}).`);
