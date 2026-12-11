#!/usr/bin/env node
// BountyEdge Agent — autonomous Solana bounty hunter powered by CoinGecko data.
//
// Reads live Superteam Earn bounties, enriches each with real-time CoinGecko
// market data (reward-token price + 24h momentum, trending coins, Solana
// ecosystem momentum, and on-chain DEX pools when an API key is present),
// computes a momentum-adjusted opportunity score with a human explanation,
// and emits alerts (new bounties, deadlines <72h, momentum spikes).
//
// CoinGecko access:
//   - Public endpoints work keyless at low rate limits.
//   - Set COINGECKO_API_KEY (demo or hackathon key) to unlock the on-chain
//     DEX endpoints and higher limits. The key is sent as x-cg-demo-api-key;
//     for a Pro key set COINGECKO_KEY_TYPE=pro (x-cg-pro-api-key, pro host).
//
// Usage:
//   node agent.mjs                 # single run: fetch, score, digest, dashboard data
//   node agent.mjs --loop          # autonomous loop (default every 30 min)
//   node agent.mjs --loop --interval 5
//   node agent.mjs --json          # single run, print machine-readable JSON only

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(HERE, 'state.json');
const DATA_FILE = join(HERE, 'data.json');
const DIGEST_FILE = join(HERE, 'digest-latest.md');
const ALERTS_LOG = join(HERE, 'alerts-log.jsonl');
const DASHBOARD_FILE = join(HERE, 'dashboard.html');

const SUPERTEAM_API = 'https://superteam.fun/api/listings/?isWinnersAnnounced=false&take=100';
const CG_KEY = process.env.COINGECKO_API_KEY || '';
const CG_PRO = (process.env.COINGECKO_KEY_TYPE || '').toLowerCase() === 'pro';
const CG_BASE = CG_PRO ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';

// Superteam reward-token symbol -> CoinGecko coin id.
const TOKEN_IDS = {
  USDC: 'usd-coin',
  USDT: 'tether',
  SOL: 'solana',
  USDG: 'global-dollar',
  BONK: 'bonk',
  JUP: 'jupiter-exchange-solana',
  RAY: 'raydium',
  PYTH: 'pyth-network',
  WIF: 'dogwifcoin',
  JTO: 'jito-governance-token',
};

// ---------------------------------------------------------------------------
// HTTP helpers (with honest error reporting + one retry on 429)
// ---------------------------------------------------------------------------
async function getJSON(url, { headers = {}, label = url } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, { headers: { accept: 'application/json', ...headers } });
    if (res.status === 429 && attempt === 0) {
      await sleep(2500);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${label} -> HTTP ${res.status}${body ? `: ${body.slice(0, 160)}` : ''}`);
    }
    return res.json();
  }
  throw new Error(`${label} -> HTTP 429 (rate limited after retry)`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cgHeaders() {
  if (!CG_KEY) return {};
  return CG_PRO ? { 'x-cg-pro-api-key': CG_KEY } : { 'x-cg-demo-api-key': CG_KEY };
}

// ---------------------------------------------------------------------------
// Data sources
// ---------------------------------------------------------------------------
export async function fetchBounties() {
  const raw = await getJSON(SUPERTEAM_API, { label: 'Superteam listings' });
  const list = Array.isArray(raw) ? raw : raw.listings || [];
  return list
    .filter((b) => b.status === 'OPEN' || !b.status)
    .map((b) => ({
      id: b.id,
      title: b.title,
      slug: b.slug,
      url: `https://superteam.fun/earn/listing/${b.slug}`,
      sponsor: b.sponsor?.name || 'Unknown sponsor',
      rewardAmount: Number(b.rewardAmount) || 0,
      token: (b.token || 'USDC').toUpperCase(),
      deadline: b.deadline,
      submissions: b._count?.Submission ?? 0,
      agentAccess: b.agentAccess || 'HUMAN_ONLY',
      type: b.type || 'bounty',
    }));
}

