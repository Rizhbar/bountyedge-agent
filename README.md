# BountyEdge Agent

**An autonomous agent for Solana bounty hunters: live Superteam Earn bounties × real-time CoinGecko market data, scored, explained, and alerted — exposed to other agents over MCP.**

Built for the Superteam "Long Tail: AI Agents with Coingecko Data" hackathon.

## The idea

Bounty hunters drown in listings. A $13,000 bounty with 618 submissions can be worth less than a $1,000 bounty with 34 — and a reward paid in a token that just moved 8% is not the same reward it was yesterday. BountyEdge reads every open Superteam Earn bounty, prices its reward with live CoinGecko data, adjusts for the reward token's 24h momentum, and ranks opportunities with a plain-language explanation of *why* each score is what it is. It then watches the board autonomously and alerts on new listings, deadlines under 72 hours, momentum spikes, and score shifts. Other agents can consume the same intelligence through its MCP server.

## CoinGecko data used (exact endpoints)

Base: `https://api.coingecko.com/api/v3` (Pro: `https://pro-api.coingecko.com/api/v3` when `COINGECKO_KEY_TYPE=pro`).

| Purpose | Endpoint | Key needed |
|---|---|---|
| Reward-token price + 24h change | `GET /simple/price?ids=…&vs_currencies=usd&include_24hr_change=true` | No (public tier) |
| Trending coins | `GET /search/trending` | No |
| Solana ecosystem momentum (SOL price, top movers) | `GET /coins/markets?vs_currency=usd&category=solana-ecosystem&price_change_percentage=24h` | No |
| On-chain DEX trending pools (Solana) | `GET /onchain/networks/solana/trending_pools?include=base_token,quote_token` | **Yes** — verified HTTP 401 keyless |

Reward tokens are mapped symbol → CoinGecko coin id (USDC→`usd-coin`, SOL→`solana`, USDG→`global-dollar`, BONK, JUP, RAY, PYTH, WIF, JTO, USDT). Unknown tokens are scored at face value and explicitly flagged in the explanation.

**API key:** set `COINGECKO_API_KEY` (demo/hackathon key sent as `x-cg-demo-api-key`; Pro key via `COINGECKO_KEY_TYPE=pro`). Without a key the agent runs on the public tier and the on-chain DEX panel degrades gracefully with an explicit reason — it never fabricates pool data.

## How the agent works

1. **Fetch** open bounties server-side from Superteam's public listings API (`/api/listings/?isWinnersAnnounced=false&take=100`) — no CORS limits in Node.
2. **Enrich** with CoinGecko: reward-token USD price + 24h change, trending coins, Solana-ecosystem movers, and (with a key) trending Solana DEX pools.
3. **Score** each bounty:
   - `baseScore = rewardUsd / (submissions + 2)` — expected-value density; the +2 smoothing stops zero-submission listings from exploding.
   - `momentumFactor = clamp(1 + (change24h% / 100) × 0.5, 0.70, 1.30)` — a rising reward token is worth more by payout time; half-weighted and clamped so one wild day can't dominate.
   - `score = baseScore × momentumFactor`, plus a human explanation (reward math, competition, momentum, runway, access).
4. **Alert** against the previous run's state: `NEW_BOUNTY`, `DEADLINE_SOON` (<72h), `MOMENTUM_SPIKE` (reward token ±5%/24h), `SCORE_SHIFT` (±20%), `ECOSYSTEM_MOMENTUM` (SOL ±5%/24h).
5. **Publish** a markdown digest, a Telegram-ready digest, `data.json`, an append-only `alerts-log.jsonl`, and a refreshed dashboard snapshot.
6. **Loop** autonomously on a configurable interval, or serve other agents over MCP.

## Stack

- Node.js ≥18, **zero dependencies** (built-in `fetch`, `node:test`, `node:readline`).
- `agent.mjs` — core engine + CLI (single run / autonomous loop / JSON mode).
- `mcp-server.mjs` — MCP server over stdio (newline-delimited JSON-RPC 2.0, hand-rolled, no SDK needed).
- `dashboard.html` — single-file web dashboard; reads `data.json`, falls back to a snapshot the agent embeds on every run (works from `file://` too).

## MCP tools

| Tool | Arguments | Returns |
|---|---|---|
| `list_bounties` | `limit?`, `agentAccess?` | Scored live bounties, best first |
| `score_bounty` | `query` (slug / id / title part) | Score breakdown + explanation |
| `market_momentum` | — | SOL, trending, ecosystem movers, DEX pools, reward-token prices |
| `alerts_digest` | — | Current alerts + Telegram-ready + markdown digest |

## Run it

```bash
node agent.mjs                  # one run: digest to stdout, writes data.json / digest-latest.md / state.json
node agent.mjs --loop           # autonomous loop, every 30 min
node agent.mjs --loop --interval 5
node agent.mjs --json           # machine-readable payload only
COINGECKO_API_KEY=<key> node agent.mjs   # unlock on-chain DEX pools + higher limits

node mcp-server.mjs             # MCP server on stdio
node --test bountyedge.test.mjs # 6 tests: scoring math, alerts, live APIs, MCP round-trip

python3 -m http.server 8000     # then open http://localhost:8000/dashboard.html
```

MCP client config example:

```json
{ "mcpServers": { "bountyedge": { "command": "node", "args": ["mcp-server.mjs"], "env": { "COINGECKO_API_KEY": "<key>" } } } }
```

## Verified live (2026-12-11)

- Agent run against live APIs: 8 open bounties scored; SOL $58.22 (−4.69% 24h); top score 499.99 (UK Internships, 0 submissions), Raenest 20.96 with a real `DEADLINE_SOON` alert at 66.4h left; trending + ecosystem movers populated; second run produced no false `NEW_BOUNTY` alerts (state diff works).
- Tests: **6/6 pass** — momentum clamping, manual score check (100 SOL @ $60, +10% → 630.00), alert rules, live Superteam + CoinGecko structure, full MCP round-trip (initialize → tools/list → list_bounties → score_bounty → alerts_digest), plus a direct `market_momentum` call.
- Dashboard served over HTTP 200 with the embedded snapshot; `data.json` live alongside it.

## Honest limitations

- **The score is an estimate, not eligibility.** It does not read briefs: a region-locked or skill-mismatched listing can rank first (today's #1 is a UK internships listing with 0 submissions). Always read the brief; the explanation says so.
- **Momentum is near-neutral for stablecoin rewards** (USDC/USDG ≈ ×1.000) — by design. Momentum bites on SOL/token-denominated rewards and via ecosystem alerts.
- **Public CoinGecko tier rate-limits** (~5–15 calls/min keyless); the agent retries once on 429 and caches MCP data for 60s. A hackathon/demo key raises this substantially.
- **On-chain DEX data requires a key** (401 keyless, verified). The code path is live and activates the moment `COINGECKO_API_KEY` is set; until then the panel states the reason instead of inventing pools.
- Superteam's public listings API is undocumented and may change shape; field access is defensive (`_count?.Submission` etc.).
- Submission counts are a snapshot; scores shift as entries land — that is exactly what `SCORE_SHIFT` alerts watch.

## Roadmap

- Telegram bot delivery for the digest (format already Telegram-ready).
- Per-user watchlists + eligibility filters (region, skills, agent access) via Solana wallet sign-in.
- Historical score tracking to learn which score bands actually convert to wins.
