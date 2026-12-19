import { configProvider } from '@adonisjs/core';
import type { ApplicationService } from '@adonisjs/core/types';
import type { ResilienceStore } from '../src/breaker/store.js';
import { defineConfig, type ResilienceConfig } from '../src/define_config.js';
import { registerDevTools } from '../src/dev_tools/tools.js';
import { registerDoctorChecks } from '../src/doctor/agora_doctor.js';
import { resilienceDoctorChecks } from '../src/doctor/checks.js';
import { type ResilienceConfigOptions, ResilienceService } from '../src/resilience_service.js';
import { sameStoreProvider } from '../src/stores/factory.js';
import { describeConfiguredStores } from '../src/stores/stack.js';
import { resilienceTelescopeExtension } from '../src/telescope/extension.js';
import { type ExtensionsContainer, registerTelescopeExtension } from '../src/telescope/register.js';

/** Whether a raw config export is a `configProvider.create(...)` object. */
function isConfigProvider(raw: unknown): boolean {
  return (
    !!raw &&
    typeof raw === 'object' &&
    (raw as { type?: unknown }).type === 'provider' &&
    typeof (raw as { resolver?: unknown }).resolver === 'function'
  );
}

/** Stable serialization for comparing the boot-only `telescope` options. */
function stableKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
    .join(',')}}`;
}

/**
 * Wires `@adonis-agora/resilience` into the AdonisJS application: binds a singleton
 * {@link ResilienceService} built from `config/resilience.ts`.
 *
 * ```ts
 * const resilience = await app.container.make(ResilienceService)
 * await resilience.execute('db', () => query())
 * ```
 *
 * The binding factory is lazy and async, so config is read on first resolve (after the config
 * phase). `config/resilience.ts` may export a plain `defineConfig(...)` object or a
 * `configProvider` from `@adonisjs/core` (`configProvider.create(async (app) => ...)`) so values
 * can come from a config server / `@adonis-agora/config`. On first resolve it builds every store
 * listed in `config.stores` (each thunk imports its peer dependency — `@adonisjs/lucid`,
 * `@adonisjs/redis` — as it is built); `config.default` then selects which of those built stores
 * is the circuit store. A peer you never list is never imported. An explicit `config.store` still
 * wins when provided.
 */
export default class ResilienceProvider {
  /** The raw `config/resilience.ts` entry captured at register time (plain object or provider). */
  #rawConfig: unknown;
  /** Pending config resolution when the entry is a configProvider. */
  #configSetup: Promise<ResilienceConfig> | undefined;
  /** The last resolved and applied config. */
  #config: ResilienceConfig | undefined;
  /** The built stores matching `#config.stores`. */
  #builtStores: Record<string, ResilienceStore> | undefined;
  /** Whether the boot-time registration (telescope extension / stack description) ran. */
  #registered = false;

  constructor(protected app: ApplicationService) {}

  register() {
    void registerDoctorChecks(this.app.container as never, resilienceDoctorChecks());
    this.#rawConfig = this.app.config.get<unknown>('resilience', {});

    this.app.container.singleton(ResilienceService, async () => {
      const config = await this.#ensureConfig();
      const prepared = await this.#prepareOptions(config);
      const logger = await this.app.container.make('logger').catch(() => undefined);
      const service = new ResilienceService({
        ...prepared.options,
        ...(logger ? { logger } : {}),
        configHooks: {
          resolve: (input) => this.#resolveForReload(input),
          build: (next) => this.#buildForReload(next),
          applied: (next, options) => this.#commitConfig(next, options.stores ?? {}),
        },
      });
      this.#commitConfig(config, prepared.stores);
      return service;
    });

    if (isConfigProvider(this.#rawConfig)) {
      this.#configSetup = this.#resolveConfig(this.#rawConfig).then((config) => {
        this.#applyRegister(config);
        return config;
      });
      // Avoid an unhandled rejection before boot()/the singleton awaits the same promise.
      void this.#configSetup.catch(() => undefined);
      return;
    }
    const config = defineConfig((this.#rawConfig ?? {}) as ResilienceConfig);
    this.#applyRegister(config);
  }

  async #ensureConfig(): Promise<ResilienceConfig> {
    if (this.#config) return this.#config;
    this.#configSetup ??= this.#resolveConfig(this.#rawConfigSource()).then((config) => {
      this.#applyRegister(config);
      return config;
    });
    return this.#configSetup;
  }

  /** The raw config source as currently exported by `config/resilience.ts`. */
  #rawConfigSource(): unknown {
    return this.app.config.get<unknown>('resilience', this.#rawConfig ?? {});
  }

  /**
   * Resolve one raw config entry: a plain `defineConfig({...})` object, or a
   * `configProvider.create(async (app) => ...)` object resolved with the app (so a config server
   * or `@adonis-agora/config` can feed it). Then run the library's own `defineConfig`.
   */
  async #resolveConfig(raw: unknown): Promise<ResilienceConfig> {
    const resolved = await configProvider.resolve<ResilienceConfig>(this.app, raw);
    const input = (isConfigProvider(raw) ? resolved : raw) as ResilienceConfig | undefined;
    return defineConfig((input ?? {}) as ResilienceConfig);
  }

  /** Boot-time wiring: telescope extension, stack description and the config identity. */
  #applyRegister(config: ResilienceConfig): void {
    if (this.#registered) return;
    this.#registered = true;
    this.#config = config;
    try {
      describeConfiguredStores(config.stores, this.app.config);
    } catch {
      // Describing is best effort; a config it cannot read describes nothing.
    }
    const telescope = config.telescope ?? true;
    if (telescope !== false) {
      registerTelescopeExtension(
        this.app.container as unknown as ExtensionsContainer,
        resilienceTelescopeExtension(telescope && typeof telescope === 'object' ? telescope : {}),
      );
    }
  }

  /** Validate the fields the library owns before building any store. */
  #validateConfig(config: ResilienceConfig): void {
    const defaultStore = config.default;
    if (defaultStore && !config.stores?.[defaultStore]) {
      throw new Error(
        `@adonis-agora/resilience: config.default is "${defaultStore}", but config.stores.${defaultStore} is not defined`,
      );
    }
    for (const [name, provider] of Object.entries(config.stores ?? {})) {
      if (typeof provider !== 'function') {
        throw new Error(
          `@adonis-agora/resilience: config.stores.${name} is not a store provider (use stores.memory() / stores.lucid() / stores.redis() in config/resilience.ts)`,
        );
      }
    }
  }

  /**
   * Build the config-dependent service options for `config`, reusing the existing built store
   * instances whose provider did not change. Does not mutate any live provider state.
   */
  async #prepareOptions(
    config: ResilienceConfig,
  ): Promise<{ options: ResilienceConfigOptions; stores: Record<string, ResilienceStore> }> {
    this.#validateConfig(config);
    const providers = config.stores ?? {};
    const built: Record<string, ResilienceStore> = {};
    const previousConfig = this.#config;
    const previousStores = this.#builtStores;
    for (const [name, provider] of Object.entries(providers)) {
      const previousProvider = previousConfig?.stores?.[name];
      const existing = previousStores?.[name];
      if (
        existing !== undefined &&
        previousProvider !== undefined &&
        sameStoreProvider(previousProvider, provider)
      ) {
        built[name] = existing;
        continue;
      }
      built[name] = await provider({ app: this.app });
    }
    const {
      default: defaultStore,
      stores: _stores,
      telescope: _telescope,
      devTools: _devTools,
      ...rest
    } = config;
    const options: ResilienceConfigOptions = {
      ...rest,
      stores: built,
      ...(defaultStore !== undefined ? { defaultStore } : {}),
    };
    return { options, stores: built };
  }

  /**
   * Boot-only wiring cannot be re-registered on a running app: changing `telescope` or
   * `devTools` throws and the previous config keeps serving.
   */
  #assertReloadable(current: ResilienceConfig, next: ResilienceConfig): void {
    const telescopeKey = (config: ResilienceConfig) => {
      const value = config.telescope ?? true;
      if (value === true) return 'true';
      if (value === false) return 'false';
      return `options:${stableKey(value)}`;
    };
    if (telescopeKey(current) !== telescopeKey(next)) {
      throw new Error(
        '[@adonis-agora/resilience] reload() cannot change `telescope` (registered at boot); restart the app',
      );
    }
    const devToolsKey = (config: ResilienceConfig) => (config.devTools === false ? 'off' : 'on');
    if (devToolsKey(current) !== devToolsKey(next)) {
      throw new Error(
        '[@adonis-agora/resilience] reload() cannot change `devTools` (registered at boot); restart the app',
      );
    }
  }

  async #resolveForReload(input?: unknown): Promise<ResilienceConfig> {
    const source = input !== undefined ? input : this.#rawConfigSource();
    const next = await this.#resolveConfig(source);
    if (this.#config) this.#assertReloadable(this.#config, next);
    return next;
  }

  async #buildForReload(config: ResilienceConfig): Promise<ResilienceConfigOptions> {
    const prepared = await this.#prepareOptions(config);
    return prepared.options;
  }

  /** Commit the provider's state after the service swapped (or finished its initial build). */
  #commitConfig(config: ResilienceConfig, stores: Record<string, ResilienceStore>): void {
    this.#config = config;
    this.#builtStores = stores;
    try {
      describeConfiguredStores(config.stores, this.app.config);
    } catch {
      // Describing is best effort; a config it cannot read describes nothing.
    }
  }

  /**
   * Live config reload without a redeploy. Same entry point as `resilience.reload(nextConfig?)`
   * from `@adonis-agora/resilience/services/main`: resolves the singleton and reloads it.
   */
  async reload(nextConfig?: unknown): Promise<ResilienceConfig> {
    const service = await this.app.container.make(ResilienceService);
    return service.reload(nextConfig as ResilienceConfig | undefined);
  }

  /**
   * Registers the resilience developer tools on the agent's dev MCP endpoint (`/mcp/agora`) when
   * `@adonis-agora/agent`'s MCP provider is installed. `devTools: false` in config/resilience.ts
   * leaves them out.
   */
  async boot() {
    const config = await this.#ensureConfig();
    if (config.devTools === false) return;
    const outcome = await registerDevTools(this.app.container as never, () =>
      this.app.container.make(ResilienceService),
    );
    if (outcome === 'unsupported' || outcome === 'failed') {
      const logger = (await this.app.container.make('logger').catch(() => undefined)) as
        | { debug(msg: string): void }
        | undefined;
      logger?.debug(
        outcome === 'unsupported'
          ? '[@adonis-agora/resilience] dev tools not registered: the installed @adonis-agora/agent cannot gate libs without a console (needs devTools.authorize support)'
          : '[@adonis-agora/resilience] dev tools could not be registered',
      );
    }
  }
}
