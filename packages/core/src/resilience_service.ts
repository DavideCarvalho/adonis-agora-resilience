import { type CursorPageResponse, cursorPage } from '@adonis-agora/filter';
import { InMemoryResilienceStore } from './breaker/in_memory_store.js';
import type { ResilienceStore } from './breaker/store.js';
import type { CircuitSnapshot, CircuitStatus } from './breaker/types.js';
import type { ResilienceConfig } from './define_config.js';
import { describePolicy } from './describe.js';
import {
  combineSinks,
  currentPolicy,
  type EventSink,
  type KeyObservation,
  noopSink,
  type PolicyAmbient,
  type ResilienceEvent,
  runInPolicy,
  withAmbient,
} from './events.js';
import { defaultSanitizeError, diagnosticsSink } from './integration/diagnostics.js';
import { type EventEmitterLike, eventEmitterSink } from './integration/event_emitter.js';
import { bucketCapacity, tokensAt } from './limits/token_bucket.js';
import {
  type BulkheadStore,
  isBulkheadStore,
  isRateLimitStore,
  type RateLimitConfig,
  type RateLimitStore,
} from './limits/types.js';
import { type FailoverOptions, failover } from './policies/failover.js';
import type { Operation, Policy } from './policy.js';
import { KnownKeys } from './visibility/known_keys.js';
import {
  type RecentEvent,
  RecentEvents,
  type RecentEventsQuery,
} from './visibility/recent_events.js';

/** The slice of a logger the service writes audit lines to (the AdonisJS logger fits). */
export interface ResilienceLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

/** Options for {@link ResilienceService} — the runtime shape built from `config/resilience.ts`. */
export interface ResilienceServiceOptions {
  /**
   * An explicit circuit-breaker store. Takes precedence over `stores`/`defaultStore`. Defaults to an
   * in-process {@link InMemoryResilienceStore} when neither is provided.
   */
  store?: ResilienceStore;
  /**
   * Resolved named circuit-breaker stores. Built by the provider from `config.stores`
   * (a {@link import('./stores/factory.js').StoreProvider} map). Resolve one by name with
   * {@link ResilienceService.circuitStore}.
   */
  stores?: Record<string, ResilienceStore>;
  /** Name of the default store (a key of `stores`) returned by {@link ResilienceService.store}. */
  defaultStore?: string;
  /** Named, reusable policy factories resolvable by name in {@link ResilienceService.execute}. */
  policies?: Record<string, () => Policy>;
  /** Emit diagnostics events on `agora:resilience:*`. Default true. */
  emit?: boolean;
  /**
   * Also emit an `executed` event (`{ policy, ok, ms, attempts, error? }`) after every call to a
   * named policy, for call counts and error rates. Default false: it is one event per call.
   */
  executedEvents?: boolean;
  /** Mirror resilience events to an EventEmitter2-style emitter as well. */
  eventEmitter?: EventEmitterLike;
  /** Where manual circuit resets are logged. The provider passes the app logger. */
  logger?: ResilienceLogger;
  /**
   * Provider-supplied hooks used by {@link ResilienceService.reload}: re-resolve the config source
   * and rebuild the config-dependent pieces before swapping. A hand-built service has none.
   *
   * @internal
   */
  configHooks?: ResilienceConfigHooks;
}

/** The config-dependent options of a {@link ResilienceService}, rebuilt on reload. */
export type ResilienceConfigOptions = Omit<ResilienceServiceOptions, 'logger' | 'configHooks'>;

/**
 * How the provider-bound service re-resolves its config and rebuilds the config-dependent parts on
 * {@link ResilienceService.reload}.
 *
 * @internal
 */
export interface ResilienceConfigHooks {
  /**
   * No input: re-resolve the stored config source (`config/resilience.ts`, including a
   * `configProvider`) and validate the boot-only fields. With an input: validate that config.
   */
  resolve: (input?: unknown) => Promise<ResilienceConfig>;
  /** Build fresh config-dependent options for a validated config (reusing unaffected stores). */
  build: (config: ResilienceConfig) => Promise<ResilienceConfigOptions>;
  /** Commit the provider's own bookkeeping after the service swapped to `config`. */
  applied?: (config: ResilienceConfig, options: ResilienceConfigOptions) => void;
}

/** Where a circuit's state lives: shared by every process, or held by this process only. */
export type StoreScope = 'cluster' | 'process';

