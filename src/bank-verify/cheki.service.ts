import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { VerifyEtCompleted } from '../verify-et/verify-et.types';

export type ChekiVerifyResult =
  | { kind: 'ok'; result: VerifyEtCompleted }
  | { kind: 'not_found'; message: string }
  | { kind: 'unreachable'; message: string };

@Injectable()
export class ChekiService {
  private readonly logger = new Logger(ChekiService.name);
  private readonly baseUrl = (
    process.env.CHEKI_API_URL || 'https://cheki.et'
  ).replace(/\/+$/, '');

  async verify(bank: string, reference: string): Promise<ChekiVerifyResult> {
    const url = `${this.baseUrl}/api/verify`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bank, reference }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      const text = await res.text();
      let data: Record<string, any> = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }

      if (res.status === 429 || res.status >= 500) {
        const msg =
          data.error ||
          data.message ||
          `cheki.et returned HTTP ${res.status}`;
        this.logger.warn(`cheki.et unreachable (${res.status}): ${msg}`);
        return { kind: 'unreachable', message: msg };
      }

      if (!res.ok || data.success === false || data.verified === false) {
        const msg =
          data.error ||
          data.message ||
          `Receipt could not be verified (${res.status})`;
        if (res.status === 404 || res.status === 400 || res.status === 422) {
          return { kind: 'not_found', message: msg };
        }
        return { kind: 'unreachable', message: msg };
      }

      const amountNum =
        typeof data.amount === 'number'
          ? data.amount
          : Number.parseFloat(String(data.amount ?? '0'));

      const completed: VerifyEtCompleted = {
        requestId: `cheki:${data.reference || reference}`,
        status: 'COMPLETED',
        verified: true,
        bank: (data.bankCode || bank) as VerifyEtCompleted['bank'],
        reference: String(data.reference || reference).toUpperCase(),
        amount: Number.isFinite(amountNum) ? amountNum : null,
        currency: String(data.currency || 'ETB'),
        timestamp: data.date ?? data.timestamp ?? null,
        message: 'Verified via cheki.et',
        raw: data as any,
      };

      return { kind: 'ok', result: completed };
    } catch (err: any) {
      const msg =
        err?.name === 'AbortError'
          ? 'cheki.et request timed out'
          : err?.message || 'Failed to reach cheki.et';
      this.logger.warn(`cheki.et network error: ${msg}`);
      return { kind: 'unreachable', message: msg };
    }
  }

  /** Helper if caller wants an exception thrown directly on unreachable. */
  throwUnreachable(message: string): never {
    throw new ServiceUnavailableException({
      status: 503,
      code: 'VERIFIER_UNREACHABLE',
      message,
    });
  }
}
