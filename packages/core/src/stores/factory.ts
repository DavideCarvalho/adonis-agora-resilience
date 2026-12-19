import type { ApplicationService } from '@adonisjs/core/types';
import {
  InMemoryResilienceStore,
  type InMemoryResilienceStoreOptions,
} from '../breaker/in_memory_store.js';
import type { ResilienceStore } from '../breaker/store.js';
import type { Clock } from '../clock.js';
import type { LucidDatabase, LucidResilienceStoreOptions } from './lucid.js';
import type { RedisLike, RedisResilienceStoreOptions } from './redis.js';
import { describeStore } from './stack.js';

/**
 * Runtime context a {@link StoreProvider} receives when the resilience provider builds the
 * configured circuit store at boot.
 */
export interface StoreContext {
  /** The booted application — used to resolve connections (Lucid `db`, Redis), etc. */
  app: ApplicationService;
}

/**
 * A configured circuit-breaker store: a thunk the resilience provider calls at boot to build the
 * {@link ResilienceStore}. Each provider imports its peer dependency (`@adonisjs/lucid`,
 * `@adonisjs/redis`/`ioredis`) inside the thunk, so the driver is only loaded for a store that is
 * listed in the config `stores` map — the provider builds every listed store at boot. A peer you
 * never list is never imported, keeping those packages optional.
 */
export type StoreProvider = (ctx: StoreContext) => Promise<ResilienceStore>;

const KIND = Symbol.for('@agora/resilience:store-kind');
const DESCRIPTOR = Symbol.for('@adonis-agora/resilience:store-descriptor');

/** Identity for non-plain objects/functions so recreated option objects compare structurally. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function identityOf(value: object): string {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return String(id);
}

function stableValue(value: unknown, seen: Map<object, number>): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'undefined') return 'undefined';
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return String(value);
  if (kind === 'symbol') return `sym:${String(value)}`;
  if (kind === 'function') return `fn:${identityOf(value as object)}`;
  const obj = value as object;
  if (seen.has(obj)) return `ref:${seen.get(obj)}`;
  if (Array.isArray(obj)) {
    seen.set(obj, seen.size);
    return `[${obj.map((item) => stableValue(item, seen)).join(',')}]`;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto === Object.prototype || proto === null) {
    seen.set(obj, seen.size);
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableValue(record[key], seen)}`)
      .join(',')}}`;
  }
  return `obj:${identityOf(obj)}`;
}

/** Stable fingerprint of a built-in store's config, so a reload can tell a recreated factory apart. */
function storeConfigKey(config: unknown): string {
  return stableValue(config, new Map());
}

function tagProvider<T extends StoreProvider>(provider: T, descriptor: string): T {
  Object.defineProperty(provider, DESCRIPTOR, {
    value: descriptor,
    enumerable: false,
    configurable: true,
  });
  return provider;
}

function descriptorOf(provider: unknown): string | undefined {
  if (typeof provider !== 'function') return undefined;
  const value = (provider as unknown as Record<PropertyKey, unknown>)[DESCRIPTOR];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Whether two store providers describe the same store config, so a reload can keep the built
 * instance. Reference equality for custom providers; the built-in factories also compare
 * structurally (a configProvider recreates `stores.memory()` etc. on every resolution).
 */
export function sameStoreProvider(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'function' || typeof b !== 'function') return false;
  const left = descriptorOf(a);
  return left !== undefined && left === descriptorOf(b);
}

/** The built-in kind of a configured store (`memory`, `lucid`, `redis`), or undefined for a custom one. */
export function storeProviderKind(provider: unknown): 'memory' | 'lucid' | 'redis' | undefined {
  if (typeof provider !== 'function') return undefined;
  return (provider as unknown as Record<symbol, 'memory' | 'lucid' | 'redis' | undefined>)[KIND];
}

function kind(provider: StoreProvider, value: 'memory' | 'lucid' | 'redis'): StoreProvider {
  Object.defineProperty(provider, KIND, { value, enumerable: false });
  return provider;
}

/**
 * Options for the built-in in-memory store. `maxEntries`/`ttlMs` are recommended whenever the
 * circuit `key` folds in caller-influenced input (e.g. a tenant id) — see
 * {@link InMemoryResilienceStoreOptions}.
 */