/** One circuit, as listed by {@link ResilienceService.circuits}. */
export interface CircuitInfo {
  key: string;
  /** The store name from config (`'(default)'` for an unnamed default store, `'(custom)'` otherwise). */
  store: string;
  /** The named policy that last used it in this process, when known. */
  policy?: string;
  status: CircuitStatus;
  failures: number;
  /** Epoch ms the cooldown ends, when open. */
  openUntil?: number;
  /**
   * When the store first wrote the circuit, ISO 8601; `null` when the store does not record it (Redis,
   * memory) or the row predates it. Always set by {@link ResilienceService.circuits}.
   */
  createdAt?: string | null;
  /** When the circuit's state last changed, ISO 8601, or `null` (see `createdAt`). */
  updatedAt?: string | null;
  /** `process` for the in-memory store: the state belongs to this process only. */
  scope: StoreScope;
  /** The breaker's `threshold`, when this process has used the circuit. */
  threshold?: number;
  /** The breaker's `cooldownMs`, when this process has used the circuit. */
  cooldownMs?: number;
}

/** One bulkhead, as listed by {@link ResilienceService.bulkheads}. */
export interface BulkheadInfo {
  key: string;
  store: string;
  policy?: string;
  /** Calls holding a slot right now. */
  active: number;
  /** The bulkhead's `limit`, when this process has used it. */
  limit?: number;
  /** How many calls may queue (per process), when known. */
  queue?: number;
  scope: StoreScope;
}

/** One rate limiter, as listed by {@link ResilienceService.rateLimiters}. */
export interface RateLimiterInfo {
  key: string;
  store: string;
  policy?: string;
  /** Whole tokens left now, when the limiter's config is known (always for an unused bucket's capacity). */
  remaining?: number;
  /** The limiter's `limit` per `intervalMs`, when this process has used it. */
  limit?: number;
  intervalMs?: number;
  burst?: number;
  /** Raw tokens stored, when the config is unknown. */
  tokens?: number;
  /**
   * When the bucket was last drawn from, ISO 8601; `null` for an unused (or expired) bucket. A bucket
   * is rewritten on every call, so it has no `createdAt`. Always set by
   * {@link ResilienceService.rateLimiters}.
   */
  updatedAt?: string | null;
  scope: StoreScope;
}

/** Filters for {@link ResilienceService.bulkheads} and {@link ResilienceService.rateLimiters}. */
export interface LimitsQuery {
  store?: string;
  prefix?: string;
  /** Page size. Default 100, at most 1000. */
  first?: number;
}

/** Filters for {@link ResilienceService.circuits}. */
export interface CircuitsQuery {
  /** Only this store (a name from config). Default: every configured store. */
  store?: string;
  status?: CircuitStatus;
  prefix?: string;
  /** Page size. Default 100, at most 1000. */
  first?: number;
}

/** One named policy, as described by {@link ResilienceService.describePolicies}. */
export interface PolicyDescription {
  name: string;
  /** One line per building block: `['timeout(2s)', 'retry(3, exp 200ms)']`; `['custom']` when unknown. */
  kinds: string[];
  /** Set when the policy factory throws while being built. */
  error?: string;
}

/** Who reset a circuit, for the audit line and the `circuit-reset` event. */
export interface ResetOptions {
  /** The store name from config. Default: the default store. */
  store?: string;
  /** Who asked: `'user:42'`, `'token:3f9a…'`, `'cli'`. */
  by?: string;
  /** Where from: `'telescope'`, `'mcp'`, `'cli'`, `'api'`. */
  via?: string;
}

const DEFAULT_STORE_LABEL = '(default)';
const CUSTOM_STORE_LABEL = '(custom)';
const STATUS_ORDER: Record<CircuitStatus, number> = { open: 0, 'half-open': 1, closed: 2 };

/**
 * The container-resolved entry point for resilience. Holds the configured store(s)
 * and event sink, runs operations through named or ad-hoc policies, and exposes
 * failover, per-circuit inspection/reset, and what this process knows about its policies.
 */