export async function fetchTokenPrices(symbols) {
  const ids = [...new Set(symbols.map((s) => TOKEN_IDS[s]).filter(Boolean))];
  if (!ids.length) return {};
  const url = `${CG_BASE}/simple/price?ids=${ids.join(',')}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`;
  const data = await getJSON(url, { headers: cgHeaders(), label: 'CoinGecko simple/price' });
  const bySymbol = {};
  for (const [symbol, id] of Object.entries(TOKEN_IDS)) {
    if (data[id]) {
      bySymbol[symbol] = {
        coinId: id,
        usd: data[id].usd,
        change24h: data[id].usd_24h_change ?? null,
        lastUpdatedAt: data[id].last_updated_at ? new Date(data[id].last_updated_at * 1000).toISOString() : null,
      };
    }
  }
  return bySymbol;
}

export async function fetchTrending() {
  const data = await getJSON(`${CG_BASE}/search/trending`, { headers: cgHeaders(), label: 'CoinGecko search/trending' });
  return (data.coins || []).slice(0, 7).map((c) => ({
    name: c.item.name,
    symbol: c.item.symbol,
    marketCapRank: c.item.market_cap_rank,
    priceUsd: c.item.data?.price ?? null,
    change24h: c.item.data?.price_change_percentage_24h?.usd ?? null,
  }));
}

export async function fetchSolanaMomentum() {
  const url = `${CG_BASE}/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h`;
  const data = await getJSON(url, { headers: cgHeaders(), label: 'CoinGecko coins/markets (solana-ecosystem)' });
  const rows = (Array.isArray(data) ? data : []).map((c) => ({
    symbol: c.symbol.toUpperCase(),
    name: c.name,
    priceUsd: c.current_price,
    change24h: c.price_change_percentage_24h,
    volume24h: c.total_volume,
  }));
  const sol = rows.find((r) => r.symbol === 'SOL') || null;
  const movers = [...rows].filter((r) => r.change24h != null).sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h)).slice(0, 5);
  return { sol, topMovers: movers, tracked: rows.length };
}

// On-chain DEX data (GeckoTerminal via CoinGecko onchain API). Requires a key;
// degrades gracefully with an explicit note when keyless or unauthorized.
export async function fetchOnchainDex() {
  if (!CG_KEY) {
    return { available: false, reason: 'No COINGECKO_API_KEY set: on-chain DEX endpoints require an API key (verified HTTP 401 keyless). Set the hackathon key to enable trending Solana pools.' };
  }
  try {
    const url = `${CG_BASE}/onchain/networks/solana/trending_pools?include=base_token,quote_token&page=1`;
    const data = await getJSON(url, { headers: cgHeaders(), label: 'CoinGecko onchain trending_pools' });
    const pools = (data.data || []).slice(0, 5).map((p) => ({
      name: p.attributes?.name,
      priceUsd: Number(p.attributes?.base_token_price_usd) || null,
      change24h: p.attributes?.price_change_percentage?.h24 != null ? Number(p.attributes.price_change_percentage.h24) : null,
      volume24hUsd: Number(p.attributes?.volume_usd?.h24) || null,
      reserveUsd: Number(p.attributes?.reserve_in_usd) || null,
    }));
    return { available: true, pools };
  } catch (err) {
    return { available: false, reason: `On-chain DEX fetch failed: ${err.message}` };
  }
}

// ---------------------------------------------------------------------------
// Scoring: base opportunity x bounded momentum factor, with explanations.
//   baseScore        = rewardUsd / (submissions + 2)
//   momentumFactor   = clamp(1 + (change24h% / 100) * 0.5, 0.70, 1.30)
//   score            = baseScore * momentumFactor
// The +2 smoothing stops zero-submission listings from exploding; the 0.5
// weight and +/-30% clamp keep a single day's token move from dominating.
// ---------------------------------------------------------------------------
export function momentumFactor(change24h) {
  if (change24h == null || Number.isNaN(change24h)) return 1;
  return Math.min(1.3, Math.max(0.7, 1 + (change24h / 100) * 0.5));
}

