import { performance } from "node:perf_hooks";

interface KubernetesRateLimiterOptions {
  readonly qps?: number;
  readonly burstLimit?: number;
}

interface RateLimitWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  abortHandler?: () => void;
}

const defaultQps = 5;
const defaultBurstLimit = 100;
const defaultClientBurstLimit = 10;
const maximumTimerDelayMs = 2_147_483_647;
const sharedLimiters = new Map<string, KubernetesRequestRateLimiter>();

export function getKubernetesRequestRateLimiter(options: KubernetesRateLimiterOptions = {}): KubernetesRequestRateLimiter {
  const configuredQps = Math.fround(options.qps ?? 0);
  const qps = configuredQps === 0 ? defaultQps : configuredQps;
  const configuredBurstLimit = options.burstLimit ?? defaultBurstLimit;
  if (!Number.isSafeInteger(configuredBurstLimit)) throw new Error("Kubernetes request burst limit must be an integer");
  const burstLimit = configuredBurstLimit === 0 ? defaultClientBurstLimit : configuredBurstLimit;
  const key = `${Number.isNaN(qps) ? "NaN" : String(qps)}:${burstLimit}`;
  const existing = sharedLimiters.get(key);
  if (existing) return existing;
  const limiter = new KubernetesRequestRateLimiter({ qps, burstLimit });
  sharedLimiters.set(key, limiter);
  return limiter;
}

export class KubernetesRequestRateLimiter {
  private readonly qps: number;
  private readonly burstLimit: number;
  private tokens: number;
  private lastRefillTime = performance.now();
  private readonly waiters: RateLimitWaiter[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(options: KubernetesRateLimiterOptions = {}) {
    const configuredQps = Math.fround(options.qps ?? 0);
    this.qps = configuredQps === 0 ? defaultQps : configuredQps;
    const configuredBurstLimit = options.burstLimit ?? defaultBurstLimit;
    this.burstLimit = configuredBurstLimit === 0 ? defaultClientBurstLimit : configuredBurstLimit;
    this.tokens = this.burstLimit;
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.qps <= 0 || Number.isNaN(this.qps) || this.qps === Number.POSITIVE_INFINITY) return Promise.resolve();
    if (this.burstLimit < 1) {
      return Promise.reject(new Error(`rate: Wait(n=1) exceeds limiter's burst ${this.burstLimit}`));
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: RateLimitWaiter = { resolve, reject, ...(signal === undefined ? {} : { signal }) };
      if (signal !== undefined) {
        waiter.abortHandler = () => {
          const index = this.waiters.indexOf(waiter);
          if (index < 0) return;
          this.waiters.splice(index, 1);
          signal.removeEventListener("abort", waiter.abortHandler!);
          reject(abortError(signal));
          if (this.waiters.length === 0 && this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
          }
          this.pump();
        };
        signal.addEventListener("abort", waiter.abortHandler, { once: true });
      }
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    if (this.waiters.length === 0) return;
    if (this.timer !== undefined) return;

    const now = performance.now();
    this.tokens = Math.min(this.burstLimit, this.tokens + Math.max(0, now - this.lastRefillTime) * this.qps / 1_000);
    this.lastRefillTime = now;
    while (this.tokens >= 1 && this.waiters.length > 0) {
      this.tokens -= 1;
      const waiter = this.waiters.shift();
      if (!waiter) break;
      if (waiter.signal !== undefined && waiter.abortHandler !== undefined) {
        waiter.signal.removeEventListener("abort", waiter.abortHandler);
      }
      waiter.resolve();
    }

    if (this.waiters.length === 0) return;
    const waitMs = Math.max(1, (1 - this.tokens) / this.qps * 1_000);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, Math.min(waitMs, maximumTimerDelayMs));
  }
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new Error("The Kubernetes request was aborted");
}
