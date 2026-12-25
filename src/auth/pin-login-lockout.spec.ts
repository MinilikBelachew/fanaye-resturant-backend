import { HttpException } from '@nestjs/common';
import { PinLoginLockoutService } from './pin-login-lockout.service';

describe('PIN login lockout', () => {
  it('should lock after 10 failed PIN tries and then allow login after the wait', () => {
    const lockout = new PinLoginLockoutService();
    const ip = '10.0.0.8';

    for (let i = 0; i < 9; i += 1) {
      lockout.recordFailure(ip);
      expect(() => lockout.assertNotLocked(ip)).not.toThrow();
    }

    lockout.recordFailure(ip);
    expect(() => lockout.assertNotLocked(ip)).toThrow(HttpException);

    const locked = lockout as unknown as {
      attempts: Map<string, { lockedUntil: number }>;
    };
    const state = [...locked.attempts.values()][0];
    state.lockedUntil = Date.now() - 1;

    expect(() => lockout.assertNotLocked(ip)).not.toThrow();
  });

  it('should clear failures after a successful PIN login', () => {
    const lockout = new PinLoginLockoutService();
    lockout.recordFailure('10.0.0.8');
    lockout.recordSuccess('10.0.0.8');
    for (let i = 0; i < 9; i += 1) {
      lockout.recordFailure('10.0.0.8');
    }
    expect(() => lockout.assertNotLocked('10.0.0.8')).not.toThrow();
  });
});
