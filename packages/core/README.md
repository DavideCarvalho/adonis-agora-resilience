# `@adonis-agora/resilience`

[![npm version](https://img.shields.io/npm/v/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience) [![npm downloads](https://img.shields.io/npm/dm/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience) [![CI](https://github.com/DavideCarvalho/adonis-agora-resilience/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DavideCarvalho/adonis-agora-resilience/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience)

Resilience policies for AdonisJS — timeout, retry, circuit breaker, ordered
failover — with pluggable circuit stores. Part of the Agora ecosystem.

```sh
npm i @adonis-agora/resilience
node ace configure @adonis-agora/resilience
```

```ts
import { wrap, timeout, retry, circuitBreaker } from '@adonis-agora/resilience'
const policy = wrap(timeout(2000), retry({ attempts: 3 }))
await policy.execute(() => doWork())
```

See the [repository README](https://github.com/DavideCarvalho/adonis-resilience).

## Live config reload

`config/resilience.ts` may stay a plain `defineConfig({...})` object or export a `configProvider`
from `@adonisjs/core`:

```ts
import { configProvider } from '@adonisjs/core'
import { defineConfig, stores } from '@adonis-agora/resilience'

export default configProvider.create(async () =>
  defineConfig({
    default: 'memory',
    stores: { memory: stores.memory() },
  }),
)
```

`resilience.reload()` from `@adonis-agora/resilience/services/main` re-resolves that source,
validates and rebuilds the config-dependent pieces, then swaps them in place on the same
`ResilienceService` instance; `resilience.reload(nextConfig)` applies a config directly. An invalid
config or failing store factory throws and the previous config keeps serving.

```ts
import config from '@adonis-agora/config/services/main'
import resilience from '@adonis-agora/resilience/services/main'

config.onChange('resilience.*', () => {
  void resilience.reload().catch((error) => {
    logger.warn({ err: error }, 'invalid resilience config; keeping the previous one')
  })
})
```

Reload covers `default`, `stores` (unchanged providers reuse the built store, preserving circuit
state; changed stores are rebuilt), `store`, `policies`, `emit`, `executedEvents` and
`eventEmitter`. Boot-only `telescope` and `devTools` changes are rejected with a restart-required
error. Replaced stores start fresh — their old state is not migrated.

## License

MIT © Davi Carvalho