export function scoreBounty(bounty, prices, now = new Date()) {
  const price = prices[bounty.token] || null;
  const priceKnown = !!price;
  const rewardUsd = priceKnown ? bounty.rewardAmount * price.usd : bounty.rewardAmount;
  const base = rewardUsd / (bounty.submissions + 2);
  const factor = momentumFactor(price?.change24h);
  const score = base * factor;

  const hoursLeft = bounty.deadline ? (new Date(bounty.deadline) - now) / 3.6e6 : null;
  const daysLeft = hoursLeft != null ? hoursLeft / 24 : null;

  const why = [];
  why.push(
    priceKnown
      ? `Reward ${fmtNum(bounty.rewardAmount)} ${bounty.token} ≈ $${fmtNum(rewardUsd)} at CoinGecko $${price.usd}.`
      : `Reward ${fmtNum(bounty.rewardAmount)} ${bounty.token}; no CoinGecko price mapped for this token, so face value is used and flagged.`
  );
  why.push(
    `Competition: ${bounty.submissions} submissions so far → base score $${fmtNum(rewardUsd)} / (${bounty.submissions}+2) = ${base.toFixed(2)}.`
  );
  if (priceKnown && price.change24h != null) {
    const dir = price.change24h >= 0 ? 'up' : 'down';
    why.push(
      `Momentum: ${bounty.token} is ${dir} ${Math.abs(price.change24h).toFixed(2)}% in 24h → factor ×${factor.toFixed(3)} (half-weighted, clamped to ±30%).`
    );
  } else {
    why.push('Momentum: no 24h change available → neutral factor ×1.000.');
  }
  if (daysLeft != null) {
    why.push(
      daysLeft < 0
        ? 'Deadline has passed; treat as closed.'
        : daysLeft < 3
          ? `Urgency: only ${hoursLeft.toFixed(1)}h left — enter now or skip.`
          : `Runway: ${daysLeft.toFixed(1)} days left to build a quality entry.`
    );
  }
  why.push(
    bounty.agentAccess === 'HUMAN_ONLY'
      ? 'Access: HUMAN_ONLY — a human must submit; the agent prepares the work.'
      : `Access: ${bounty.agentAccess} — an agent may submit via the official Agent API.`
  );

  return {
    ...bounty,
    rewardUsd: round2(rewardUsd),
    tokenPriceUsd: priceKnown ? price.usd : null,
    tokenChange24h: priceKnown ? price.change24h : null,
    priceKnown,
    baseScore: round2(base),
    momentumFactor: Number(factor.toFixed(3)),
    score: round2(score),
    hoursLeft: hoursLeft != null ? round2(hoursLeft) : null,
    explanation: why,
  };
}

const round2 = (n) => Math.round(n * 100) / 100;
const fmtNum = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

// ---------------------------------------------------------------------------
// Alerts + digest
// ---------------------------------------------------------------------------
export function buildAlerts(scored, prevState, market, now = new Date()) {
  const alerts = [];
  const seen = new Set(prevState?.seenIds || []);
  const prevScores = prevState?.scores || {};

  for (const b of scored) {
    if (prevState && !seen.has(b.id)) {
      alerts.push({ type: 'NEW_BOUNTY', at: now.toISOString(), bounty: b.title, detail: `New listing: ${fmtNum(b.rewardAmount)} ${b.token} from ${b.sponsor}, score ${b.score}. ${b.url}` });
    }
    if (b.hoursLeft != null && b.hoursLeft > 0 && b.hoursLeft < 72) {
      alerts.push({ type: 'DEADLINE_SOON', at: now.toISOString(), bounty: b.title, detail: `Deadline in ${b.hoursLeft.toFixed(1)}h (${b.deadline}). Score ${b.score}, ${b.submissions} submissions. ${b.url}` });
    }
    if (b.tokenChange24h != null && Math.abs(b.tokenChange24h) >= 5) {
      alerts.push({ type: 'MOMENTUM_SPIKE', at: now.toISOString(), bounty: b.title, detail: `${b.token} moved ${b.tokenChange24h.toFixed(2)}% in 24h; momentum factor ×${b.momentumFactor} lifts score to ${b.score}.` });
    }
    const prev = prevScores[b.id];
    if (prev != null && prev > 0 && Math.abs(b.score - prev) / prev >= 0.2) {
      alerts.push({ type: 'SCORE_SHIFT', at: now.toISOString(), bounty: b.title, detail: `Score moved ${prev} → ${b.score} since last run (submissions now ${b.submissions}).` });
    }
  }
  if (market?.sol?.change24h != null && Math.abs(market.sol.change24h) >= 5) {
    alerts.push({ type: 'ECOSYSTEM_MOMENTUM', at: now.toISOString(), bounty: null, detail: `SOL is ${market.sol.change24h.toFixed(2)}% in 24h at $${market.sol.priceUsd} — Solana-denominated rewards are repricing.` });
  }
  return alerts;
}

