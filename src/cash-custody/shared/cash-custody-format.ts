import { Prisma } from '@prisma/client';
import { CashDropDto } from '../dto/cash-drop-response.dto';

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function parseStatuses(raw?: string): string[] | null {
  if (!raw?.trim()) return null;
  const statuses = raw
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  return statuses.length > 0 ? statuses : null;
}

export function toDropDto(drop: {
  id: string;
  declaredAmount: Prisma.Decimal;
  currencyCode: string;
  status: string;
  initiatedAt: Date;
  countedAmount: Prisma.Decimal | null;
  receivedAt: Date | null;
  resolutionAmount: Prisma.Decimal | null;
  version: number;
  businessDate?: Date;
}): CashDropDto {
  return {
    cashDropId: drop.id,
    declaredAmount: money(drop.declaredAmount),
    currencyCode: drop.currencyCode,
    status: drop.status,
    initiatedAt: drop.initiatedAt,
    countedAmount: drop.countedAmount ? money(drop.countedAmount) : null,
    receivedAt: drop.receivedAt,
    resolutionAmount: drop.resolutionAmount
      ? money(drop.resolutionAmount)
      : null,
    version: drop.version,
    businessDate: drop.businessDate
      ? drop.businessDate.toISOString().slice(0, 10)
      : undefined,
  };
}
