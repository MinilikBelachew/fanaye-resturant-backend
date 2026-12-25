import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

const WINDOW_MS = 5 * 60 * 1000;
const LOCK_MS = 2 * 60 * 1000;
const MAX_FAILURES = 10;

type AttemptState = {
  failures: number[];
  lockedUntil: number;
};

@Injectable()
export class FloorKioskUnlockLockoutService {
  private readonly attempts = new Map<string, AttemptState>();

  assertNotLocked(clientIp: string, tenantIdentifier: string): void {
    const state = this.attempts.get(this.key(clientIp, tenantIdentifier));
    if (!state) return;

    const now = Date.now();
    if (state.lockedUntil > now) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too many PIN attempts. Wait 2 minutes and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (state.lockedUntil && state.lockedUntil <= now) {
      this.attempts.delete(this.key(clientIp, tenantIdentifier));
    }
  }

  recordFailure(clientIp: string, tenantIdentifier: string): void {
    const key = this.key(clientIp, tenantIdentifier);
    const now = Date.now();
    const state = this.attempts.get(key) ?? { failures: [], lockedUntil: 0 };
    state.failures = state.failures.filter((at) => now - at < WINDOW_MS);
    state.failures.push(now);

    if (state.failures.length >= MAX_FAILURES) {
      state.lockedUntil = now + LOCK_MS;
      state.failures = [];
    }

    this.attempts.set(key, state);
  }

  recordSuccess(clientIp: string, tenantIdentifier: string): void {
    this.attempts.delete(this.key(clientIp, tenantIdentifier));
  }

  private key(clientIp: string, tenantIdentifier: string): string {
    const raw = (clientIp || 'unknown').trim();
    const ip =
      raw === '::1'
        ? '127.0.0.1'
        : raw.startsWith('::ffff:')
          ? raw.slice('::ffff:'.length)
          : raw;
    return `${ip}:${(tenantIdentifier || 'unknown').trim().toLowerCase()}`;
  }
}
