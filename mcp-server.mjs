#!/usr/bin/env node
// BountyEdge MCP server — stdio JSON-RPC 2.0 (newline-delimited), zero dependencies.
// Exposes live Superteam Earn bounty intelligence enriched with CoinGecko data
// to any MCP-capable agent.
//
// Tools:
//   list_bounties   { limit?, agentAccess? }      -> scored live bounties
//   score_bounty    { query }                     -> one bounty's score + explanation
//   market_momentum {}                            -> SOL price, trending, ecosystem movers, DEX pools
//   alerts_digest   {}                            -> alerts + Telegram-ready digest
//
// Run: node mcp-server.mjs   (speak JSON-RPC on stdin/stdout; logs go to stderr)

import { createInterface } from 'node:readline';
import { runOnce } from './agent.mjs';

const CACHE_MS = 60_000;
let cache = null;
let cacheAt = 0;

async function getData() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  const { payload, digest } = await runOnce({ writeFiles: true });
  cache = { payload, digest };
  cacheAt = Date.now();
  return cache;
}

const TOOLS = [
  {
    name: 'list_bounties',
    description: 'List live Superteam Earn bounties enriched with CoinGecko reward-token prices and momentum-adjusted opportunity scores, best first.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max bounties to return (default 10)' },
        agentAccess: { type: 'string', description: 'Optional filter: HUMAN_ONLY, AGENT_ALLOWED, or AGENT_ONLY' },
      },
    },
  },
  {
    name: 'score_bounty',
    description: 'Score one bounty by slug, id, or title substring. Returns the score breakdown and a human explanation of why it scored that way.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Bounty slug, id, or part of its title' } },
      required: ['query'],
    },
  },
  {
    name: 'market_momentum',
    description: 'CoinGecko market context: SOL price and 24h change, trending coins, top Solana-ecosystem movers, and on-chain Solana DEX trending pools when an API key is configured.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'alerts_digest',
    description: 'Current alerts (new bounties, deadlines under 72h, momentum spikes, score shifts) plus a Telegram-ready digest text.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args = {}) {
  const { payload, digest } = await getData();
  switch (name) {
    case 'list_bounties': {
      const limit = Number(args.limit) || 10;
      let rows = payload.bounties;
      if (args.agentAccess) rows = rows.filter((b) => b.agentAccess === args.agentAccess);
      return {
        generatedAt: payload.generatedAt,
        count: rows.length,
        bounties: rows.slice(0, limit).map((b) => ({
          title: b.title, sponsor: b.sponsor, url: b.url,
          reward: `${b.rewardAmount} ${b.token}`, rewardUsd: b.rewardUsd,
          tokenPriceUsd: b.tokenPriceUsd, tokenChange24h: b.tokenChange24h,
          submissions: b.submissions, hoursLeft: b.hoursLeft, agentAccess: b.agentAccess,
          baseScore: b.baseScore, momentumFactor: b.momentumFactor, score: b.score,
        })),
      };
    }
    case 'score_bounty': {
      const q = String(args.query || '').toLowerCase();
      const hit = payload.bounties.find((b) => b.slug === q || b.id === q || b.title.toLowerCase().includes(q));
      if (!hit) return { error: `No live bounty matches "${args.query}". Try list_bounties to see current slugs.` };
      return {
        title: hit.title, url: hit.url, sponsor: hit.sponsor,
        reward: `${hit.rewardAmount} ${hit.token}`, rewardUsd: hit.rewardUsd,
        submissions: hit.submissions, hoursLeft: hit.hoursLeft, agentAccess: hit.agentAccess,
        baseScore: hit.baseScore, momentumFactor: hit.momentumFactor, score: hit.score,
        formula: 'score = (rewardUsd / (submissions + 2)) × clamp(1 + change24h% × 0.5, 0.70, 1.30)',
        explanation: hit.explanation,
      };
    }
    case 'market_momentum':
      return {
        generatedAt: payload.generatedAt,
        sol: payload.market.sol,
        trending: payload.market.trending,
        solanaMovers: payload.market.solanaMovers,
        onchainDex: payload.market.onchain,
        rewardTokenPrices: payload.prices,
      };
    case 'alerts_digest':
      return { generatedAt: payload.generatedAt, alerts: payload.alerts, telegramDigest: digest.telegram, markdownDigest: digest.markdown };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'bountyedge', version: '1.0.0' },
        });
      case 'notifications/initialized':
        return; // notification: no reply
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const result = await callTool(params?.name, params?.arguments || {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false });
      }
      default:
        if (id != null) return fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id != null) return fail(-32000, err.message);
    console.error('notification handler error:', err.message);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { console.error('bad JSON line ignored'); return; }
  handle(msg);
});
console.error('BountyEdge MCP server ready on stdio.');
