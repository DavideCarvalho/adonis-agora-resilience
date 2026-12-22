# Resilience performance results (1.x, 2026-12)

Reproduce with a real Redis 7 (`docker run -d --rm -p 127.0.0.1::6379 redis:7-alpine`), after building both roots:

```sh
flock /tmp/perfaudit-bench.lock -c 'node bench/bench-resilience.mjs \
  --redis redis://127.0.0.1:<port> \
  --baseline /path/to/origin-master-worktree \
  --branch /path/to/perf-1x-2026-12 --rounds 5'
```

Method: billable Redis commands come from `INFO commandstats` deltas (EVAL = 1 + each `redis.call`, MULTI/EXEC counted, PING/INFO/CONFIG/QUIT/AUTH/HELLO/SELECT/COMMAND free — the Upstash model). Wall-clock rounds are interleaved baseline/branch with alternating order, 5 rounds, median [min–max]. The machine is shared, so wall-clock ranges are wide; command counts are deterministic.

## Billable Redis commands per call (real Redis 7)

| Workload | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Circuit breaker — success (closed) | 8 | 2 | -75.0% |
| Circuit breaker — failure (below threshold) | 7 | 5 | -28.6% |
| Rate limiter — consume | 6 | 4 | -33.3% |
| Bulkhead — acquire + release | 7 | 6 | -14.3% |
| Bulkhead queued waiter (holder 150 ms) | 23 | 21 | -8.7% |

Breakdown: baseline breaker success = 2×EVAL + 6×HGET; branch = 2×EVAL + 2×HMGET and skips the no-op `record()` on a clean closed circuit (1×EVAL + 1×HMGET). Failure path reads one `HMGET` instead of `HGET`s. Rate limiter reads one `HMGET` instead of 3 `HGET`s. Bulkhead release is a plain `ZREM` (no Lua) instead of an `EVAL` + `ZREM`.

## Queued bulkhead waiter latency

| Metric | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Waiter completion from waiter start (ms, holder holds 150 ms) | 154.8 [153.7–159.6] | 145.6 [141.7–158.3] | -5.9% |

The Redis store now exposes `onBulkheadRelease` for in-process waiters, so a waiter wakes as soon as the slot is released instead of waiting up to `pollMs` (50 ms default).

## Wall-clock throughput — Redis (ops/s, higher is better)

| Workload | Baseline median [min–max] | Branch median [min–max] | Delta |
|---|---:|---:|---:|
| Breaker success | 3278.5 [2139–5814.5] | 4451.8 [1075.6–7683.4] | +35.8% |
| Breaker failure | 3784 [1267.5–7572.1] | 3967.3 [2882.4–5029] | +4.8% |
| Rate limiter | 4109.4 [2979.2–8348.3] | 6482.1 [1001.4–7237.8] | +57.7% |
| Bulkhead | 2423.7 [1858.9–5432.7] | 2701.3 [1801.4–5711.8] | +11.5% |

## Wall-clock throughput — in-memory store (ops/s, higher is better)

| Workload | Baseline median [min–max] | Branch median [min–max] | Delta |
|---|---:|---:|---:|
| Breaker success | 950689 [255124–1266355] | 1300151 [681540–1481367] | +36.8% |
| Rate limiter | 1262159 [770312–2064979] | 1300156 [469280–2071556] | +3.0% |
| Bulkhead | 936888 [419066–1106182] | 872805 [695619–1168440] | -6.8% |

The in-memory store no longer does LRU delete+reinsert map churn when `maxEntries` is unset, and uses a counter lease id instead of `randomUUID()` per bulkhead acquire. Rate-limiter throughput is unchanged (noise).

## Per-optimization notes

- `stores/redis_lua.ts`: `ADMIT_LUA`, `RECORD_LUA` and `RATE_LIMIT_LUA` read all hash fields with one `HMGET` (a `str()` helper normalises ioredis-mock's non-string nulls); semantics and return values unchanged, `ADMIT_LUA` appends a 4th `clean` flag.
- `stores/redis.ts`: bulkhead release calls plain `ZREM` when the client has it (falls back to the Lua script); adds optional `onBulkheadRelease` listeners for in-process waiters; `admit()` forwards the `clean` hint as an additive optional `Admission.clean`.
- `policies/circuit_breaker.ts`: skips `record()` on success only when the store reports `clean` (closed, failures 0, no cooldown — where `record()` was a no-op write anyway).
- `breaker/in_memory_store.ts`: skips LRU map churn when unbounded; counter lease ids.

