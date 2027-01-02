# GrahaAPI MCP server

[![GrahaAPI MCP server on Glama](https://glama.ai/mcp/servers/Vaigo/grahaapi-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Vaigo/grahaapi-mcp)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/vaigo/grahaapi-mcp)
[![GrahaAPI MCP on mcprush](https://mcprush.com/badge/grahaapi-mcp/compact.svg)](https://mcprush.com/to/grahaapi-mcp?ref=badge)

Vedic astrology tools for AI agents. This [Model Context Protocol](https://modelcontextprotocol.io) server lets an agent in Cursor, VS Code, Windsurf or any other MCP host cast a kundli, read the panchang, check the running dasha, match two charts, find the exact moment of any transit, retrograde or eclipse, and reach every public [GrahaAPI](https://grahaapi.com) endpoint, all as native tools.

- **Six curated tools** for the everyday questions: birth chart, panchang, dasha, kundli milan, Bhrigu Nadi and an Astro Shivanii AI reading.
- **Six Amogh Engine tools** for the sky itself: planet positions, sign changes, retrogrades, aspects, eclipses, and sunrise to moonset. Sidereal or tropical, any date from 1800 to 2399, checked against NASA JPL Horizons.
- **Two generic tools** for everything else: `search_endpoints` finds any public endpoint (numerology, tarot, muhurta, transits, KP, Lal Kitab, remedies and more) and `call_endpoint` calls it.
- **Free test mode**: any key that starts with `sk-test-` works without an account, unlimited.
- Sidereal zodiac with Lahiri ayanamsa, the Indian Government standard.

## Quick start

You need Node.js 18 or newer. Nothing to install globally: your MCP host starts the server with `npx`.

Add this to your host's MCP config:

```json
{
  "mcpServers": {
    "grahaapi": {
      "command": "npx",
      "args": ["-y", "grahaapi-mcp"],
      "env": {
        "GRAHAAPI_API_KEY": "sk-test-my-first-key"
      }
    }
  }
}
```

Restart the host (or reload its MCP servers), then ask something like *"What is the kundli for someone born on 15 June 1990 at 10:30 in New Delhi?"*

`sk-test-` keys return the real response structure, computed from a fixed sample chart. When you want real readings, get an `sk-prod-` key at [grahaapi.com/signup](https://grahaapi.com/signup) (the free plan needs no card) and replace the key.

## Where the config goes

| Host | File | Notes |
|---|---|---|
| Cursor | `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project) | Use the JSON above. |
| VS Code | `.vscode/mcp.json` in your workspace, or run **MCP: Open User Configuration** | VS Code uses a `servers` key; see below. |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | Use the JSON above. |
| Any other MCP host | its MCP settings | Command `npx`, args `-y grahaapi-mcp`, env `GRAHAAPI_API_KEY`. |

VS Code can prompt for the key once and store it securely, so it never sits in a file you commit:

```json
{
  "inputs": [
    { "type": "promptString", "id": "grahaapi-key", "description": "GrahaAPI key (sk-test-... or sk-prod-...)", "password": true }
  ],
  "servers": {
    "grahaapi": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "grahaapi-mcp"],
      "env": { "GRAHAAPI_API_KEY": "${input:grahaapi-key}" }
    }
  }
}
```

On Windows, if your host cannot start `npx` directly, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "grahaapi-mcp"]`.

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GRAHAAPI_API_KEY` | yes | | Your key: `sk-test-...` (free test mode) or `sk-prod-...` (real readings). |
| `GRAHAAPI_BASE_URL` | no | `https://api.grahaapi.com` | API base URL, e.g. for a local or staging backend. |

## Tools

| Tool | What it returns |
|---|---|
| `get_kundli` | Birth chart: ascendant, the 12 houses, every planet with sign, degree, house, nakshatra, navamsa and dignity, the Moon nakshatra, yogas and the running Vimshottari dasha. |
| `get_panchang` | Panchang for a date and place: tithi, nakshatra, yoga and karana with end times, weekday, lunar month, Moon phase, sunrise and sunset. |
| `get_dasha` | The running mahadasha, antardasha, pratyantar, sookshma and prana, with start and end dates and days remaining. |
| `get_kundli_milan` | Ashtakoot (8 koots, score out of 36), Manglik status of both people, nakshatra compatibility, a Vedic score and a recommendation. |
| `get_bhrigu_nadi` | Predictions from the Moon sign alone (no birth time needed): Saturn phase such as Sade Sati, and outlook for career, health, finance and relationships. |
| `get_ai_interpretation` | Astro Shivanii AI reading of a birth chart in English (`"en"`) or Hindi (`"hi"`). |
| `get_planet_positions` | Sun to Pluto, Rahu and Ketu at up to 100 moments (or right now): longitude, sign, nakshatra, speed, retrograde, distance, right ascension and declination. |
| `get_sign_changes` | The exact moment a planet enters a sign, nakshatra or pada, or reaches a given degree, with every retrograde pass. |
| `get_retrogrades` | When each planet turns retrograde and direct again, where, and for how many days. |
| `get_aspects` | Exact conjunctions, oppositions, squares, trines or any angle between two bodies; new and full moons. |
| `get_eclipses` | Solar and lunar eclipses, and what a given place sees of each. |
| `get_sun_moon_times` | Sunrise, sunset, moonrise, moonset and day length of any place, up to a year. |
| `search_endpoints` | Finds public endpoints by keyword and returns method, path, required fields and an example body. Search for an exact path to see every field. |
| `call_endpoint` | Calls any public endpoint found with `search_endpoints`. The body is checked against the endpoint's schema before it is sent. |

Inputs use dates as `YYYY-MM-DD`, times as `HH:MM` (24-hour, local time), and latitude and longitude in decimal degrees. The API does not geocode place names; the agent supplies the coordinates. `tz` (UTC offset in hours) and `timezone` (an IANA name such as `America/New_York`) are optional: without them the API finds the place's own clock from the coordinates, daylight saving included. The Amogh tools that need no place answer in UTC unless you send one of the two. Birth time is optional: without it the chart is cast for sunrise and `meta.accuracy` says `"unreliable"` for time-sensitive results.

Every tool is read-only. `call_endpoint` reaches only public `/v1/` endpoints from the live API catalog: account, admin and login paths are refused. The palm-image upload and webhook delivery are available over the REST API only.

## Test mode and production keys

| | `sk-test-...` | `sk-prod-...` |
|---|---|---|
| Cost | Free, unlimited, no account | Counts toward your plan |
| Response structure | Identical to production | Real |
| Values | Computed from a fixed sample chart (15 June 1990, 10:30, New Delhi), not from your inputs | Computed from your inputs |

In test mode every tool result starts with a short `TEST MODE` notice, so the agent does not pass sample values off as the user's own reading. Responses also carry `meta.mode: "test"`.

## Quota

- Each tool call that reaches the API is 1 API call on your plan.
- `get_ai_interpretation` and any `/v1/ai/*` endpoint also use 1 AI call. One call returns one language; English and Hindi together are two calls.
- `search_endpoints` reads the public API catalog and does not use your quota.
- Invalid arguments are caught before any request is sent, so they cost nothing.
- When your plan's monthly limit is used up, API calls return `QUOTA_EXCEEDED` (HTTP 429) until the quota resets (the 1st of the month on the free plan, the monthly renewal date on a paid one), or until you upgrade. `sk-test-` keys are never limited.

See [grahaapi.com/pricing](https://grahaapi.com/pricing) for plan limits.

## Errors

Failures come back as a normal tool result with `isError: true`, so the agent can read the problem and fix it. The first line names the error code, for example:

```
GrahaAPI error QUOTA_EXCEEDED (HTTP 429): Monthly API limit reached for the Free plan (1000/1000) ...
Error INVALID_ARGUMENTS: body.lat is required; body.lon is required.
```

API errors keep the API's own code (`QUOTA_EXCEEDED`, `RATE_LIMITED`, `VALIDATION_ERROR`, `INVALID_API_KEY` and so on). Checks done by this server use `INVALID_ARGUMENTS`, `UNKNOWN_ENDPOINT`, `METHOD_NOT_ALLOWED`, `ENDPOINT_NOT_ALLOWED` and `UNSUPPORTED_ENDPOINT`. Network problems show as `NETWORK_ERROR`, and requests that take longer than 30 seconds as `TIMEOUT`.

## Privacy

The server runs on your machine and your key stays in your own config. Each tool call goes straight from your machine to `api.grahaapi.com`, with no relay in between. The server writes nothing to disk.

## Links

- Listed on [Glama](https://glama.ai/mcp/servers/Vaigo/grahaapi-mcp), where you can browse the tools and their quality score, and in the [MCP registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Vaigo)
- Website: [grahaapi.com](https://grahaapi.com) · MCP page: [grahaapi.com/mcp-server](https://grahaapi.com/mcp-server)
- API docs: [grahaapi.com/docs](https://grahaapi.com/docs)
- Get a key: [grahaapi.com/signup](https://grahaapi.com/signup) · Pricing: [grahaapi.com/pricing](https://grahaapi.com/pricing)
- Support: [support@grahaapi.com](mailto:support@grahaapi.com) (human replies within 24 hours)

## License

MIT © 2026 Astro Shivanii
