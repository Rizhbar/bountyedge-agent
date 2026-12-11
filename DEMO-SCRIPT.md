# BountyEdge Agent — demo video script (2–3 minutes)

Format: screen recording, English voiceover (or on-screen captions + subtitles). Show real terminal output and the live dashboard — no mock data.

## 0:00–0:20 — The problem (hook)
- Screen: Superteam Earn board, 8 open bounties.
- VO: "Eight Solana bounties are live right now. The biggest pays thirteen thousand dollars — and already has 618 submissions. The best opportunity is rarely the biggest number. BountyEdge finds it for you, with live market data."

## 0:20–0:50 — The agent runs
- Screen: terminal, run `node agent.mjs`.
- VO: "One command. The agent pulls every open bounty from Superteam's API, then enriches each one with CoinGecko: the reward token's live price, its 24-hour momentum, trending coins, and Solana ecosystem movers."
- Highlight: SOL line, trending line in the digest.

## 0:50–1:30 — The score, explained
- Screen: digest top-5 + dashboard table.
- VO: "Each bounty gets a momentum-adjusted score: reward in dollars, divided by submissions plus two, times a momentum factor from CoinGecko's 24-hour change — half-weighted, clamped, so one wild day can't hijack the ranking. And every score explains itself in plain language: the reward math, the competition, the momentum, the runway."
- Highlight: Raenest entry — "66 hours left, enter now or skip" — and the honest #1 (UK Internships, 0 submissions): "the agent even flags what the score can't know: eligibility lives in the brief."

## 1:30–2:00 — Autonomous alerts
- Screen: alerts section + Telegram digest block; terminal `--loop`.
- VO: "Run it as a loop and it watches the board for you: new bounties, deadlines under 72 hours, momentum spikes, score shifts — delivered as a digest that's already Telegram-ready."

## 2:00–2:30 — Agents talking to agents (MCP)
- Screen: MCP client (or terminal JSON-RPC) calling `score_bounty` and `market_momentum`.
- VO: "BountyEdge is also an MCP server. Any agent can ask: list the best bounties, score this one, what's the market doing, give me the alerts. Bounty intelligence becomes infrastructure other agents build on."

## 2:30–2:50 — Close
- Screen: dashboard full view.
- VO: "Zero dependencies. Live CoinGecko data. Honest scores with receipts. BountyEdge — hunt where the edge actually is."

## Recording checklist
- [ ] Fresh `node agent.mjs` run on camera (real timestamps visible).
- [ ] Dashboard open via local server, data populated.
- [ ] One MCP `tools/call` shown end-to-end.
- [ ] If the hackathon API key is active by recording time: show the on-chain DEX pools panel populated; if not, keep the honest "key required" state and say the key unlocks it — do not fake pool data.
- [ ] Subtitles on; mention the score is an estimate, not financial advice.
