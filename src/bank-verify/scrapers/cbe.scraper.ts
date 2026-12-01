import { Logger } from '@nestjs/common';
import { BankReceiptResult } from '../bank-verify.types';

const BASE_URL = 'https://apps.cbe.com.et:100/BranchReceipt';
const MB_DETAIL_URL =
  'https://Mb.cbe.com.et/api/v1/transactions/public/transaction-detail';
const MB_HEADERS = {
  'X-App-ID': 'd1292e42-7400-49de-a2d3-9731caa4c819',
  'X-App-Version': '0a01980b-9859-1369-8198-59f403820000',
};
const FETCH_TIMEOUT_MS = 15_000;
const logger = new Logger('CbeScraper');

/** CBE FT reference: starts with FT, 10-18 alphanumeric chars */
export function isCbeRef(ref: string): boolean {
  const trimmed = ref.trim();
  return /^FT[A-Z0-9]{6,16}$/i.test(trimmed) || Boolean(extractCbeV2Token(trimmed));
}

/** Extract a CBE v2-... token from a full URL or raw token string (case-sensitive) */
export function extractCbeV2Token(input: string): string | null {
  const compact = input.replace(/\s+/g, '');
  const urlMatch = compact.match(
    /mbreciept\.cbe\.com\.et\/(v2-[A-Za-z0-9_-]{12,48})/i,
  );
  if (urlMatch) return `v2-${urlMatch[1].slice(3)}`;

  const bareMatch = input.trim().match(/\b(v2-[A-Za-z0-9_-]{12,48})\b/);
  return bareMatch ? bareMatch[1] : null;
}

/** Extract a CBE FT ref + optional receipt number (or v2 token) from OCR text */
export function extractCbeRef(text: string): {
  ftRef: string | null;
  receiptNo: string | null;
  v2Token: string | null;
} {
  // Collapse whitespace around hyphens inside broken URLs (e.g. "v2\n-hfHC...")
  const normalizedUrlText = text.replace(/v2\s*\n\s*-/gi, 'v2-');
  const v2Token = extractCbeV2Token(normalizedUrlText);

  const ftMatch = text.match(/\b(FT[A-Z0-9]{6,16})\b/i);
  const ftRef = ftMatch ? ftMatch[1].toUpperCase() : null;

  // Receipt number: 6-10 digit sequence (or 4-8 digit account suffix)
  const receiptMatch = text.match(/\b(\d{6,10})\b/);
  const receiptNo = receiptMatch ? receiptMatch[1] : null;

  return { ftRef, receiptNo, v2Token };
}

export async function verifyCbe(
  refOrToken: string,
  receiptNo?: string | null,
): Promise<BankReceiptResult> {
  const v2Token = extractCbeV2Token(refOrToken);
  if (v2Token) {
    return verifyCbeV2Token(v2Token);
  }

  const ref = refOrToken.trim().toUpperCase();
  // Try with receipt number first (full URL), then without
  const urls = receiptNo
    ? [`${BASE_URL}/${ref}&${receiptNo}`, `${BASE_URL}/${ref}`]
    : [`${BASE_URL}/${ref}`];

  for (const url of urls) {
    logger.log(`Fetching CBE receipt: ${url}`);
    const result = await tryFetch(url, ref);
    if (result) return result;
  }

  return notFound(ref, 'CBE receipt not found or could not be read.');
}

