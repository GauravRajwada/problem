/**
 * Per-job token bucket in worker memory (LLD 5.4). A new bucket starts full.
 * take() reserves tokens at once and returns how long to wait before using them.
 */
export class TokenBuckets {
  private readonly buckets = new Map<number, { tokens: number; at: number }>();

  constructor(
    private readonly ratePerSec: number,
    private readonly capacity: number,
  ) {}

  take(jobId: number, n: number, now = Date.now()): number {
    if (this.ratePerSec === 0) return 0;
    let b = this.buckets.get(jobId);
    if (!b) {
      b = { tokens: this.capacity, at: now };
      this.buckets.set(jobId, b);
    }
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.ratePerSec);
    b.at = now;
    b.tokens -= n;
    return b.tokens >= 0 ? 0 : Math.ceil((-b.tokens / this.ratePerSec) * 1000);
  }

  forget(jobId: number): void {
    this.buckets.delete(jobId);
  }
}
