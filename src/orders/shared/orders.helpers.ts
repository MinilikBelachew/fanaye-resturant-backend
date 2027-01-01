import { UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfirmedOrderItemDto } from '../dto/order-response.dto';

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function itemError(index: number, code: string): UnprocessableEntityException {
  return new UnprocessableEntityException({
    status: 422,
    code,
    errors: { items: { [index]: { menuItemId: code } } },
  });
}

export function toItemDto(item: {
  id: string;
  itemNameSnapshot: string;
  quantity: number;
  unitPriceSnapshot: Prisma.Decimal;
  currencyCode: string;
  state: string;
  version: number;
  servedAt: Date | null;
  queuedAt?: Date | null;
  confirmedAt?: Date | null;
  delayAlertSentAt?: Date | null;
  expectedPrepMinutesSnapshot?: number | null;
  currentPreparationStationId: string | null;
  stationNameSnapshot: string;
  specialInstruction: string | null;
  modifiers: Array<{
    optionNameSnapshot: string;
    priceDeltaSnapshot: Prisma.Decimal;
  }>;
}): ConfirmedOrderItemDto {
  const queued = item.queuedAt ?? item.confirmedAt;
  const targetMin = item.expectedPrepMinutesSnapshot ?? 15;
  const isDelayed =
    Boolean(item.delayAlertSentAt) ||
    (['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'].includes(item.state) &&
      queued != null &&
      Date.now() - queued.getTime() > targetMin * 60_000);

  return {
    orderItemId: item.id,
    itemName: item.itemNameSnapshot,
    quantity: item.quantity,
    unitPrice: money(item.unitPriceSnapshot),
    currencyCode: item.currencyCode,
    state: item.state,
    version: item.version,
    servedAt: item.servedAt,
    stationId: item.currentPreparationStationId,
    stationName: item.stationNameSnapshot,
    specialInstruction: item.specialInstruction,
    delayed: isDelayed,
    modifiers: item.modifiers.map((entry) => ({
      name: entry.optionNameSnapshot,
      priceDelta: money(entry.priceDeltaSnapshot),
    })),
  };
}
