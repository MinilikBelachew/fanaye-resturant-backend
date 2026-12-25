import {
  BadRequestException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { calendarYmd } from '../../common/business-date';
import {
  FinanceDirection,
  FinancePeriod,
} from '../dto/finance.dto';
import { MS_PER_DAY, money, ymd } from './finance-constants';

@Injectable()
export class FinanceHelpersService {
  // ---------------------------------------------------------------------------
  // Date + value helpers
  // ---------------------------------------------------------------------------

  resolveRange(query: {
    period?: FinancePeriod;
    date?: string;
    from?: string;
    to?: string;
  }): { from: Date; to: Date } {
    if (query.from && query.to) {
      const from = this.parseYmd(query.from);
      const to = this.parseYmd(query.to);
      if (from.getTime() > to.getTime()) {
        return { from: to, to: from };
      }
      return { from, to };
    }

    const anchorYmd = query.date ?? calendarYmd();
    const to = this.parseYmd(anchorYmd);
    const period = query.period ?? FinancePeriod.DAY;

    if (period === FinancePeriod.DAY) {
      return { from: to, to };
    }
    if (period === FinancePeriod.WEEK) {
      return { from: new Date(to.getTime() - 6 * MS_PER_DAY), to };
    }
    return { from: new Date(to.getTime() - 29 * MS_PER_DAY), to };
  }

  parseYmd(value: string): Date {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Invalid date: ${value}`);
    }
    return parsed;
  }

  parseDirectionOptional(raw?: string): FinanceDirection | undefined {
    if (!raw) return undefined;
    const value = raw.toUpperCase();
    if (value === 'INCOME' || value === 'EXPENSE') {
      return value as FinanceDirection;
    }
    throw new UnprocessableEntityException({
      status: 422,
      errors: { direction: 'invalid' },
    });
  }

  codeFromName(name: string): string {
    const base = name
      .normalize('NFKD')
      .replace(/[^\w\s]/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .toUpperCase()
      .slice(0, 36);
    return base || 'CUSTOM';
  }

  toEntryDto(entry: {
    id: string;
    direction: string;
    branchId: string;
    businessDate: Date;
    categoryId: string | null;
    label: string;
    amount: Prisma.Decimal;
    currencyCode: string;
    settledVia: string;
    counterparty: string | null;
    note: string | null;
    receiptFileId: string | null;
    status: string;
    version: number;
  }) {
    return {
      id: entry.id,
      direction: entry.direction as FinanceDirection,
      branchId: entry.branchId,
      businessDate: ymd(entry.businessDate),
      categoryId: entry.categoryId,
      label: entry.label,
      amount: money(Number(entry.amount)),
      currencyCode: entry.currencyCode,
      settledVia: entry.settledVia,
      counterparty: entry.counterparty,
      note: entry.note,
      receiptFileId: entry.receiptFileId,
      status: entry.status,
      version: entry.version,
    };
  }

  // ---------------------------------------------------------------------------
  // Date + value helpers
  // ---------------------------------------------------------------------------
}