export interface MemoryStoreConfig extends InMemoryResilienceStoreOptions {
  /** Clock used for cooldown math. Defaults to the system clock. */
  clock?: Clock;
}

/**
 * Options for the Lucid (SQL) store, plus the connection to resolve. `schema` puts the tables in
 * another Postgres schema (MySQL: database) on that connection; every query names it.
 */
export interface LucidStoreConfig extends LucidResilienceStoreOptions {
  /** `@adonisjs/lucid` connection name. Defaults to the default connection. */
  connection?: string;
}

/** Options for the Redis store, plus the connection to resolve. */
export interface RedisStoreConfig extends RedisResilienceStoreOptions {
  /** `@adonisjs/redis` connection name. Defaults to the default connection. */
  connection?: string;
}

/**
 * Resolve a peer service (`redis`, `lucid.db`) from the container for a store thunk the provider
 * runs at boot. The binding is registered in the peer provider's `register()`, so it exists while
 * the resilience service is being built, including when that happens before `app.booted()`.
 */
async function resolveService<T>(ctx: StoreContext, binding: string, method: string): Promise<T> {
  const bound = await ctx.app.container.make(binding as never).catch(() => undefined);
  if (typeof (bound as Record<string, unknown> | undefined)?.[method] === 'function') {
    return bound as T;
  }
  throw new Error(
    `@adonis-agora/resilience: the store needs the '${binding}' service. Register its provider ` +
      'in adonisrc.ts before the resilience provider.',
  );
}

/**
 * The store factory namespace used in `config/resilience.ts`:
 *
 * ```ts
 * import { defineConfig, stores } from '@adonis-agora/resilience'
 *
 * export default defineConfig({
 *   default: 'memory',
 *   stores: {
 *     memory: stores.memory(),
 *     lucid: stores.lucid({ connection: 'pg', schema: 'resilience' }),
 *     redis: stores.redis({ connection: 'main' }),
 *   },
 * })
 * ```
 *
 * Each factory returns a {@link StoreProvider} — a lazy thunk. Calling it in the config file costs
 * nothing; the peer dependency is imported when the provider builds the store at boot, which it does
 * for every store listed in the `stores` map (not only the `default` one).
 */
export const stores = {
  /** In-process circuit store — single process, no peer dependency. */
  memory(config: MemoryStoreConfig = {}): StoreProvider {
    const provider = kind(async () => {
      const { clock, ...opts } = config;
      return new InMemoryResilienceStore(clock, opts);
    }, 'memory');
    return tagProvider(provider, `memory:${storeConfigKey(config)}`);
  },

  /** SQL circuit store backed by `@adonisjs/lucid` (Postgres / MySQL / SQLite). */
  lucid(config: LucidStoreConfig = {}): StoreProvider {
    const provider = kind(async (ctx) => {
      const db = await resolveService<{ connection(name: string): unknown }>(
        ctx,
        'lucid.db',
        'connection',
      );
      const { lucidResilienceStore } = await import('./lucid.js');
      const { connection, ...opts } = config;
      const client = (connection ? db.connection(connection) : db) as unknown as LucidDatabase;
      return lucidResilienceStore(client, opts);
    }, 'lucid');
    return describeStore(tagProvider(provider, `lucid:${storeConfigKey(config)}`), {
      kind: 'lucid',
      connection: config.connection,
    });
  },

  /** Distributed circuit store backed by `@adonisjs/redis` / `ioredis`. */
  redis(config: RedisStoreConfig = {}): StoreProvider {
    const provider = kind(async (ctx) => {
      const redisService = await resolveService<{ connection(name?: string): unknown }>(
        ctx,
        'redis',
        'connection',
      );
      const { redisResilienceStore } = await import('./redis.js');
      const { connection, ...opts } = config;
      const conn = connection ? redisService.connection(connection) : redisService.connection();
      // The raw ioredis client behind the AdonisJS connection satisfies RedisLike.
      const client = (conn as { ioConnection: RedisLike }).ioConnection;
      return redisResilienceStore(client, opts);
    }, 'redis');
    return describeStore(tagProvider(provider, `redis:${storeConfigKey(config)}`), {
      kind: 'redis',
      connection: config.connection,
    });
  },
};
