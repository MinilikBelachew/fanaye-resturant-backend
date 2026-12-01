export type SupportedBank = 'telebirr' | 'cbe' | 'boa';
export type AnyBank = SupportedBank | string;

export type BankReceiptResult = {
  /** true = transaction confirmed by bank public receipt URL */
  verified: boolean;
  reference: string | null;
  bank: AnyBank | null;
  /** transfer amount in ETB (not including service fee) */
  amount: number | null;
  currency: string;
  payerName: string | null;
  receiverName: string | null;
  /** ISO timestamp of the transaction */
  timestamp: string | null;
  /** Raw status string from bank */
  status: string;
  /** Which data source produced this result */
  source: 'telebirr-scraper' | 'cbe-scraper' | 'boa-scraper' | 'verify-et';
  message: string;
};

export type BankVerifyInput = {
  /** Exact bank provider from waiter UI or OCR: telebirr, cbe, boa, dashen, awash, cbebirr, etc. */
  bank?: string;
  /** Hint channel from waiter UI: TELEBIRR or BANK */
  hintChannel?: 'TELEBIRR' | 'BANK';
  /** Typed transaction reference (optional if image provided) */
  reference?: string | null;
  /** Receipt image for OCR extraction */
  image?: {
    buffer: Buffer;
    mimeType: string;
    filename: string;
  };
  /** Used as idempotency key for verify-et fallback */
  idempotencyKey: string;
  accountSuffix?: string;
  phoneNumber?: string;
};
