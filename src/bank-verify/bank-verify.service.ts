import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { VerifyEtService } from '../verify-et/verify-et.service';
import {
  VerifyEtBank,
  VerifyEtCompleted,
} from '../verify-et/verify-et.types';
import { BankVerifyInput, BankReceiptResult } from './bank-verify.types';
import { ChekiService } from './cheki.service';
import {
  verifyTelebirr,
  extractTelebirrRef,
  isTelebirrRef,
} from './scrapers/telebirr.scraper';
import {
  verifyCbe,
  extractCbeRef,
  isCbeRef,
} from './scrapers/cbe.scraper';
import { verifyCbeBirr } from './scrapers/cbebirr.scraper';
import { verifyBoa } from './scrapers/boa.scraper';

@Injectable()
export class BankVerifyService {
  private readonly logger = new Logger(BankVerifyService.name);

  constructor(
    private readonly verifyEt: VerifyEtService,
    private readonly cheki: ChekiService,
  ) {}

  isEnabled(): boolean {
    return true;
  }

  /**
   * Primary entry point — called from billing.service.ts instead of VerifyEtService.
   *
   * Flow:
   *   1. If reference typed → detect bank from hint + ref format → scrape bank URL
   *   2. If only image → OCR to extract ref → detect bank → scrape bank URL
   *   3. If bank not covered (Dashen, Awash, etc.) → fall back to verify.et
   *
   * Returns the same VerifyEtCompleted shape so billing.service.ts needs zero changes.
   */
  async verifyPayment(input: BankVerifyInput): Promise<VerifyEtCompleted> {
    const ref = input.reference?.trim() || null;
    const hint = input.hintChannel;

    // ── 1. Resolve reference ─────────────────────────────────────────────
    let resolvedRef = ref;
    let ocrText: string | null = null;

    if (!resolvedRef && input.image) {
      ocrText = await this.runOcr(input.image.buffer);
      if (ocrText) {
        resolvedRef = this.extractRefFromText(ocrText, hint);
        this.logger.log(`OCR extracted ref: ${resolvedRef}`);
      }
    }

    if (!resolvedRef) {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'REFERENCE_OR_PHOTO_REQUIRED',
        message:
          'Type the transaction number from the receipt, or scan a receipt photo.',
        errors: { reference: 'REFERENCE_OR_PHOTO_REQUIRED' },
      });
    }

    // ── 2. Detect bank ────────────────────────────────────────────────────
    const bank = this.detectBank(resolvedRef, input.bank, hint);
    this.logger.log(`Bank detected: ${bank} for ref: ${resolvedRef}`);

    // ── 3. Route by bank: Telebirr -> verify.et; others -> cheki.et -> scrapers
    if (bank === 'telebirr') {
      if (this.verifyEt.isEnabled()) {
        try {
          return await this.verifyEt.verifyPayment({
            bank: 'telebirr',
            reference: resolvedRef,
            accountSuffix: input.accountSuffix,
            phoneNumber: input.phoneNumber,
            idempotencyKey: input.idempotencyKey,
            image: input.image,
          });
        } catch (err: any) {
          if (err instanceof UnprocessableEntityException) {
            throw err;
          }
          this.logger.warn(
            `verify.et Telebirr failed (${err?.message}); trying local scraper fallback`,
          );
        }
      }

      try {
        const result = await verifyTelebirr(resolvedRef);
        return this.toCompleted(result);
      } catch (err: any) {
        if (err instanceof UnprocessableEntityException) throw err;
        throw new ServiceUnavailableException({
          status: 503,
          code: 'VERIFIER_UNREACHABLE',
          message:
            err?.message ||
            'Telebirr verification service is currently unreachable.',
        });
      }
    }

    // Non-Telebirr (CBE, BOA, CBE Birr, Dashen, Awash, M-Pesa, etc.) -> cheki.et primary
    const chekiTargetRef =
      bank === 'cbe' && ocrText
        ? (() => {
            const { ftRef, v2Token } = extractCbeRef(ocrText);
            return (
              v2Token ??
              (resolvedRef.includes('v2-') ? resolvedRef : ftRef ?? resolvedRef)
            );
          })()
        : resolvedRef;

    let chekiRes = await this.cheki.verify(bank, chekiTargetRef);
    if (
      chekiRes.kind === 'not_found' &&
      bank === 'cbe' &&
      chekiTargetRef.startsWith('v2-')
    ) {
      const body = chekiTargetRef.slice(3);
      const candidates = new Set<string>();
      // Underlined SMS links commonly confuse q<->g, I<->l, and O<->0 in Tesseract
      if (body.includes('g')) candidates.add(`v2-${body.replace(/g/g, 'q')}`);
      if (body.includes('q')) candidates.add(`v2-${body.replace(/q/g, 'g')}`);
      if (body.includes('l')) candidates.add(`v2-${body.replace(/l/g, 'I')}`);
      if (body.includes('I')) candidates.add(`v2-${body.replace(/I/g, 'l')}`);
      if (body.includes('0')) candidates.add(`v2-${body.replace(/0/g, 'O')}`);
      for (const candidate of [...candidates].slice(0, 4)) {
        const retry = await this.cheki.verify(bank, candidate);
        if (retry.kind === 'ok') {
          chekiRes = retry;
          break;
        }
      }
    }
    if (chekiRes.kind === 'ok') {
      return chekiRes.result;
    }
    if (chekiRes.kind === 'not_found') {
      throw new UnprocessableEntityException({
        status: 422,
        code: 'TRANSFER_NOT_VERIFIED',
        message: chekiRes.message,
        errors: { reference: 'TRANSFER_NOT_VERIFIED' },
      });
    }

    // cheki.et was unreachable / 429 / 502 -> fallback to local scrapers
    this.logger.warn(
      `cheki.et unavailable for ${bank} (${chekiRes.message}); trying scraper fallback`,
    );

    try {
      if (bank === 'cbe') {
        const { ftRef, receiptNo, v2Token } = ocrText
          ? extractCbeRef(ocrText)
          : { ftRef: resolvedRef, receiptNo: null, v2Token: null };
        const result = await verifyCbe(
          v2Token ??
            (resolvedRef.includes('v2-') ? resolvedRef : ftRef ?? resolvedRef),
          receiptNo,
        );
        return this.toCompleted(result);
      }

      if (bank === 'boa') {
        const result = await verifyBoa(resolvedRef);
        return this.toCompleted(result);
      }

      if (bank === 'cbebirr') {
        const ocrPhone =
          ocrText?.match(/\b((?:251|0)?9\d{8})\b/)?.[1] ?? null;
        const result = await verifyCbeBirr(
          resolvedRef,
          input.phoneNumber || ocrPhone,
        );
        return this.toCompleted(result);
      }
    } catch (err: any) {
      if (err instanceof UnprocessableEntityException) throw err;
      this.logger.warn(`Local scraper fallback failed for ${bank}: ${err?.message}`);
    }

    // Final fallback to verify.et if configured
    if (this.verifyEt.isEnabled()) {
      try {
        return await this.verifyEt.verifyPayment({
          bank: bank as VerifyEtBank,
          reference: resolvedRef,
          accountSuffix: input.accountSuffix,
          phoneNumber: input.phoneNumber,
          idempotencyKey: input.idempotencyKey,
          image: input.image,
        });
      } catch (err: any) {
        if (err instanceof UnprocessableEntityException) throw err;
      }
    }

    throw new ServiceUnavailableException({
      status: 503,
      code: 'VERIFIER_UNREACHABLE',
      message:
        'Bank verification services are temporarily unreachable. You can submit with the receipt photo for manual review.',
    });
  }

  // ─── Bank detection ────────────────────────────────────────────────────

  private detectBank(
    ref: string,
    bankHint?: string,
    hint?: 'TELEBIRR' | 'BANK',
  ): 'telebirr' | 'cbe' | 'boa' | string {
    const normalizedHint = bankHint?.trim().toLowerCase();
    if (normalizedHint) {
      return normalizedHint;
    }

    const upper = ref.toUpperCase().trim();

    // Telebirr: hinted as TELEBIRR, or ref doesn't start with FT
    if (hint === 'TELEBIRR') return 'telebirr';
    if (isTelebirrRef(upper)) return 'telebirr';

    // CBE: starts with FT
    if (isCbeRef(upper)) return 'cbe';

    // BoA: other formats
    if (hint === 'BANK') return 'boa';

    // Unknown — let verify.et handle it
    return 'unknown';
  }

  // ─── OCR ──────────────────────────────────────────────────────────────

  private async runOcr(buffer: Buffer): Promise<string | null> {
    try {
      const { createWorker } = await import('tesseract.js');
      const worker = await createWorker('eng');
      const { data } = await worker.recognize(buffer);
      await worker.terminate();
      return data.text ?? null;
    } catch (err) {
      this.logger.warn(`OCR failed: ${(err as Error).message}`);
      return null;
    }
  }

  private extractRefFromText(
    text: string,
    hint?: 'TELEBIRR' | 'BANK',
  ): string | null {
    // Telebirr first if hinted
    if (hint === 'TELEBIRR') {
      const t = extractTelebirrRef(text);
      if (t) return t;
    }

    // CBE FT ref
    const { ftRef } = extractCbeRef(text);
    if (ftRef) return ftRef;

    // Generic Telebirr ref
    const t = extractTelebirrRef(text);
    if (t) return t;

    // Last resort: any 8-14 char alphanumeric token
    const generic = text.match(/\b([A-Z0-9]{8,14})\b/i);
    return generic ? generic[1].toUpperCase() : null;
  }

  // ─── Adapt BankReceiptResult → VerifyEtCompleted ──────────────────────

  private toCompleted(r: BankReceiptResult): VerifyEtCompleted {
    if (!r.verified) {
      // Throw so billing.service.ts sees TRANSFER_NOT_VERIFIED
      throw new UnprocessableEntityException({
        status: 422,
        code: 'TRANSFER_NOT_VERIFIED',
        message: r.message || 'Bank could not verify this transfer.',
        errors: { reference: 'TRANSFER_NOT_VERIFIED' },
        verifyRequestId: null,
        verifyStatus: r.status,
      });
    }

    return {
      requestId: `${r.source}:${r.reference}`,
      verified: true,
      status: r.status,
      amount: r.amount,
      currency: r.currency,
      bank: r.bank,
      reference: r.reference,
      message: r.message,
      timestamp: r.timestamp ?? null,
      confirmationHistory: null,
      settlementAccountMatch: null,
      raw: r as any,
    };
  }
}
