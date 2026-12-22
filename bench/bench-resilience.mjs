#!/usr/bin/env node
/**
 * Reproducible benchmark for adonis-resilience.
 *
 * Measures, against a real Redis (and in memory):
 *  - billable Redis commands per policy call (INFO commandstats deltas; EVAL counts 1 + each
 *    redis.call inside the script, MULTI/EXEC count, PING/INFO/CONFIG/QUIT/AUTH/HELLO/SELECT/
 *    COMMAND are free — the Upstash billing model);
 *  - wall-clock throughput of each policy against Redis and in memory (interleaved rounds);
 *  - a queued bulkhead waiter's latency and Redis commands when a slot is released.
 *
 * Usage (from the branch worktree, after building both roots):
 *   BENCH_REDIS_URL=redis://127.0.0.1:6379 \
 *     node bench/bench-resilience.mjs --baseline /path/to/baseline --branch /path/to/branch
 * Run under `flock /tmp/perfaudit-bench.lock -c '...'` for clean wall-clock numbers.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(path.join(process.cwd(), 'packages/core/package.json'));
const { Redis } = require('ioredis');

const FREE = new Set([
  'ping',
  'info',
  'config',
  'quit',
  'auth',
  'hello',
  'select',
  'command',
  'client',
]);

function parseStats(info) {
  const out = {};
  for (const line of info.split('\n')) {
    const m = /^cmdstat_([^:]+):calls=(\d+)/.exec(line.trim());
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

function billable(stats) {
  let total = 0;
  for (const [cmd, calls] of Object.entries(stats))
    if (!FREE.has(cmd.split('|')[0])) total += calls;
  return total;
}

async function loadLib(root) {
  return import(pathToFileURL(path.join(root, 'packages/core/dist/src/index.js')).href);
}

function cliArg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const redisUrl = cliArg('--redis', 'redis://127.0.0.1:6379');

async function countCommands(redis, fn, iterations) {
  await redis.flushall();
  await redis.config('RESETSTAT');
  await fn();
  const info = await redis.info('commandstats');
  const stats = parseStats(info);
  return {
    total: billable(stats),
    perOp: Number((billable(stats) / iterations).toFixed(2)),
    commands: Object.fromEntries(
      Object.entries(stats)
        .filter(([cmd]) => !FREE.has(cmd.split('|')[0]))
        .sort((a, b) => b[1] - a[1]),
    ),
  };
}

async function timeIt(fn, iterations) {
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) await fn(i);
  const ns = Number(process.hrtime.bigint() - start);
  return (iterations / ns) * 1e9;
}

async function runChild(root) {
  const lib = await loadLib(root);
  const { circuitBreaker, rateLimiter, bulkhead, redisResilienceStore, InMemoryResilienceStore } =
    lib;
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  const store = redisResilienceStore(redis);
  const ok = async () => 'ok';
  const boom = async () => {
    throw new Error('boom');
  };

  // ── deterministic Redis command counts ───────────────────────────────────────────────────────
  const cb = circuitBreaker({ key: 'cb-ok', store, threshold: 5, cooldownMs: 1000 });
  const cbFail = circuitBreaker({ key: 'cb-fail', store, threshold: 100_000, cooldownMs: 1000 });
  const rl = rateLimiter({
    key: 'rl',
    store,
    limit: 1_000_000,
    intervalMs: 1000,
    burst: 1_000_000,
  });
  const bh = bulkhead({ key: 'bh', store, limit: 1000, leaseMs: 60_000 });

  const counts = {
    breakerSuccess: await countCommands(
      redis,
      async () => {
        for (let i = 0; i < 200; i++) await cb.execute(ok);
      },
      200,
    ),
    breakerFailure: await countCommands(
      redis,
      async () => {
        for (let i = 0; i < 100; i++) await cbFail.execute(boom).catch(() => {});
      },
      100,
    ),
    rateLimiter: await countCommands(
      redis,
      async () => {
        for (let i = 0; i < 200; i++) await rl.execute(ok);
      },
      200,
    ),
    bulkhead: await countCommands(
      redis,
      async () => {
        for (let i = 0; i < 200; i++) await bh.execute(ok);
      },
      200,
    ),
  };

  // ── queued bulkhead waiter: holder holds 150 ms, waiter queued behind it ─────────────────────
  const queueResults = [];
  for (let round = 0; round < 5; round++) {
    await redis.flushall();
    const key = `bhq-${round}`;
    const policy = bulkhead({
      key,
      store,
      limit: 1,
      queue: 1,
      queueTimeoutMs: 5000,
      pollMs: 50,
      leaseMs: 60_000,
    });
    await redis.config('RESETSTAT');
    let waiterWait = 0;
    const holder = policy.execute(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await new Promise((r) => setTimeout(r, 10));
    const t0 = process.hrtime.bigint();
    const waiter = policy.execute(async () => {
      waiterWait = Number(process.hrtime.bigint() - t0) / 1e6;
    });
    await Promise.all([holder, waiter]);
    const stats = parseStats(await redis.info('commandstats'));
    queueResults.push({ waiterWaitMs: Number(waiterWait.toFixed(1)), commands: billable(stats) });
  }

  // ── wall-clock throughput: Redis ─────────────────────────────────────────────────────────────
  const N_REDIS = 1000;
  const redisOps = {};
  for (const [name, policy] of [
    ['breakerSuccess', cb],
    ['rateLimiter', rl],
    ['bulkhead', bh],
  ]) {
    await redis.flushall();
    await policy.execute(ok);
    redisOps[name] = Number((await timeIt(() => policy.execute(ok), N_REDIS)).toFixed(1));
  }
  // Redis failure path
  await redis.flushall();
  redisOps.breakerFailure = Number(
    (await timeIt(() => cbFail.execute(boom).catch(() => {}), N_REDIS)).toFixed(1),
  );

  // ── wall-clock throughput: in memory ─────────────────────────────────────────────────────────
  const mem = new InMemoryResilienceStore();
  const mcb = circuitBreaker({ key: 'mcb', store: mem, threshold: 5, cooldownMs: 1000 });
  const mrl = rateLimiter({
    key: 'mrl',
    store: mem,
    limit: 1_000_000,
    intervalMs: 1000,
    burst: 1_000_000,
  });
  const mbh = bulkhead({ key: 'mbh', store: mem, limit: 1000, leaseMs: 60_000 });
  const N_MEM = 200_000;
  const memOps = {
    breakerSuccess: Number((await timeIt(() => mcb.execute(ok), N_MEM)).toFixed(0)),
    rateLimiter: Number((await timeIt(() => mrl.execute(ok), N_MEM)).toFixed(0)),
    bulkhead: Number((await timeIt(() => mbh.execute(ok), N_MEM)).toFixed(0)),
  };

  await redis.quit();
  return { root, counts, queueResults, redisOps, memOps };
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function aggregate(rounds, pick) {
  const values = rounds.map(pick);
  return {
    median: Number(median(values).toFixed(2)),
    min: Number(Math.min(...values).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--child')) {
    const result = await runChild(arg('--root'));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const baseline = arg('--baseline');
  const branch = arg('--branch');
  if (!baseline || !branch) {
    console.error('usage: node bench/bench-resilience.mjs --baseline <root> --branch <root>');
    process.exit(1);
  }
  const self = fileURLToPath(import.meta.url);
  const rounds = Number(arg('--rounds') ?? 5);
  const results = { baseline: [], branch: [] };
  const run = (root) => {
    const out = execFileSync(
      process.execPath,
      [self, '--child', '--root', root, '--redis', redisUrl],
      { encoding: 'utf8' },
    );
    return JSON.parse(out.trim().split('\n').at(-1));
  };
  // Warmup both once, then interleave with alternating order.
  run(baseline);
  run(branch);
  for (let r = 0; r < rounds; r++) {
    if (r % 2 === 0) {
      results.baseline.push(run(baseline));
      results.branch.push(run(branch));
    } else {
      results.branch.push(run(branch));
      results.baseline.push(run(baseline));
    }
  }
  const summary = { rounds, baseline: {}, branch: {} };
  for (const side of ['baseline', 'branch']) {
    const rs = results[side];
    const last = rs[rs.length - 1];
    summary[side] = {
      counts: last.counts,
      queue: {
        waiterWaitMs: aggregate(rs, (r) => r.queueResults[2].waiterWaitMs),
        commands: aggregate(rs, (r) => r.queueResults[2].commands),
      },
      redisOps: Object.fromEntries(
        Object.keys(last.redisOps).map((k) => [k, aggregate(rs, (r) => r.redisOps[k])]),
      ),
      memOps: Object.fromEntries(
        Object.keys(last.memOps).map((k) => [k, aggregate(rs, (r) => r.memOps[k])]),
      ),
    };
  }
  console.log(JSON.stringify(summary, null, 2));
}

await main();
