export type CircuitStatus = 'closed' | 'open' | 'half-open';

export interface CircuitSnapshot {
  status: CircuitStatus;
  failures: number;
  openUntil?: number;
  /** When the store first wrote the circuit (SQL stores; absent on rows written before). */
  createdAt?: Date;
  /** When its state last changed (SQL stores; absent on rows written before). */
  updatedAt?: Date;
}

export interface BreakerConfig {
  threshold: number;
  cooldownMs: number;
  /** Max concurrent probes allowed in half-open. Default 1. */
  halfOpenMax?: number;
}

export interface Admission {
  allow: boolean;
  probe: boolean;
  status: CircuitStatus;
  /**
   * Internal fast-path hint: the store observed a closed circuit with no failures and no cooldown at
   * admit time, so a successful call can skip the `record()` round trip (which would be a no-op
   * write). Set by the Redis store; other stores leave it unset.
   */
  clean?: boolean;
}
