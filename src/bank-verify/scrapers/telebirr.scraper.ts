import * as https from 'https';
import { Logger } from '@nestjs/common';
import { BankReceiptResult } from '../bank-verify.types';

const BASE_URL = 'https://transactioninfo.ethiotelecom.et/receipt';
const FETCH_TIMEOUT_MS = 25_000;
const logger = new Logger('TelebirrScraper');

function fetchHtmlIpv4(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        family: 4,
        timeout: timeoutMs,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Telebirr connection timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

/** Detect a Telebirr-style ref: 10 uppercase alphanumeric chars (no FT prefix) */
export function isTelebirrRef(ref: string): boolean {
  return /^[A-Z0-9]{8,14}$/.test(ref.trim()) && !ref.toUpperCase().startsWith('FT');
}

/** Extract a Telebirr transaction ref from raw OCR text */
export function extractTelebirrRef(text: string): string | null {
  // "Transaction No." or "Txn No." labeled match
  const labeled = text.match(
    /(?:Transaction\s*No\.?|Txn\s*No\.?)\s*[:.#]?\s*([A-Z0-9]{8,14})/i,
  );
  if (labeled) return labeled[1].toUpperCase();

  // Standalone 10-char code that doesn't start with FT
  const bare = text.match(/\b([A-Z][A-Z0-9]{9})\b/);
  if (bare && !bare[1].startsWith('FT')) return bare[1].toUpperCase();

  return null;
}

export async function verifyTelebirr(ref: string): Promise<BankReceiptResult> {
  const url = `${BASE_URL}/${encodeURIComponent(ref.trim().toUpperCase())}`;
  logger.log(`Fetching Telebirr receipt: ${url}`);

  let html: string | null = null;
  let lastError = 'Unknown error';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchHtmlIpv4(url, FETCH_TIMEOUT_MS);
      if (res.status < 200 || res.status >= 300) {
        return notFound(ref, `Telebirr returned HTTP ${res.status}`);
      }
      html = res.body;
      break;
    } catch (err) {
      lastError = (err as Error).message;
      logger.warn(`Telebirr attempt ${attempt} failed: ${lastError}`);
    }
  }
  if (!html) {
    return notFound(ref, `Telebirr fetch failed: ${lastError}`);
  }

  // Strip HTML tags and normalise whitespace
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();

  // ---- Status ----
  const statusMatch = text.match(/transaction\s+status\s+(\w+)/i);
  const status = statusMatch?.[1]?.toLowerCase() ?? 'unknown';
  const verified = status === 'completed';

  // ---- Reference + Date + Amount in one block ----
  // Pattern: "{REF} {DD-MM-YYYY} {HH:MM:SS} {AMOUNT} Birr"
  const block = text.match(
    /([A-Z0-9]{8,14})\s+(\d{2}-\d{2}-\d{4})\s+(\d{2}:\d{2}:\d{2})\s+([\d.]+)\s+Birr/i,
  );
  const reference = block?.[1]?.toUpperCase() ?? ref.toUpperCase();
  const rawDate = block ? `${block[2]} ${block[3]}` : null; // "29-11-2026 18:49:42"
  const amount = block ? parseFloat(block[4]) : extractAmount(text);
  const timestamp = rawDate ? parseEthioDate(rawDate) : null;

  // ---- Names ----
  const payerMatch = text.match(/Payer\s+Name\s+(.+?)(?=Payer\s+telebirr|$)/i);
  const payerName = payerMatch ? payerMatch[1].trim() : null;

  const receiverMatch = text.match(
    /Credited\s+Party\s+name\s+(.+?)(?=Credited\s+party\s+account|$)/i,
  );
  const receiverName = receiverMatch ? receiverMatch[1].trim() : null;

  return {
    verified,
    reference,
    bank: 'telebirr',
    amount: verified ? amount : null,
    currency: 'ETB',
    payerName,
    receiverName,
    timestamp,
    status,
    source: 'telebirr-scraper',
    message: verified
      ? `Telebirr transaction ${reference} verified.`
      : `Telebirr transaction ${reference} is ${status}.`,
  };
}

// ─── helpers ───────────────────────────────────────────────────────────────

function notFound(ref: string, reason: string): BankReceiptResult {
  return {
    verified: false,
    reference: ref,
    bank: 'telebirr',
    amount: null,
    currency: 'ETB',
    payerName: null,
    receiverName: null,
    timestamp: null,
    status: 'not_found',
    source: 'telebirr-scraper',
    message: reason,
  };
}

function extractAmount(text: string): number | null {
  const m =
    text.match(/Settled\s+Amount\s+[\w\d]+\s+[\d:.-]+\s+([\d.]+)\s+Birr/i) ||
    text.match(/([\d.]+)\s+Birr/i);
  return m ? parseFloat(m[1]) : null;
}

/** Convert "DD-MM-YYYY HH:MM:SS" → ISO string */
function parseEthioDate(raw: string): string | null {
  try {
    const [datePart, timePart] = raw.split(' ');
    const [dd, mm, yyyy] = datePart.split('-');
    return new Date(`${yyyy}-${mm}-${dd}T${timePart}`).toISOString();
  } catch {
    return null;
  }
}
