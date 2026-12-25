import bcrypt from 'bcryptjs';

const PLAIN_FLOOR_KIOSK_PIN = /^\d{4}$/;

export function isPlainFloorKioskPin(stored: string | null | undefined): boolean {
  return Boolean(stored && PLAIN_FLOOR_KIOSK_PIN.test(stored));
}

export async function hashFloorKioskPin(pin: string): Promise<string> {
  return bcrypt.hash(pin.trim().slice(0, 72), 10);
}

export async function verifyFloorKioskPin(
  pin: string,
  stored: string,
): Promise<boolean> {
  const candidate = pin.trim();
  if (isPlainFloorKioskPin(stored)) {
    return stored === candidate;
  }
  if (!stored.startsWith('$2')) {
    return false;
  }
  return bcrypt.compare(candidate, stored);
}
