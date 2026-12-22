# Resilience performance results (2.x aggressive track, 2026-12)

Branch: `perf/next-major` (based on `perf/1x-2026-12`). This branch keeps every 1.x improvement and adds two breaking Redis data-model changes. No changeset is required for 2.x.

Reproduce exactly as for 1.x (same script, built 2.x worktree as `--branch`, origin/master worktree as `--baseline`):

```sh
flock /tmp/perfaudit-bench.lock -c 'node bench/bench-resilience.mjs \
  --redis redis://127.0.0.1:<port> \
  --baseline /path/to/origin-master-worktree \
  --branch /path/to/perf-next-major --rounds 3'
```

## Billable Redis commands per call (real Redis 7)

| Workload | Baseline (1.x master) | 1.x branch | 2.x branch | 2.x vs baseline |
|---|---:|---:|---:|---:|
| Circuit breaker — success (closed) | 8 | 2 | 2 | -75% |
| Circuit breaker — failure (below threshold) | 7 | 5 | 5 | -29% |
| Rate limiter — consume | 6 | 4 | **3** | -50% |
| Bulkhead — acquire + release | 7 | 6 | **4** | -43% |
| Bulkhead queued waiter (holder 150 ms) | 23 | 21 | **15** | -35% |

Wall-clock (3 interleaved rounds, shared host): breaker success 3280 → 6105 ops/s (+86%), rate limiter 6633 → 8158 (+23%), bulkhead ~4345 vs 4480 (flat within noise — the win is in commands). Waiter completion 156.7 → 141.5 ms (holder holds 150 ms; the waiter now resumes ~1 ms after release).

## Breaking changes and migration notes

1. **Rate-limiter bucket is now a single Redis string, not a hash.**
   - Value format: `<tokens>,<updatedAt>,<expiresAt>` (numbers formatted with `%.17g`), written with one `SET key value PX ttl` inside the Lua script. `rateLimitSnapshot()` reads it with `GET` and parses the string.
   - Command drop: `EVAL + HMGET + HSET + PEXPIRE` (4) → `EVAL + GET + SET PX` (3).
   - Migration: drain/invalidate existing `agora:resilience:rate-limit:*` hashes on deploy (or use a new `rateLimitPrefix`). A 1.x and 2.x process sharing the same key/prefix will see `WRONGTYPE` / parse misses until old keys expire or are deleted (`DEL agora:resilience:rate-limit:*`). No public API/signature changes.

2. **Bulkhead acquire no longer trims expired leases or refreshes the key TTL on every call.**
   - `BULKHEAD_ACQUIRE_LUA` now does `ZCOUNT key (now +inf` and conditionally `ZADD` — 2 inner commands instead of 4 (`ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`). Release remains a plain `ZREM`.
   - Expired members are swept lazily with `ZREMRANGEBYSCORE` at most once per 30 s per key (client-side timer in `RedisResilienceStore`), and the sorted set disappears automatically when its last member is removed. `bulkheadSnapshot()` uses plain `ZCOUNT` when the client exposes it.
   - Observable differences: a bulkhead key no longer carries a sliding `PEXPIRE` set at every acquire, and expired lease members may remain visible in the raw sorted set for up to 30 s (never counted as active). Abandoned keys with no further traffic can retain their last <30 s of expired members until the next acquire or `resetBulkhead()`.
   - Migration: none for callers; key name/prefix and member/score layout are unchanged, so rolling back to 1.x is safe (1.x trims expired members on its next acquire).

Everything else (Lua field reads via `HMGET`, clean-circuit success fast path, in-process waiter wakeups, in-memory store trims) is inherited from `perf/1x-2026-12` and documented in `bench/results-1x.md`.
