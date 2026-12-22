---
"@adonis-agora/resilience": patch
---

perf: cut Redis commands per call (circuit breaker 8 → 2 on the healthy path, rate limiter 6 → 4, bulkhead 7 → 6), wake in-process bulkhead waiters immediately on release, and trim in-memory store overhead.