export class ResilienceService {
  #sink!: EventSink;
  #store!: ResilienceStore;
  #stores!: Record<string, ResilienceStore>;
  #policies!: Record<string, () => Policy>;
  #executedEvents!: boolean;
  #configHooks: ResilienceConfigHooks | undefined;
  #implicitStore: ResilienceStore | undefined;
  #defaultSource: 'explicit' | 'named' | 'implicit' = 'implicit';
  #reloadQueue: Promise<void> = Promise.resolve();
  private readonly logger: ResilienceLogger | undefined;
  /** @internal the keys stateful policies touched in this process. */
  readonly known = new KnownKeys(1000);
  private readonly recent = new RecentEvents(200);
  private descriptions?: PolicyDescription[];

  constructor(options: ResilienceServiceOptions = {}) {
    const { configHooks, logger, ...configOptions } = options;
    this.#configHooks = configHooks;
    this.logger = logger;
    this.#applyOptions(configOptions, true);
  }

  /** The current config-dependent event sink. */
  get sink(): EventSink {
    return this.#sink;
  }

  /** The current default circuit-breaker store. */
  get store(): ResilienceStore {
    return this.#store;
  }

  /**
   * Reload the resilience configuration in place, keeping this same {@link ResilienceService}
   * instance (the `@adonis-agora/resilience/services/main` singleton and anything holding it keep
   * working).
   *
   * - Without arguments: re-resolves the stored source — `config/resilience.ts`, including a
   *   `configProvider` that pulls values from a config server / `@adonis-agora/config`.
   * - With a config: validates and applies that config directly.
   *
   * The next config goes through the library's own `defineConfig` and checks, and the
   * config-dependent pieces are built BEFORE anything is swapped: the configured stores
   * (`config.stores`, reusing unchanged instances), `default`, an explicit `store`, `policies`,
   * `emit`, `executedEvents` and `eventEmitter`. If resolving, validating or building a store
   * throws, this rejects and the previous configuration keeps serving untouched. New calls see the
   * new config; operations already in flight keep using the objects they started with.
   *
   * Boot-time wiring in the provider is NOT changed by a reload: `telescope` (the extension
   * registration) and `devTools` (the MCP tools registration) are refused when changed; restart the
   * app to apply them. A replaced store's circuit/bulkhead/rate-limit state starts fresh (old store
   * instances have no `close()` and are dropped); an unchanged store instance is kept, so its state
   * is preserved.
   *
   * ```ts
   * import resilience from '@adonis-agora/resilience/services/main'
   * await resilience.reload()
   * ```
   */
  async reload(nextConfig?: ResilienceConfig): Promise<ResilienceConfig> {
    const run = this.#reloadQueue.then(() => this.#performReload(nextConfig));
    this.#reloadQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #performReload(nextConfig?: ResilienceConfig): Promise<ResilienceConfig> {
    const hooks = this.#configHooks;
    if (!hooks) {
      throw new Error(
        '[@adonis-agora/resilience] reload() is only available on the ResilienceService built by ResilienceProvider; construct the service through the provider (config/resilience.ts) to reload it',
      );
    }
    const config = await hooks.resolve(nextConfig);
    const options = await hooks.build(config);
    this.#applyOptions(options, false);
    hooks.applied?.(config, options);
    return config;
  }

  #applyOptions(options: ResilienceConfigOptions, initial: boolean): void {
    const nextStores = options.stores ?? {};
    const defaultStoreName = options.defaultStore;
    let nextStore: ResilienceStore;
    let nextSource: 'explicit' | 'named' | 'implicit';
    if (options.store !== undefined) {
      nextStore = options.store;
      nextSource = 'explicit';
    } else if (defaultStoreName) {
      const named = nextStores[defaultStoreName];
      if (!named) throw new Error(`Unknown resilience store "${defaultStoreName}".`);
      nextStore = named;
      nextSource = 'named';
    } else {
      nextSource = 'implicit';
      nextStore =
        !initial && this.#defaultSource === 'implicit' && this.#implicitStore
          ? this.#implicitStore
          : new InMemoryResilienceStore();
      this.#implicitStore = nextStore;
    }

    const nextPolicies = options.policies ?? {};
    const nextExecutedEvents = options.executedEvents === true;
    const base = options.emit === false ? noopSink : diagnosticsSink();
    const nextSink = combineSinks(
      (event) => this.remember(event),
      base,
      options.eventEmitter ? eventEmitterSink(options.eventEmitter) : noopSink,
    );

