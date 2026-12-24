import { performance } from "node:perf_hooks";

export interface KubernetesRateLimiterOptions {
  /** Requests per second. Zero stands for the default of Kubernetes clients, and a negative number for no limit. */
  readonly qps?: number;
  /** How many requests may go out at once before the limit counts. */
  readonly burstLimit?: number;
}

interface Waiter {
  readonly start: () => void;
}

const defaultQps = 5;
const defaultBurstLimit = 100;
const defaultClientBurstLimit = 10;
const maxTimerDelayMs = 2_147_483_647;

/** Spreads the requests of one client over time, in the order in which they come. */
export class KubernetesRequestRateLimiter {
  private readonly qps: number;
  private readonly burstLimit: number;
  private readonly waiters = new Set<Waiter>();
  private tokens: number;
  private lastRefill = performance.now();
  private timer: NodeJS.Timeout | undefined;

  constructor({ qps = 0, burstLimit = defaultBurstLimit }: KubernetesRateLimiterOptions = {}) {
    if (!Number.isSafeInteger(burstLimit)) throw new Error("the burst limit for Kubernetes requests must be an integer");
    // Helm keeps this number with single precision.
    this.qps = Math.fround(qps) || defaultQps;
    this.burstLimit = burstLimit || defaultClientBurstLimit;
    this.tokens = this.burstLimit;
  }

  /** Resolves when a request may start. */
  async wait(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.qps < 0 || this.qps === Infinity) return;
    if (this.burstLimit < 1) throw new Error(`rate: Wait(n=1) exceeds limiter's burst ${this.burstLimit}`);
    await new Promise<void>((resolve, reject) => {
      const cancel = (): void => {
        this.waiters.delete(waiter);
        this.startWaiters();
        reject(signal?.reason);
      };
      const waiter: Waiter = {
        start() {
          signal?.removeEventListener("abort", cancel);
          resolve();
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.waiters.add(waiter);
      this.startWaiters();
    });
  }

  private startWaiters(): void {
    const now = performance.now();
    this.tokens = Math.min(this.burstLimit, this.tokens + (now - this.lastRefill) * this.qps / 1000);
    this.lastRefill = now;
    for (const waiter of this.waiters) {
      if (this.tokens < 1) break;
      this.tokens--;
      this.waiters.delete(waiter);
      waiter.start();
    }
    clearTimeout(this.timer);
    if (this.waiters.size === 0) return;
    const delay = Math.ceil((1 - this.tokens) / this.qps * 1000);
    this.timer = setTimeout(() => this.startWaiters(), Math.min(delay, maxTimerDelayMs));
  }
}
