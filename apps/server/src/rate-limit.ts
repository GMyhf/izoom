import { HttpError } from './errors.ts';

/** 失败次数限制：窗口内失败满 max 次后，直到窗口结束都拒绝。只计失败，不影响正常使用。 */
export class FailureLimiter {
  readonly #entries = new Map<string, { count: number; resetAt: number }>();
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  check(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (entry.resetAt <= this.#now()) {
      this.#entries.delete(key);
      return;
    }
    if (entry.count >= this.#max) {
      const minutes = Math.ceil((entry.resetAt - this.#now()) / 60_000);
      throw new HttpError(429, 'too-many-attempts', `尝试次数过多，请 ${minutes} 分钟后再试`);
    }
  }

  fail(key: string): void {
    const now = this.#now();
    const entry = this.#entries.get(key);
    if (entry && entry.resetAt > now) {
      entry.count++;
      return;
    }
    // 顺带清理过期项，防止被大量伪造的键撑大内存
    if (this.#entries.size > 10_000) {
      for (const [k, e] of this.#entries) if (e.resetAt <= now) this.#entries.delete(k);
    }
    this.#entries.set(key, { count: 1, resetAt: now + this.#windowMs });
  }

  clear(key: string): void {
    this.#entries.delete(key);
  }
}
