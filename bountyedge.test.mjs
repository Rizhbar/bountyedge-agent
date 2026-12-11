// BountyEdge tests — run with: node --test bountyedge.test.mjs
// Pure scoring tests are deterministic; live tests hit the real Superteam and
// CoinGecko public APIs and assert structure (values move with the market).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { scoreBounty, momentumFactor, buildAlerts, fetchBounties, fetchTokenPrices } from './agent.mjs';

const NOW = new Date('2026-12-11T04:00:00Z');

test('momentumFactor: neutral, half-weighted, clamped to ±30%', () => {
  assert.equal(momentumFactor(null), 1);
  assert.equal(momentumFactor(0), 1);
  assert.equal(momentumFactor(10), 1.05); // +10% -> x1.05
  assert.equal(momentumFactor(-10), 0.95);
  assert.equal(momentumFactor(200), 1.3); // clamped
  assert.equal(momentumFactor(-90), 0.7); // clamped
});

test('scoreBounty matches manual calculation (SOL reward, rising)', () => {
  const bounty = { id: 'x', title: 'T', slug: 't', url: 'u', sponsor: 'S', rewardAmount: 100, token: 'SOL', deadline: '2026-12-20T00:00:00Z', submissions: 8, agentAccess: 'HUMAN_ONLY' };
  const prices = { SOL: { coinId: 'solana', usd: 60, change24h: 10 } };
  const s = scoreBounty(bounty, prices, NOW);
  // rewardUsd = 100*60 = 6000; base = 6000/(8+2) = 600; factor = 1.05; score = 630
  assert.equal(s.rewardUsd, 6000);
  assert.equal(s.baseScore, 600);
  assert.equal(s.momentumFactor, 1.05);
  assert.equal(s.score, 630);
  assert.ok(s.explanation.some((l) => l.includes('6000') || l.includes('6,000')));
  assert.ok(s.explanation.some((l) => l.includes('Momentum')));
});

test('scoreBounty: stablecoin reward, falling market, unknown token flagged', () => {
  const usdc = scoreBounty(
    { id: 'y', title: 'T', slug: 't', url: 'u', sponsor: 'S', rewardAmount: 1000, token: 'USDC', deadline: '2026-12-12T00:00:00Z', submissions: 48, agentAccess: 'AGENT_ALLOWED' },
    { USDC: { coinId: 'usd-coin', usd: 1, change24h: -0.02 } }, NOW);
  assert.equal(usdc.baseScore, 20); // 1000/(48+2)
  assert.equal(usdc.score, 20); // factor ~0.9999 rounds to 20
  assert.ok(usdc.hoursLeft < 72 && usdc.hoursLeft > 0);

  const unknown = scoreBounty(
    { id: 'z', title: 'T', slug: 't', url: 'u', sponsor: 'S', rewardAmount: 500, token: 'ZZZ', deadline: null, submissions: 3, agentAccess: 'HUMAN_ONLY' },
    {}, NOW);
  assert.equal(unknown.priceKnown, false);
  assert.equal(unknown.momentumFactor, 1);
  assert.ok(unknown.explanation.some((l) => l.includes('no CoinGecko price')));
});

test('buildAlerts: deadline, momentum spike, new bounty, score shift', () => {
  const scored = [
    { id: 'a', title: 'Soon', hoursLeft: 10, deadline: '2026-12-11T14:00:00Z', score: 50, submissions: 5, token: 'SOL', tokenChange24h: 7.5, momentumFactor: 1.037, rewardAmount: 10, sponsor: 'S', url: 'u' },
    { id: 'b', title: 'Fresh', hoursLeft: 500, deadline: '2027-01-01T00:00:00Z', score: 30, submissions: 0, token: 'USDC', tokenChange24h: 0, momentumFactor: 1, rewardAmount: 100, sponsor: 'S', url: 'u' },
  ];
  const prev = { seenIds: ['a'], scores: { a: 30 } };
  const alerts = buildAlerts(scored, prev, { sol: { change24h: -6, priceUsd: 58 } }, NOW);
  const types = alerts.map((a) => a.type);
  assert.ok(types.includes('DEADLINE_SOON'));
  assert.ok(types.includes('MOMENTUM_SPIKE'));
  assert.ok(types.includes('NEW_BOUNTY')); // b not in prev seenIds
  assert.ok(types.includes('SCORE_SHIFT')); // a: 30 -> 50 = +67%
  assert.ok(types.includes('ECOSYSTEM_MOMENTUM')); // SOL -6%
});

test('live: Superteam listings + CoinGecko prices return sane structure', async () => {
  const bounties = await fetchBounties();
  assert.ok(bounties.length >= 1, 'expected at least one open bounty');
  for (const b of bounties) {
    assert.ok(b.title && b.slug && typeof b.submissions === 'number');
  }
  const prices = await fetchTokenPrices(['SOL', 'USDC']);
  assert.ok(prices.SOL.usd > 0 && typeof prices.SOL.change24h === 'number');
  assert.ok(Math.abs(prices.USDC.usd - 1) < 0.05, 'USDC should trade near $1');
});

test('MCP server: initialize, tools/list, tools/call score_bounty + alerts_digest', async () => {
  const proc = spawn('node', ['mcp-server.mjs'], { cwd: new URL('.', import.meta.url).pathname });
  const pending = new Map();
  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 60_000);
  });
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'bountyedge');
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const list = await rpc(2, 'tools/list', {});
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['alerts_digest', 'list_bounties', 'market_momentum', 'score_bounty']);

    const listed = await rpc(3, 'tools/call', { name: 'list_bounties', arguments: { limit: 3 } });
    const listedData = JSON.parse(listed.result.content[0].text);
    assert.ok(listedData.bounties.length >= 1 && listedData.bounties[0].score >= listedData.bounties.at(-1).score);

    const slug = listedData.bounties[0].url.split('/').at(-1);
    const scored = await rpc(4, 'tools/call', { name: 'score_bounty', arguments: { query: slug } });
    const scoredData = JSON.parse(scored.result.content[0].text);
    assert.ok(scoredData.score > 0 && scoredData.explanation.length >= 3);

    const digest = await rpc(5, 'tools/call', { name: 'alerts_digest', arguments: {} });
    const digestData = JSON.parse(digest.result.content[0].text);
    assert.ok(typeof digestData.telegramDigest === 'string' && digestData.telegramDigest.includes('BountyEdge'));
  } finally {
    proc.kill();
  }
});