    if (!initial) {
      const nextAll = [...new Set([...Object.values(nextStores), nextStore])];
      for (const previous of this.allStores()) {
        if (!nextAll.includes(previous)) this.known.forgetStore(previous);
      }
    }

    this.#stores = nextStores;
    this.#store = nextStore;
    this.#defaultSource = nextSource;
    this.#policies = nextPolicies;
    this.#executedEvents = nextExecutedEvents;
    this.#sink = nextSink;
    delete this.descriptions;
  }

  /** Run `op` through a named policy or an ad-hoc {@link Policy}. */
  execute<T>(policy: string | Policy, op: Operation<T>): Promise<T> {
    if (typeof policy !== 'string') return policy.execute(op);
    const factory = this.#policies[policy];
    if (!factory) throw new Error(`Unknown resilience policy "${policy}".`);
    return this.executeNamed(policy, factory, op);
  }

  /**
   * Ordered failover across targets, wired to this service's event sink (and to your `onEvent`, if
   * any). Called inside a named policy, its events carry that policy's name.
   */
  failover<TTarget, R>(opts: FailoverOptions<TTarget, R>): Promise<R> {
    const policy = currentPolicy();
    const currentSink = this.#sink;
    const service: EventSink =
      policy === undefined ? currentSink : (event) => currentSink({ ...event, policy });
    const own = opts.onEvent;
    const onEvent: EventSink =
      own === undefined
        ? service
        : combineSinks(
            (event) => own(policy === undefined ? event : { ...event, policy }),
            service,
          );
    return failover({ ...opts, onEvent });
  }

  /**
   * Resolve a circuit-breaker store. With no argument returns the default {@link store}; with a name
   * returns the configured store under that key (throws if unknown). Useful for wiring an explicit
   * `circuitBreaker({ store: resilience.circuitStore('redis') })`.
   */
  circuitStore(name?: string): ResilienceStore {
    return name ? this.requireStore(name) : this.#store;
  }

  /** The names of the configured stores. */
  storeNames(): string[] {
    return Object.keys(this.#stores);
  }

  /** Inspect or reset a single circuit by key, on the default store (or the named one). */
  circuit(key: string, storeName?: string) {
    const store = this.circuitStore(storeName);
    return {
      snapshot: (): Promise<CircuitSnapshot> => store.snapshot(key),
      reset: async (): Promise<void> => {
        await this.resetCircuit(key, { ...(storeName ? { store: storeName } : {}), via: 'api' });
      },
    };
  }

  /**
   * Force a circuit back to closed, then emit `circuit-reset` (`{ key, store, by, via }`) and log one
   * audit line. Returns the circuit as it reads afterwards.
   */
  async resetCircuit(key: string, opts: ResetOptions = {}): Promise<CircuitInfo> {
    const store = this.circuitStore(opts.store);
    const before = await store.snapshot(key);
    await store.reset(key);
    const storeLabel = this.storeName(store);
    const event: ResilienceEvent = {
      type: 'circuit-reset',
      key,
      store: storeLabel,
      previous: before.status,
      ...(opts.by !== undefined ? { by: opts.by } : {}),
      ...(opts.via !== undefined ? { via: opts.via } : {}),
    };
    const policy = this.known.get('circuit', key, store)?.policy;
    if (policy !== undefined) event.policy = policy;
    this.#sink(event);
    this.logger?.info(
      {
        resilience: 'circuit-reset',
        key,
        store: storeLabel,
        previous: before.status,
        by: opts.by,
        via: opts.via,
      },
      `[@adonis-agora/resilience] circuit "${key}" reset (was ${before.status})`,
    );
    return this.circuitInfo(key, store);
  }

  /** One circuit with its live state. */
  async getCircuit(key: string, storeName?: string): Promise<CircuitInfo> {
    return this.circuitInfo(key, this.circuitStore(storeName));
  }

  /**
   * Every circuit this deployment knows: the keys the store lists (when it can), plus the keys this
   * process used, with their live state. Open circuits first, the first `first` of them; the stores
   * cannot seek, so `meta.hasNext` says more circuits match and there are no cursors.
   */
  async circuits(query: CircuitsQuery = {}): Promise<CursorPageResponse<CircuitInfo>> {
    const size = clampSize(query.first, 100, 1000);
    const limit = size + 1;
    const targets = query.store ? [this.requireStore(query.store)] : this.allStores();
    const keysByStore = new Map<ResilienceStore, Set<string>>();
    const add = (store: ResilienceStore, key: string) => {
      if (query.prefix !== undefined && !key.startsWith(query.prefix)) return;
      let set = keysByStore.get(store);
      if (!set) {
        set = new Set();
        keysByStore.set(store, set);
      }
      set.add(key);
    };
    for (const store of targets) {
      if (typeof store.keys === 'function') {
        const keys = await store.keys({
          ...(query.prefix !== undefined ? { prefix: query.prefix } : {}),
          limit,
        });
        for (const key of keys) add(store, key);
      }
    }
    for (const known of this.known.list('circuit')) {
      const store = known.store as ResilienceStore;
      if (!targets.includes(store)) continue;
      if (query.store && store !== targets[0]) continue;
      add(store, known.key);
    }
    const pairs = [...keysByStore].flatMap(([store, keys]) =>
      [...keys].map((key) => ({ store, key })),
    );
    const infos = await mapLimit(pairs, 16, ({ key, store }) => this.circuitInfo(key, store));
    return firstPage(
      infos
        .filter((c) => query.status === undefined || c.status === query.status)
        .sort(
          (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.key.localeCompare(b.key),
        ),
      size,
    );
  }

  /** Every bulkhead the stores hold plus the ones this process used, busiest first (one page). */
  async bulkheads(query: LimitsQuery = {}): Promise<CursorPageResponse<BulkheadInfo>> {
    const size = clampSize(query.first, 100, 1000);
    const limit = size + 1;
    const keysByStore = await this.collectKeys('bulkhead', query, limit, (store) =>
      isBulkheadStore(store) ? store.bulkheadKeys?.bind(store) : undefined,
    );
    const pairs = [...keysByStore].flatMap(([store, keys]) =>
      isBulkheadStore(store) ? [...keys].map((key) => ({ store, key })) : [],
    );
    const out = await mapLimit(pairs, 16, ({ key, store }) => this.bulkheadInfo(key, store));
    return firstPage(
      out.sort((a, b) => b.active - a.active || a.key.localeCompare(b.key)),
      size,
    );
  }

  /** One bulkhead with its live occupancy. */
  async getBulkhead(key: string, storeName?: string): Promise<BulkheadInfo> {
    const store = this.circuitStore(storeName);
    if (!isBulkheadStore(store))
      throw new Error(`The store "${this.storeName(store)}" has no bulkheads.`);
    return this.bulkheadInfo(key, store);
  }

  /** Every rate limiter the stores hold plus the ones this process used, emptiest first (one page). */
  async rateLimiters(query: LimitsQuery = {}): Promise<CursorPageResponse<RateLimiterInfo>> {
    const size = clampSize(query.first, 100, 1000);
    const limit = size + 1;
    const keysByStore = await this.collectKeys('rate-limiter', query, limit, (store) =>
      isRateLimitStore(store) ? store.rateLimitKeys?.bind(store) : undefined,
    );
    const pairs = [...keysByStore].flatMap(([store, keys]) =>
      isRateLimitStore(store) ? [...keys].map((key) => ({ store, key })) : [],
    );
    const out = await mapLimit(pairs, 16, ({ key, store }) => this.rateLimiterInfo(key, store));
    const fill = (r: RateLimiterInfo) =>
      r.remaining !== undefined && r.limit !== undefined
        ? r.remaining / (r.burst ?? r.limit)
        : Number.POSITIVE_INFINITY;
    return firstPage(
      out.sort((a, b) => fill(a) - fill(b) || a.key.localeCompare(b.key)),
      size,
    );
  }

  /** One rate limiter with its live budget. */
  async getRateLimiter(key: string, storeName?: string): Promise<RateLimiterInfo> {
    const store = this.circuitStore(storeName);
    if (!isRateLimitStore(store)) {
      throw new Error(`The store "${this.storeName(store)}" has no rate limiters.`);
    }
    return this.rateLimiterInfo(key, store);
  }

  /** The names under `policies` in config. */
  policyNames(): string[] {
    return Object.keys(this.#policies);
  }

  /**
   * What each named policy is made of. Builds each factory once (with no events and no traffic) and
   * reads the description the built-in policies carry; custom policies read `['custom']`.
   */
  describePolicies(): PolicyDescription[] {
    if (this.descriptions) return this.descriptions;
    const out: PolicyDescription[] = [];
    let failed = false;
    for (const [name, factory] of Object.entries(this.#policies)) {
      try {
        const { observe: _observe, ...context } = this.ambientFor(name, noopSink);
        const policy = withAmbient(context, factory);
        out.push({ name, kinds: describePolicy(policy) });
      } catch (err) {
        failed = true;
        out.push({ name, kinds: [], error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (!failed) this.descriptions = out;
    return out;
  }

  /**
   * The most recent resilience events in THIS process (newest first, at most 200 kept), one cursor
   * page: `first` + `after` for older events, `last` + `before` for newer ones.
   */
  recentEvents(query: RecentEventsQuery = {}): CursorPageResponse<RecentEvent> {
    return this.recent.list(query);
  }

  /** The store's name from config, `'(default)'` for an unnamed default store, else `'(custom)'`. */
  storeName(store: unknown): string {
    for (const [name, candidate] of Object.entries(this.#stores)) {
      if (candidate === store) return name;
    }
    return store === this.#store ? DEFAULT_STORE_LABEL : CUSTOM_STORE_LABEL;
  }

  /** `process` when the state lives in this process only (the in-memory store). */
  storeScope(store: unknown): StoreScope {
    return store instanceof InMemoryResilienceStore ? 'process' : 'cluster';
  }

  /** @internal The build context a named policy is built in. */
  protected ambientFor(name: string, sink: EventSink): PolicyAmbient {
    return {
      sink,
      policy: name,
      store: (storeName) => this.circuitStore(storeName),
      observe: (observation: KeyObservation) =>
        this.known.record({ ...observation, policy: name, seenAt: Date.now() }),
    };
  }

  private async executeNamed<T>(name: string, factory: () => Policy, op: Operation<T>): Promise<T> {
    let retries = 0;
    const currentSink = this.#sink;
    const sink: EventSink = (event) => {
      if (event.type === 'retry') retries += 1;
      currentSink(event.policy === undefined ? { ...event, policy: name } : event);
    };
    const policy = withAmbient(this.ambientFor(name, sink), factory);
    const run = () => runInPolicy(name, () => policy.execute(op));
    const executedEvents = this.#executedEvents;
    if (!executedEvents) return run();
    const started = performance.now();
    try {
      const result = await run();
      currentSink({
        type: 'executed',
        policy: name,
        ok: true,
        ms: elapsed(started),
        attempts: retries + 1,
      });
      return result;
    } catch (error) {
      currentSink({
        type: 'executed',
        policy: name,
        ok: false,
        ms: elapsed(started),
        attempts: retries + 1,
        error,
      });
      throw error;
    }
  }

  private async circuitInfo(key: string, store: ResilienceStore): Promise<CircuitInfo> {
    const snapshot = await store.snapshot(key);
    const known = this.known.get('circuit', key, store);
    const sameStore = known !== undefined;
    const info: CircuitInfo = {
      key,
      store: this.storeName(store),
      status: snapshot.status,
      failures: snapshot.failures,
      createdAt: isoOrNull(snapshot.createdAt),
      updatedAt: isoOrNull(snapshot.updatedAt),
      scope: this.storeScope(store),
    };
    if (snapshot.openUntil !== undefined) info.openUntil = snapshot.openUntil;
    if (sameStore && known?.policy !== undefined) info.policy = known.policy;
    const config = sameStore ? known?.config : undefined;
    if (typeof config?.threshold === 'number') info.threshold = config.threshold;
    if (typeof config?.cooldownMs === 'number') info.cooldownMs = config.cooldownMs;
    return info;
  }

  private async collectKeys(
    kind: 'bulkhead' | 'rate-limiter',
    query: LimitsQuery,
    limit: number,
    lister: (
      store: ResilienceStore,
    ) => ((q: { prefix?: string; limit: number }) => Promise<string[]>) | undefined,
  ): Promise<Map<unknown, Set<string>>> {
    const targets: unknown[] = query.store ? [this.requireStore(query.store)] : this.allStores();
    const keysByStore = new Map<unknown, Set<string>>();
    const add = (store: unknown, key: string) => {
      if (query.prefix !== undefined && !key.startsWith(query.prefix)) return;
      let set = keysByStore.get(store);
      if (!set) {
        set = new Set();
        keysByStore.set(store, set);
      }
      set.add(key);
    };
    for (const store of targets) {
      const list = lister(store as ResilienceStore);
      if (!list) continue;
      const keys = await list({
        ...(query.prefix !== undefined ? { prefix: query.prefix } : {}),
        limit,
      });
      for (const key of keys) add(store, key);
    }
    for (const known of this.known.list(kind)) {
      if (!targets.includes(known.store)) continue;
      if (query.store && known.store !== targets[0]) continue;
      add(known.store, known.key);
    }
    return keysByStore;
  }

  private async bulkheadInfo(key: string, store: BulkheadStore): Promise<BulkheadInfo> {
    const { active } = await store.bulkheadSnapshot(key);
    const known = this.known.get('bulkhead', key, store);
    const info: BulkheadInfo = {
      key,
      store: this.storeName(store),
      active,
      scope: this.storeScope(store),
    };
    if (known) {
      if (known.policy !== undefined) info.policy = known.policy;
      if (typeof known.config?.limit === 'number') info.limit = known.config.limit;
      if (typeof known.config?.queue === 'number') info.queue = known.config.queue;
    }
    return info;
  }

  private async rateLimiterInfo(key: string, store: RateLimitStore): Promise<RateLimiterInfo> {
    const snapshot = await store.rateLimitSnapshot(key);
    const known = this.known.get('rate-limiter', key, store);
    const info: RateLimiterInfo = {
      key,
      store: this.storeName(store),
      updatedAt: isoOrNull(snapshot.updatedAt),
      scope: this.storeScope(store),
    };
    const config = known?.config as RateLimitConfig | undefined;
    if (known?.policy !== undefined) info.policy = known.policy;
    if (config && typeof config.limit === 'number' && typeof config.intervalMs === 'number') {
      info.limit = config.limit;
      info.intervalMs = config.intervalMs;
      if (config.burst !== undefined) info.burst = config.burst;
      const state =
        snapshot.tokens !== undefined && snapshot.updatedAt !== undefined
          ? { tokens: snapshot.tokens, updatedAt: snapshot.updatedAt }
          : undefined;
      info.remaining = Math.floor(
        state ? tokensAt(state, config, snapshot.now ?? Date.now()) : bucketCapacity(config),
      );
    } else if (snapshot.tokens !== undefined) {
      info.tokens = snapshot.tokens;
    }
    return info;
  }

  /** Every distinct store: the named ones, then the default when it is not one of them. */
  private allStores(): ResilienceStore[] {
    const out = [...new Set(Object.values(this.#stores))];
    if (!out.includes(this.#store)) out.push(this.#store);
    return out;
  }

  private remember(event: ResilienceEvent): void {
    const kept: RecentEvent = { ...event, at: Date.now() };
    if ('error' in event) kept.error = defaultSanitizeError(event.error);
    this.recent.push(kept);
  }

  private requireStore(name: string): ResilienceStore {
    const store = this.#stores[name];
    if (!store) throw new Error(`Unknown resilience store "${name}".`);
    return store;
  }
}

/** `fn` over `items`, at most `limit` at a time, results in input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function elapsed(started: number): number {
  return Math.round((performance.now() - started) * 100) / 100;
}

/** Clamp a caller-supplied page size to `[1, max]`, `fallback` when absent or invalid. */
export function clampSize(size: number | undefined, fallback: number, max: number): number {
  if (size === undefined || !Number.isFinite(size)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(size)));
}

/**
 * The first `size` of `rows` (`size + 1` were gathered) as a cursor page with no cursors: the
 * stores list keys without a seek position, so there is no next page to point at — `hasNext` says
 * more match; narrow with `prefix` / `status` or raise `first`.
 */
function firstPage<T>(rows: T[], size: number): CursorPageResponse<T> {
  return cursorPage(rows.slice(0, size), {
    nextCursor: null,
    prevCursor: null,
    hasNext: rows.length > size,
    hasPrev: false,
  });
}

/** A store timestamp (`Date`, epoch ms, Luxon `DateTime` or a string) as ISO 8601, or `null`. */
function isoOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const raw =
    typeof value === 'object' && typeof (value as { toJSDate?: unknown }).toJSDate === 'function'
      ? (value as { toJSDate(): Date }).toJSDate()
      : value;
  const date = raw instanceof Date ? raw : new Date(raw as string | number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
