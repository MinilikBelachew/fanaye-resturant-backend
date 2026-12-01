import { Logger } from '@nestjs/common';
import { BankReceiptResult } from '../bank-verify.types';

const BASE_URL = 'https://cbepay1.cbe.com.et/aureceipt';
const FETCH_TIMEOUT_MS = 20_000;
const logger = new Logger('CbeBirrScraper');

export async function verifyCbeBirr(
  ref: string,
  phoneNumber?: string | null,
): Promise<BankReceiptResult> {
  const cleanRef = ref.trim().toUpperCase();
  const cleanPhone = normalizeEthioPhone(phoneNumber);

  if (!cleanPhone) {
    return notFound(
      cleanRef,
      'CBE Birr verification requires the customer phone number.',
    );
  }

  const url = `${BASE_URL}?TID=${encodeURIComponent(cleanRef)}&PH=${encodeURIComponent(cleanPhone)}`;
  logger.log(`Fetching CBE Birr receipt: ${url}`);

  let html: string;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) {
      return notFound(cleanRef, `CBE Birr returned HTTP ${res.status}`);
    }
    html = await res.text();
  } catch (err) {
    return notFound(
      cleanRef,
      `CBE Birr fetch failed: ${(err as Error).message}`,
    );
  }

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();

  // Empty / ASP.NET dialog template only -> invalid/not found
  if (
    !text ||
    text.length < 40 ||
    /not\s*found|invalid|no\s*record|error/i.test(text) ||
    !/\d+(?:\.\d{2})?\s*(?:ETB|Birr)/i.test(text)
  ) {
    return notFound(
      cleanRef,
      `CBE Birr: transaction ${cleanRef} not found for phone ${cleanPhone}.`,
    );
  }

  const statusMatch = text.match(/\b(Completed|Successful|Success|Failed|Reversed)\b/i);
  const status = statusMatch?.[1]?.toLowerCase() ?? 'completed';
  const verified = status !== 'failed' && status !== 'reversed';

  const amountMatch =
    text.match(/(?:Amount|Paid|Transferred)[:\s]+([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr)?/i) ||
    text.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr)/i);
  const amount = amountMatch
    ? parseFloat(amountMatch[1].replace(/,/g, ''))
    : null;

  const dateMatch = text.match(/(\d{2,4}[\/-]\d{2}[\/-]\d{2,4}(?:\s+\d{2}:\d{2}(?::\d{2})?)?)/);
  const timestamp = dateMatch ? parseDateSafe(dateMatch[1]) : null;

  const payerMatch = text.match(/(?:Payer|Sender|From)[:\s]+([A-Za-z\s]{3,40})/i);
  const receiverMatch = text.match(/(?:Receiver|Payee|To|Merchant)[:\s]+([A-Za-z\s]{3,40})/i);

  return {
    verified,
    reference: cleanRef,
    bank: 'cbebirr',
    amount: verified ? amount : null,
    currency: 'ETB',
    payerName: payerMatch ? payerMatch[1].trim() : null,
    receiverName: receiverMatch ? receiverMatch[1].trim() : null,
    timestamp,
    status,
    source: 'cbe-scraper',
    message: verified
      ? `CBE Birr transaction ${cleanRef} verified.`
      : `CBE Birr transaction ${cleanRef} status: ${status}.`,
  };
}

function normalizeEthioPhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 9 && digits.startsWith('9')) return `0${digits}`;
  if (digits.length === 10 && digits.startsWith('09')) return digits;
  if (digits.length === 12 && digits.startsWith('2519')) {
    return `0${digits.slice(3)}`;
  }
  return digits.length >= 9 ? digits : null;
}

function parseDateSafe(raw: string): string | null {
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function notFound(ref: string, reason: string): BankReceiptResult {
  return {
    verified: false,
    reference: ref,
    bank: 'cbebirr',
    amount: null,
    currency: 'ETB',
    payerName: null,
    receiverName: null,
    timestamp: null,
    status: 'not_found',
    source: 'cbe-scraper',
    message: reason,
  };
}
