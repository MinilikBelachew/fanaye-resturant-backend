import { Logger } from '@nestjs/common';
import { BankReceiptResult } from '../bank-verify.types';

const API_URL =
  'https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=';
const FETCH_TIMEOUT_MS = 15_000;
const logger = new Logger('BoaScraper');

type BoaBody = Record<string, string>;
type BoaResponse = {
  header?: { status?: string };
  body?: BoaBody[];
};

/** BoA ref: typically FT-prefixed but different length than CBE, or standalone ref */
export function isBoaRef(ref: string): boolean {
  return /^[A-Z0-9]{6,20}$/i.test(ref.trim());
}

export async function verifyBoa(ref: string): Promise<BankReceiptResult> {
  const cleanRef = ref.trim().toUpperCase();
  const url = `${API_URL}${encodeURIComponent(cleanRef)}`;
  logger.log(`Fetching BoA receipt: ${url}`);

  let json: BoaResponse;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return notFound(cleanRef, `BoA returned HTTP ${res.status}`);
    json = (await res.json()) as BoaResponse;
  } catch (err) {
    return notFound(cleanRef, `BoA fetch failed: ${(err as Error).message}`);
  }

  const body = json?.body?.[0];
  if (!body) return notFound(cleanRef, 'BoA returned empty body.');

  const payerName = body["Payer's Name"] ?? body['Payer Name'] ?? null;

  // Invalid reference → BoA literally returns "Invalid reference number" as payer name
  if (
    !payerName ||
    /invalid|not\s*found/i.test(payerName)
  ) {
    return notFound(cleanRef, `BoA: transaction ${cleanRef} not found.`);
  }

  // Extract amount — BoA body fields vary; look for Amount key
  const amountRaw =
    body['Amount'] ?? body['Debit Amount'] ?? body['Credit Amount'] ?? null;
  const amount = amountRaw ? parseFloat(amountRaw.replace(/[^0-9.]/g, '')) : null;

  // Date
  const dateRaw = body['Date'] ?? body['Value Date'] ?? body['Transaction Date'] ?? null;
  const timestamp = dateRaw ? new Date(dateRaw).toISOString() : null;

  // Status
  const statusRaw = body['Status'] ?? body['Txn Status'] ?? 'completed';
  const status = statusRaw.toLowerCase();
  const verified = !status.includes('fail') && !status.includes('reverse');

  return {
    verified,
    reference: cleanRef,
    bank: 'boa',
    amount,
    currency: 'ETB',
    payerName,
    receiverName: body["Payee's Name"] ?? body['Receiver Name'] ?? null,
    timestamp,
    status,
    source: 'boa-scraper',
    message: verified
      ? `BoA transaction ${cleanRef} verified — ${payerName}.`
      : `BoA transaction ${cleanRef} status: ${status}.`,
  };
}

function notFound(ref: string, reason: string): BankReceiptResult {
  return {
    verified: false,
    reference: ref,
    bank: 'boa',
    amount: null,
    currency: 'ETB',
    payerName: null,
    receiverName: null,
    timestamp: null,
    status: 'not_found',
    source: 'boa-scraper',
    message: reason,
  };
}
