import {
  hashFloorKioskPin,
  isPlainFloorKioskPin,
  verifyFloorKioskPin,
} from './floor-kiosk-pin.util';

describe('floor kiosk PIN hash helpers', () => {
  it('should accept the old plaintext 4-digit PIN', async () => {
    expect(isPlainFloorKioskPin('2468')).toBe(true);
    await expect(verifyFloorKioskPin('2468', '2468')).resolves.toBe(true);
    await expect(verifyFloorKioskPin('0000', '2468')).resolves.toBe(false);
  });

  it('should verify a hashed PIN and reject a wrong PIN', async () => {
    const hashed = await hashFloorKioskPin('2468');
    expect(isPlainFloorKioskPin(hashed)).toBe(false);
    expect(hashed.startsWith('$2')).toBe(true);
    await expect(verifyFloorKioskPin('2468', hashed)).resolves.toBe(true);
    await expect(verifyFloorKioskPin('0000', hashed)).resolves.toBe(false);
  }, 20000);
});
