# `@adonis-agora/resilience`

[![npm version](https://img.shields.io/npm/v/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience) [![npm downloads](https://img.shields.io/npm/dm/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience) [![CI](https://github.com/DavideCarvalho/adonis-agora-resilience/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DavideCarvalho/adonis-agora-resilience/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/@adonis-agora/resilience)](https://www.npmjs.com/package/@adonis-agora/resilience)

> Resilience policies for **AdonisJS** — timeout, retry, circuit breaker, and
> ordered failover — with pluggable circuit stores. Part of the
> [Agora](https://github.com/DavideCarvalho) ecosystem.

## Install

```sh
npm i @adonis-agora/resilience
node ace configure @adonis-agora/resilience
```

## Use

Compose policies as plain functions, or register named ones in `config/resilience.ts`:

```ts
import { wrap, timeout, retry, exponential, circuitBreaker } from '@adonis-agora/resilience'

const policy = wrap(
  timeout(2000),
  retry({ attempts: 3, backoff: exponential(100) }),
  circuitBreaker({ key: 'payments', threshold: 5, cooldownMs: 30_000 }),
)
const result = await policy.execute(() => chargeCard())
```

Or register named policies in `config/resilience.ts` and reach them through the
singleton service — inject it into a service that wraps an outbound call:

```ts
// app/services/payment_gateway_service.ts
import resilience from '@adonis-agora/resilience/services/main'
import type Order from '#models/order'

export default class PaymentGatewayService {
  charge(order: Order) {
    // the named `payments` policy wraps the call to the gateway
    return resilience.execute('payments', ({ signal }) =>
      fetch('https://api.stripe.com/v1/charges', {
        method: 'POST',
        body: JSON.stringify({ amount: order.total }),
        signal,
      }).then((res) => res.json()),
    )
  }
}
```

A controller injects that service, and an open circuit becomes a real `503`:

```ts
// app/controllers/payments_controller.ts
import { inject } from '@adonisjs/core'
import { HttpContext } from '@adonisjs/core/http'
import { BrokenCircuitError } from '@adonis-agora/resilience'
import PaymentGatewayService from '#services/payment_gateway_service'

@inject()
export default class PaymentsController {
  constructor(private payments: PaymentGatewayService) {}

  async store({ request, response }: HttpContext) {
    try {
      return response.ok(await this.payments.charge(request.body()))
    } catch (error) {
      if (error instanceof BrokenCircuitError) {
        return response.serviceUnavailable({ message: 'Payments are temporarily unavailable' })
      }
      throw error
    }
  }
}
```

The same singleton also runs an ordered `failover({ targets, run })` and inspects
a circuit via `resilience.circuit('payments').snapshot()`.

Events publish on `agora:resilience:*` via `@adonis-agora/diagnostics` when installed
(read structurally through a global slot — no hard dependency), so a Telescope
watcher records every circuit open / failover / retry with `traceId` correlation.
Per-tenant circuit keys read the tenant from `@adonis-agora/context` when present.

## Live config reload (no redeploy)

`config/resilience.ts` can stay a plain `defineConfig({...})` object, or export a `configProvider`
from `@adonisjs/core` so its values come from a config server / `@adonis-agora/config` and are
resolved again on every reload:

```ts
// config/resilience.ts
import { configProvider } from '@adonisjs/core'
import { defineConfig, stores } from '@adonis-agora/resilience'

export default configProvider.create(async () =>
  defineConfig({
    default: 'memory',
    stores: {
      memory: stores.memory(),
    },
    policies: {
      payments: () =>
        circuitBreaker({ key: 'payments', threshold: 5, cooldownMs: 30_000 }),
    },
  }),
)
```

The `services/main` singleton exposes `resilience.reload(nextConfig?)`. Without arguments it
re-resolves the stored source (a `configProvider` runs again, a plain config object is re-read),
runs `defineConfig` and the library's checks, builds the next stores before swapping atomically,
and keeps the same `ResilienceService` instance. With an argument it validates and applies that
config directly. If resolution, validation or a store factory throws, the promise rejects and the
previous configuration keeps serving. Reload covers the config-dependent pieces: `default`
selection, `stores` (unchanged store providers reuse the built instance, including a recreated
`stores.memory()`/`lucid()`/`redis()` with the same options, so circuit/bulkhead/rate-limit state
is preserved; changed stores are rebuilt and their old keys are dropped from listings), an explicit
`store`, `policies`, `emit`, `executedEvents` and `eventEmitter`. Recent event history is kept.

Wire the config server's change events where the app starts:

```ts
import config from '@adonis-agora/config/services/main'
import resilience from '@adonis-agora/resilience/services/main'

config.onChange('resilience.*', () => {
  void resilience.reload().catch((error) => {
    logger.warn({ err: error }, 'invalid resilience config; keeping the previous one')
  })
})
```

Caveats: `telescope` (its extension registration) and `devTools` (the MCP tools registration) are
boot-only wiring — changing them on reload is refused with a restart-required error and the
previous config stays active. A replaced store's existing circuit/bulkhead/rate-limit state is not
migrated to the new instance (stores have no `close()`; old instances are dropped once in-flight
calls finish on the objects they started with). New named-policy calls see the new config
immediately. A service constructed by hand (not through the provider) has no config source and
`reload()` throws a clear error.

## Circuit stores

The circuit store is selected in `config/resilience.ts` with the `stores` factory.
All three ship in this package; the Lucid/Redis drivers lazily import their peer
dependency only when selected, so installing one stays optional.

```ts
import { defineConfig, stores } from '@adonis-agora/resilience'

export default defineConfig({
  default: 'memory',
  stores: {
    memory: stores.memory(),                      // in-process (default)
    lucid: stores.lucid({ connection: 'pg' }),    // SQL via @adonisjs/lucid
    redis: stores.redis({ connection: 'main' }),  // @adonisjs/redis + ioredis
  },
})
```

- **memory** (default): in-process, single process — no peer dependency.
- **lucid**: SQL via `@adonisjs/lucid` (Postgres / MySQL / SQLite); table
  auto-created, or run `CIRCUITS_DDL` from a migration.
- **redis**: distributed via `@adonisjs/redis` / `ioredis`; atomic Lua, no schema.

Bring your own engine by implementing `SqlDriver` over the exported
`SqlResilienceStore`, or the four `ResilienceStore` methods directly.

## Sponsors

Every Agora library is MIT and stays free. The work is funded by partners and
sponsors — [become one](https://davidecarvalho.github.io/agora/partners).

## License

MIT © Davi Carvalho
