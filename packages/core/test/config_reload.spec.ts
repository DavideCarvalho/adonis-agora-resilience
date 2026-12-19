import { configProvider } from '@adonisjs/core';
import { Container } from '@adonisjs/core/container';
import { IgnitorFactory } from '@adonisjs/core/factories/core/ignitor';
import { describe, expect, it, vi } from 'vitest';
import ResilienceProvider from '../providers/resilience_provider.js';
import type { ResilienceConfig } from '../src/define_config.js';
import {
  circuitBreaker,
  defineConfig,
  InMemoryResilienceStore,
  ResilienceService,
  retry,
  stores,
} from '../src/index.js';

/** Boot the provider against a fake app whose `config/resilience.ts` is `rawResilience`. */
async function bootService(rawResilience: unknown) {
  const container = new Container();
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  container.bindValue('logger', logger);
  const values: Record<string, unknown> = { resilience: rawResilience };
  const app = {
    container,
    config: {
      get(key: string, fallback?: unknown) {
        let value: unknown = values;
        for (const part of key.split('.')) {
          value = (value as Record<string, unknown> | undefined)?.[part];
        }
        return value === undefined ? fallback : value;
      },
      set(key: string, value: unknown) {
        values[key] = value;
      },
    },
    getEnvironment: () => 'console',
    inProduction: false,
    booted: vi.fn(),
  };
  const provider = new ResilienceProvider(app as never);
  provider.register();
  await provider.boot();
  const service = (await container.make(ResilienceService)) as ResilienceService;
  return { app, container, provider, service, logger };
}