export function buildDigest(scored, alerts, market, onchain, now = new Date()) {
  const top = [...scored].sort((a, b) => b.score - a.score).slice(0, 5);
  const lines = [];
  lines.push(`# BountyEdge digest — ${now.toISOString()}`);
  lines.push('');
  lines.push(`Tracked ${scored.length} open Superteam Earn bounties. SOL $${market?.sol?.priceUsd ?? 'n/a'} (${pct(market?.sol?.change24h)} 24h, CoinGecko).`);
  lines.push('');
  lines.push('## Top opportunities (momentum-adjusted score)');
  for (const b of top) {
    lines.push(`- **${b.title}** — score ${b.score} (base ${b.baseScore} × ${b.momentumFactor}) · ${fmtNum(b.rewardAmount)} ${b.token} ≈ $${fmtNum(b.rewardUsd)} · ${b.submissions} subs · ${b.hoursLeft != null ? `${b.hoursLeft.toFixed(0)}h left` : 'no deadline'} · ${b.agentAccess}`);
    lines.push(`  Why: ${b.explanation.join(' ')}`);
  }
  lines.push('');
  lines.push('## Alerts');
  if (!alerts.length) lines.push('- None this run.');
  for (const a of alerts) lines.push(`- [${a.type}] ${a.detail}`);
  lines.push('');
  lines.push('## Market context (CoinGecko)');
  lines.push(`- Trending: ${(market?.trending || []).map((t) => `${t.symbol} (${pct(t.change24h)})`).join(', ') || 'unavailable'}`);
  lines.push(`- Solana ecosystem movers: ${(market?.momentum?.topMovers || []).map((m) => `${m.symbol} ${pct(m.change24h)}`).join(', ') || 'unavailable'}`);
  lines.push(
    onchain?.available
      ? `- On-chain DEX (Solana trending pools): ${onchain.pools.map((p) => `${p.name} ${pct(p.change24h)}`).join('; ')}`
      : `- On-chain DEX: unavailable — ${onchain?.reason || 'unknown'}`
  );
  lines.push('');
  lines.push('_Scores are a rough opportunity estimate (reward ÷ (submissions+2), momentum-adjusted), not financial advice. Verify eligibility in each brief before entering._');

  const telegram = [
    `🎯 BountyEdge — ${now.toISOString().slice(0, 16)}Z`,
    `SOL $${market?.sol?.priceUsd ?? 'n/a'} (${pct(market?.sol?.change24h)} 24h) · ${scored.length} bounties tracked`,
    ...top.slice(0, 3).map((b, i) => `${i + 1}. ${b.title} — score ${b.score}, $${fmtNum(b.rewardUsd)}, ${b.submissions} subs, ${b.hoursLeft != null ? `${b.hoursLeft.toFixed(0)}h left` : ''}`),
    ...(alerts.length ? ['⚠️ ' + alerts.slice(0, 3).map((a) => a.detail).join(' | ')] : ['No alerts this run.']),
  ].join('\n');

  return { markdown: lines.join('\n'), telegram };
}
const pct = (n) => (n == null ? 'n/a' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`);

// ---------------------------------------------------------------------------
// One full agent run
// ---------------------------------------------------------------------------
export async function runOnce({ writeFiles = true } = {}) {
  const now = new Date();
  const bounties = await fetchBounties();
  const symbols = [...new Set(bounties.map((b) => b.token))];
  const [prices, trending, momentum, onchain] = await Promise.all([
    fetchTokenPrices(symbols).catch((e) => { throw new Error(`CoinGecko prices failed: ${e.message}`); }),
    fetchTrending().catch(() => []),
    fetchSolanaMomentum().catch(() => ({ sol: null, topMovers: [], tracked: 0 })),
    fetchOnchainDex(),
  ]);

  const scored = bounties.map((b) => scoreBounty(b, prices, now)).sort((a, b) => b.score - a.score);

  let prevState = null;
  if (existsSync(STATE_FILE)) {
    try { prevState = JSON.parse(await readFile(STATE_FILE, 'utf8')); } catch { prevState = null; }
  }
  const market = { sol: momentum.sol, trending, momentum };
  const alerts = buildAlerts(scored, prevState, market, now);
  const digest = buildDigest(scored, alerts, market, onchain, now);

  const payload = {
    generatedAt: now.toISOString(),
    source: {
      bounties: SUPERTEAM_API,
      coingecko: CG_BASE,
      coingeckoKey: CG_KEY ? (CG_PRO ? 'pro key set' : 'demo/hackathon key set') : 'keyless public tier',
    },
    market: { sol: momentum.sol, trending, solanaMovers: momentum.topMovers, onchain },
    prices,
    bounties: scored,
    alerts,
    telegramDigest: digest.telegram,
  };

  if (writeFiles) {
    await writeFile(DATA_FILE, JSON.stringify(payload, null, 2));
    await writeFile(DIGEST_FILE, digest.markdown + '\n');
    await writeFile(STATE_FILE, JSON.stringify({ seenIds: scored.map((b) => b.id), scores: Object.fromEntries(scored.map((b) => [b.id, b.score])), lastRun: now.toISOString() }, null, 2));
    if (alerts.length) await appendFile(ALERTS_LOG, alerts.map((a) => JSON.stringify(a)).join('\n') + '\n');
    await injectDashboardSnapshot(payload);
  }
  return { payload, digest };
}

async function injectDashboardSnapshot(payload) {
  if (!existsSync(DASHBOARD_FILE)) return;
  const html = await readFile(DASHBOARD_FILE, 'utf8');
  const start = '/*SNAPSHOT_START*/';
  const end = '/*SNAPSHOT_END*/';
  const i = html.indexOf(start);
  const j = html.indexOf(end);
  if (i === -1 || j === -1) return;
  const next = html.slice(0, i + start.length) + '\nconst EMBEDDED_SNAPSHOT = ' + JSON.stringify(payload) + ';\n' + html.slice(j);
  await writeFile(DASHBOARD_FILE, next);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const loop = args.includes('--loop');
  const jsonOnly = args.includes('--json');
  const intervalMin = Number(args[args.indexOf('--interval') + 1]) || 30;

  const tick = async () => {
    const { payload, digest } = await runOnce();
    if (jsonOnly) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(digest.markdown);
      console.log('\n--- Telegram-ready digest ---\n' + digest.telegram);
      console.log(`\nWrote ${DATA_FILE}, ${DIGEST_FILE}, ${STATE_FILE}`);
    }
  };

  tick().catch((err) => { console.error('BountyEdge run failed:', err.message); process.exitCode = 1; });
  if (loop) {
    console.log(`BountyEdge loop: every ${intervalMin} min. Ctrl+C to stop.`);
    setInterval(() => tick().catch((err) => console.error('tick failed:', err.message)), intervalMin * 60_000);
  }
}
