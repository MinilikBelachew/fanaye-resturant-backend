export const PAYMENT_BANK_LABELS: Record<string, string> = {
  cash: 'Cash',
  cbe: 'CBE',
  telebirr: 'Telebirr',
  dashen: 'Dashen',
  awash: 'Awash',
  boa: 'Bank of Abyssinia',
  cbebirr: 'CBE Birr',
  other: 'Other',
  bank: 'Bank / transfer',
  mpesa: 'M-Pesa',
  siinqee: 'Siinqee',
  kaafiebirr: 'Kaafi eBirr',
};

export const PAYMENT_BANK_COLORS: Record<string, string> = {
  cash: '#f0b429',
  telebirr: '#046645',
  cbe: '#0ea5e9',
  boa: '#7c3aed',
  dashen: '#db2777',
  awash: '#ca8a04',
  cbebirr: '#0891b2',
  bank: '#38bdf8',
  other: '#64748b',
};

export const PAYMENT_MIX_ORDER = [
  'cash',
  'cbe',
  'telebirr',
  'dashen',
  'awash',
  'boa',
  'cbebirr',
  'bank',
  'other',
];

export function paymentChannelKey(
  payment: {
    method: string;
    bankProvider?: string | null;
    transferChannel?: string | null;
  },
  auditBank?: string | null,
): string {
  if (payment.method === 'CASH') return 'cash';
  const provider = (payment.bankProvider || auditBank || '')
    .trim()
    .toLowerCase();
  if (provider) return provider;
  const channel = (payment.transferChannel || '').toUpperCase();
  if (channel.includes('TELEBIRR')) return 'telebirr';
  if (channel === 'CBE' || channel === 'COMMERCIAL_BANK') return 'cbe';
  if (channel === 'BOA' || channel.includes('ABYSSINIA')) return 'boa';
  if (channel.includes('DASHEN')) return 'dashen';
  if (channel.includes('AWASH')) return 'awash';
  if (channel.includes('CBEBIRR') || channel.includes('CBE_BIRR')) {
    return 'cbebirr';
  }
  if (channel === 'BANK') return 'bank';
  return 'other';
}