async function verifyCbeV2Token(token: string): Promise<BankReceiptResult> {
  // Build candidate tokens: exact first, then common OCR i/l -> I confusion fallback
  const candidates = [token];
  if (/[il]/.test(token.slice(3))) {
    const fixedI = `v2-${token.slice(3).replace(/i/g, 'I')}`;
    if (!candidates.includes(fixedI)) candidates.push(fixedI);
    const fixedIL = `v2-${token.slice(3).replace(/[il]/g, 'I')}`;
    if (!candidates.includes(fixedIL)) candidates.push(fixedIL);
  }

  for (const candidate of candidates) {
    const url = `${MB_DETAIL_URL}/${encodeURIComponent(candidate)}`;
    logger.log(`Fetching CBE v2 receipt: ${url}`);
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: MB_HEADERS,
      });
      clearTimeout(timer);

      if (!res.ok) continue;
      const json = (await res.json()) as {
        id?: string;
        status?: string;
        statusDesc?: string;
        amountCredited?: string;
        debitAmount?: string;
        amountDebited?: string;
        dateTimes?: string[];
        debitAccountHolder?: string;
        creditAccountHolder?: string;
      };

      const statusRaw = json.status ?? json.statusDesc ?? 'unknown';
      const status = statusRaw.toLowerCase();
      const verified =
        status === 'completed' ||
        status === 'success' ||
        json.statusDesc?.toUpperCase() === 'SUCCESS';

      const amountRaw =
        json.amountCredited ?? json.debitAmount ?? json.amountDebited ?? null;
      const amount = amountRaw ? parseFloat(String(amountRaw)) : null;
      const reference = json.id?.trim().toUpperCase() || candidate;
      const timestamp = json.dateTimes?.[0]
        ? new Date(json.dateTimes[0]).toISOString()
        : null;

      return {
        verified,
        reference,
        bank: 'cbe',
        amount: verified && amount !== null && Number.isFinite(amount) ? amount : null,
        currency: 'ETB',
        payerName: json.debitAccountHolder ?? null,
        receiverName: json.creditAccountHolder ?? null,
        timestamp,
        status,
        source: 'cbe-scraper',
        message: verified
          ? `CBE transaction ${reference} verified.`
          : `CBE transaction ${reference} status: ${status}.`,
      };
    } catch (err) {
      logger.warn(`CBE v2 fetch failed: ${(err as Error).message}`);
    }
  }

  return notFound(
    token,
    'CBE receipt link could not be verified. Check the v2 token or paste the link from SMS.',
  );
}

async function tryFetch(
  url: string,
  ref: string,
): Promise<BankReceiptResult | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);

    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') ?? '';

    // ── JSON response (CBE validation endpoint) ──────────────────
    if (contentType.includes('json')) {
      const json = (await res.json()) as { status?: string; message?: string };
      if (json.status === 'failed') return null; // "Please Check Your Link"
      return null;
    }

    // ── PDF response ─────────────────────────────────────────────
    if (contentType.includes('pdf')) {
      const buf = Buffer.from(await res.arrayBuffer());
      return parseCbePdf(buf, ref);
    }

    return null;
  } catch {
    return null;
  }
}

async function parseCbePdf(
  buf: Buffer,
  ref: string,
): Promise<BankReceiptResult | null> {
  try {
    // Dynamic import — pdf-parse may not be installed in all envs
    const pdfMod = await import('pdf-parse');
    const pdfParse = (pdfMod as any).default ?? pdfMod;
    const data = await (pdfParse as (buf: Buffer) => Promise<{ text: string }>)(buf);
    const text = data.text.replace(/\s+/g, ' ').trim();

    if (!text) return null;

    // Status: look for "Completed" or "Successful"
    const statusMatch = text.match(/\b(Completed|Successful|Failed|Reversed)\b/i);
    const status = statusMatch?.[1]?.toLowerCase() ?? 'unknown';
    const verified = status === 'completed' || status === 'successful';

    // Amount
    const amountMatch =
      text.match(/(?:Amount|ETB)\s*([\d,]+(?:\.\d{2})?)/i) ||
      text.match(/([\d,]+\.\d{2})\s*(?:ETB|Birr)/i);
    const amount = amountMatch
      ? parseFloat(amountMatch[1].replace(/,/g, ''))
      : null;

    // Date
    const dateMatch = text.match(/(\d{2}[\/.-]\d{2}[\/.-]\d{4})/);
    const timestamp = dateMatch ? new Date(dateMatch[1]).toISOString() : null;

    // Reference confirmed in PDF
    const ftInPdf = text.match(/\b(FT[A-Z0-9]{6,16})\b/i);
    const reference = ftInPdf ? ftInPdf[1].toUpperCase() : ref;

    // Names
    const payerMatch = text.match(
      /(?:Payer|From|Sender)[:\s]+([A-Za-z\s]{3,40})/i,
    );
    const receiverMatch = text.match(
      /(?:Payee|To|Receiver|Beneficiary)[:\s]+([A-Za-z\s]{3,40})/i,
    );

    if (!verified && !amount) return null;

    return {
      verified,
      reference,
      bank: 'cbe',
      amount,
      currency: 'ETB',
      payerName: payerMatch ? payerMatch[1].trim() : null,
      receiverName: receiverMatch ? receiverMatch[1].trim() : null,
      timestamp,
      status,
      source: 'cbe-scraper',
      message: verified
        ? `CBE transaction ${reference} verified.`
        : `CBE transaction ${reference} status: ${status}.`,
    };
  } catch (err) {
    logger.warn(`CBE PDF parse failed: ${(err as Error).message}`);
    return null;
  }
}

function notFound(ref: string, reason: string): BankReceiptResult {
  return {
    verified: false,
    reference: ref,
    bank: 'cbe',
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
