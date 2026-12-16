import { createHmac } from 'crypto';

/**
 * Fast, indexed PIN fingerprint for login / uniqueness checks.
 * Not a substitute for bcrypt — always verify passwordHash after lookup.
 */
export function pinLookupHash(rawPin: string): string {
  const pepper =
    process.env.AUTH_PIN_PEPPER ||
    process.env.AUTH_JWT_SECRET ||
    'restorch-dev-pin-pepper';
  return createHmac('sha256', pepper)
    .update(rawPin.trim(), 'utf8')
    .digest('hex');
}