describe('configProvider + reload', () => {
  it('boots from a config/resilience.ts configProvider', async () => {
    let resolutions = 0;
    const raw = configProvider.create(async () => {
      resolutions += 1;
      return defineConfig({
        default: 'memory',
        stores: { memory: stores.memory({ maxEntries: 16 }) },
        policies: { flaky: () => retry({ attempts: 2 }) },
      });
    });
    const { container, service } = await bootService(raw);

    expect(resolutions).toBe(1);
    expect(await container.make(ResilienceService)).toBe(service);
    expect(service.store).toBeInstanceOf(InMemoryResilienceStore);
    expect(service.storeNames()).toEqual(['memory']);
    expect(service.policyNames()).toEqual(['flaky']);

    let attempts = 0;
    const result = await service.execute('flaky', async () => {
      attempts += 1;
      if (attempts < 2) throw new Error('transient');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(attempts).toBe(2);
  });

  it('reload() re-resolves the source, applies new values in place and keeps unchanged stores', async () => {
    let resolutions = 0;
    let current: ResilienceConfig = defineConfig({
      default: 'primary',
      stores: {
        primary: stores.memory({ maxEntries: 5 }),
        secondary: stores.memory({ maxEntries: 5 }),
      },
      policies: { old: () => circuitBreaker({ key: 'db', threshold: 1, cooldownMs: 60_000 }) },
    });
    const raw = configProvider.create(async () => {
      resolutions += 1;
      return current;
    });
    const { service } = await bootService(raw);
    const primary = service.store;
    const secondary = service.circuitStore('secondary');
    await expect(service.execute('old', () => Promise.reject(new Error('down')))).rejects.toThrow(
      'down',
    );
    expect((await primary.snapshot('db')).status).toBe('open');

    current = defineConfig({
      default: 'secondary',
      stores: {
        primary: stores.memory({ maxEntries: 5 }),
        secondary: stores.memory({ maxEntries: 5 }),
      },
      policies: { fresh: () => retry({ attempts: 2 }) },
    });

    const applied = await service.reload();

    expect(resolutions).toBe(2);
    expect(applied.default).toBe('secondary');
    expect(service.policyNames()).toEqual(['fresh']);
    expect(service.store).toBe(secondary);
    expect(service.circuitStore('primary')).toBe(primary);
    expect((await primary.snapshot('db')).status).toBe('open');
    expect((await secondary.snapshot('db')).status).toBe('closed');
  });

  it('keeps the previous config when resolution, validation or store building fails', async () => {
    let resolutions = 0;
    let mode: 'good' | 'missing-default' | 'broken-store' = 'good';
    const raw = configProvider.create(async () => {
      resolutions += 1;
      if (mode === 'missing-default') {
        return defineConfig({
          default: 'missing',
          stores: { memory: stores.memory() },
          policies: { kept: () => retry({ attempts: 1 }) },
        });
      }
      if (mode === 'broken-store') {
        return defineConfig({
          default: 'broken',
          stores: {
            broken: async () => {
              throw new Error('store factory failed');
            },
          },
          policies: { kept: () => retry({ attempts: 1 }) },
        });
      }
      return defineConfig({
        default: 'memory',
        stores: { memory: stores.memory() },
        policies: { kept: () => retry({ attempts: 1 }) },
      });
    });
    const { service } = await bootService(raw);
    const previousStore = service.store;

    mode = 'missing-default';
    await expect(service.reload()).rejects.toThrow(/config.default is "missing"/);
    expect(service.store).toBe(previousStore);
    expect(service.storeNames()).toEqual(['memory']);
    expect(service.policyNames()).toEqual(['kept']);

    mode = 'broken-store';
    await expect(service.reload()).rejects.toThrow(/store factory failed/);
    expect(service.store).toBe(previousStore);
    expect(service.storeNames()).toEqual(['memory']);
    expect(await service.execute('kept', async () => 'still here')).toBe('still here');
    expect(resolutions).toBe(3);
  });

  it('keeps plain config objects working and accepts a config on reload(config)', async () => {
    const raw = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory() },
      policies: { old: () => retry({ attempts: 1 }) },
    });
    const { service } = await bootService(raw);

    expect(service.store).toBeInstanceOf(InMemoryResilienceStore);
    expect(service.policyNames()).toEqual(['old']);

    const applied = await service.reload(
      defineConfig({
        default: 'memory',
        stores: { memory: stores.memory({ maxEntries: 9 }) },
        policies: { direct: () => retry({ attempts: 2 }) },
      }),
    );
    expect(applied.policies).toHaveProperty('direct');
    expect(service.policyNames()).toEqual(['direct']);
    expect(service.store).toBeInstanceOf(InMemoryResilienceStore);

    raw.policies = { fromSource: () => retry({ attempts: 3 }) };
    const reapplied = await service.reload();
    expect(reapplied.policies).toHaveProperty('fromSource');
    expect(service.policyNames()).toEqual(['fromSource']);
  });

  it('provider.reload() delegates to the singleton and applies the new source', async () => {
    let current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory() },
      policies: { before: () => retry({ attempts: 1 }) },
    });
    const raw = configProvider.create(async () => current);
    const { provider, service } = await bootService(raw);

    current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory() },
      policies: { after: () => retry({ attempts: 1 }) },
    });
    const applied = await provider.reload();

    expect(applied.policies).toHaveProperty('after');
    expect(service.policyNames()).toEqual(['after']);
  });

  it('rejects invalid direct configs and keeps the previous one', async () => {
    const { service } = await bootService(
      defineConfig({
        default: 'memory',
        stores: { memory: stores.memory() },
        policies: { safe: () => retry({ attempts: 1 }) },
      }),
    );

    await expect(
      service.reload({ default: 'nope', stores: {} } as ResilienceConfig),
    ).rejects.toThrow(/config.default is "nope"/);
    expect(service.policyNames()).toEqual(['safe']);
    expect(service.storeNames()).toEqual(['memory']);
  });

  it('rebuilds changed stores, prunes old circuit listings and keeps recent events', async () => {
    let current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory({ maxEntries: 10 }) },
      policies: { breaker: () => circuitBreaker({ key: 'db', threshold: 1, cooldownMs: 60_000 }) },
    });
    const raw = configProvider.create(async () => current);
    const { service } = await bootService(raw);
    const oldStore = service.store;
    await expect(
      service.execute('breaker', () => Promise.reject(new Error('down'))),
    ).rejects.toThrow('down');
    expect((await service.circuits()).data.map((circuit) => circuit.key)).toContain('db');

    current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory({ maxEntries: 99 }) },
      policies: { breaker: () => circuitBreaker({ key: 'db', threshold: 1, cooldownMs: 60_000 }) },
    });
    await service.reload();

    expect(service.store).not.toBe(oldStore);
    expect((await service.circuits()).data.map((circuit) => circuit.key)).not.toContain('db');
    expect((await service.store.snapshot('db')).status).toBe('closed');
    expect(service.recentEvents({ type: 'circuit-opened' }).data.length).toBeGreaterThan(0);
  });

  it('refuses boot-only telescope and devTools changes while keeping the previous config', async () => {
    let current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory() },
      policies: { kept: () => retry({ attempts: 1 }) },
    });
    const raw = configProvider.create(async () => current);
    const { service } = await bootService(raw);
    const previousStore = service.store;

    current = defineConfig({
      default: 'memory',
      stores: { memory: stores.memory() },
      policies: { kept: () => retry({ attempts: 1 }) },
      telescope: false,
    });
    await expect(service.reload()).rejects.toThrow(/telescope.*restart/);
    expect(service.policyNames()).toEqual(['kept']);
    expect(service.store).toBe(previousStore);

    await expect(
      service.reload(
        defineConfig({
          default: 'memory',
          stores: { memory: stores.memory() },
          policies: { kept: () => retry({ attempts: 1 }) },
          devTools: false,
        }),
      ),
    ).rejects.toThrow(/devTools.*restart/);
    expect(service.policyNames()).toEqual(['kept']);
  });

  it('throws a clear error when reload() is called on a hand-built service', async () => {
    const service = new ResilienceService({ emit: false });
    await expect(service.reload()).rejects.toThrow(/built by ResilienceProvider/);
  });

  it('boots a real AdonisJS app whose config/resilience.ts is a configProvider and reloads it', async () => {
    let policies: ResilienceConfig['policies'] = { first: () => retry({ attempts: 1 }) };
    const resilienceConfig = configProvider.create(async () =>
      defineConfig({
        default: 'memory',
        stores: { memory: stores.memory() },
        policies,
      }),
    );
    const ignitor = new IgnitorFactory()
      .withCoreProviders()
      .withCoreConfig()
      .merge({
        config: { resilience: resilienceConfig },
        rcFileContents: {
          providers: [() => import('../providers/resilience_provider.js')],
        },
      })
      .create(new URL('./', import.meta.url));
    const app = ignitor.createApp('console');
    await app.init();
    await app.boot();
    try {
      const service = await app.container.make(ResilienceService);
      expect(service.policyNames()).toEqual(['first']);

      policies = { second: () => retry({ attempts: 2 }) };
      const applied = await service.reload();
      expect(applied.default).toBe('memory');
      expect(service.policyNames()).toEqual(['second']);
    } finally {
      await app.terminate();
    }
  });
});
