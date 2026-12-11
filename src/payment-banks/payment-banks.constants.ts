export const DEFAULT_ENABLED_PAYMENT_BANK_KEYS = [
  'cbe',
  'telebirr',
  'dashen',
  'awash',
  'boa',
  'cbebirr',
  'other',
] as const;

export type DefaultPaymentBankKey =
  (typeof DEFAULT_ENABLED_PAYMENT_BANK_KEYS)[number];

export const PAYMENT_BANK_SEED: Array<{
  key: string;
  label: string;
  transferChannelHint: 'BANK' | 'TELEBIRR';
  verifierSupported: boolean;
  sortOrder: number;
  active: boolean;
}> = [
  {
    key: 'cbe',
    label: 'CBE',
    transferChannelHint: 'BANK',
    verifierSupported: true,
    sortOrder: 10,
    active: true,
  },
  {
    key: 'telebirr',
    label: 'Telebirr',
    transferChannelHint: 'TELEBIRR',
    verifierSupported: true,
    sortOrder: 20,
    active: true,
  },
  {
    key: 'dashen',
    label: 'Dashen',
    transferChannelHint: 'BANK',
    verifierSupported: true,
    sortOrder: 30,
    active: true,
  },
  {
    key: 'awash',
    label: 'Awash',
    transferChannelHint: 'BANK',
    verifierSupported: true,
    sortOrder: 40,
    active: true,
  },
  {
    key: 'boa',
    label: 'Bank of Abyssinia',
    transferChannelHint: 'BANK',
    verifierSupported: true,
    sortOrder: 50,
    active: true,
  },
  {
    key: 'cbebirr',
    label: 'CBE Birr',
    transferChannelHint: 'BANK',
    verifierSupported: true,
    sortOrder: 60,
    active: true,
  },
  {
    key: 'other',
    label: 'Other',
    transferChannelHint: 'BANK',
    verifierSupported: false,
    sortOrder: 90,
    active: true,
  },
  {
    key: 'mpesa',
    label: 'M-Pesa',
    transferChannelHint: 'BANK',
    verifierSupported: false,
    sortOrder: 100,
    active: false,
  },
  {
    key: 'siinqee',
    label: 'Siinqee',
    transferChannelHint: 'BANK',
    verifierSupported: false,
    sortOrder: 110,
    active: false,
  },
  {
    key: 'kaafiebirr',
    label: 'Kaafi eBirr',
    transferChannelHint: 'BANK',
    verifierSupported: false,
    sortOrder: 120,
    active: false,
  },
];

export function normalizeBankKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  return key || null;
}

export function parseBankKeyList(value: unknown): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) return null;
  const keys = value
    .map((v) => (typeof v === 'string' ? normalizeBankKey(v) : null))
    .filter((v): v is string => !!v);
  return keys;
}
