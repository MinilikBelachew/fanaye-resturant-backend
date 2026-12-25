import { HttpException } from '@nestjs/common';
import { FloorKioskUnlockLockoutService } from './floor-kiosk-unlock-lockout.service';

describe('floor kiosk unlock lockout', () => {
  it('should lock after 10 failed kiosk PIN tries and then allow unlock after the wait', () => {
    const lockout = new FloorKioskUnlockLockoutService();
    const ip = '10.0.0.8';
    const tenant = "Mama's Kitchen";

    for (let i = 0; i < 9; i += 1) {
      lockout.recordFailure(ip, tenant);
      expect(() => lockout.assertNotLocked(ip, tenant)).not.toThrow();
    }

    lockout.recordFailure(ip, tenant);
    expect(() => lockout.assertNotLocked(ip, tenant)).toThrow(HttpException);

    const locked = lockout as unknown as {
      attempts: Map<string, { lockedUntil: number }>;
    };
    const state = [...locked.attempts.values()][0];
    state.lockedUntil = Date.now() - 1;

    expect(() => lockout.assertNotLocked(ip, tenant)).not.toThrow();
  });

  it('should keep another restaurant unlocked on the same IP', () => {
    const lockout = new FloorKioskUnlockLockoutService();
    for (let i = 0; i < 10; i += 1) {
      lockout.recordFailure('10.0.0.8', "Mama's Kitchen");
    }
    expect(() =>
      lockout.assertNotLocked('10.0.0.8', "Mama's Kitchen"),
    ).toThrow(HttpException);
    expect(() =>
      lockout.assertNotLocked('10.0.0.8', 'Other Restaurant'),
    ).not.toThrow();
  });
});
