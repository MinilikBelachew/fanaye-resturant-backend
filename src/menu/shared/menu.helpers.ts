import { Prisma } from '@prisma/client';
import { AdminModifierGroupDto } from '../dto/menu-item-response.dto';

export function money(value: Prisma.Decimal | number | string): string {
  return new Prisma.Decimal(value).toFixed(2);
}

export function toModifierGroupDto(assignment: {
  minSelectionsOverride: number | null;
  maxSelectionsOverride: number | null;
  requiredOverride: boolean | null;
  group: {
    id: string;
    name: string;
    requiredDefault: boolean;
    minSelections: number;
    maxSelections: number;
    options: Array<{
      id: string;
      name: string;
      priceDelta: Prisma.Decimal;
      currencyCode: string;
    }>;
  };
}): AdminModifierGroupDto {
  const min =
    assignment.minSelectionsOverride ?? assignment.group.minSelections;
  const max =
    assignment.maxSelectionsOverride ?? assignment.group.maxSelections;
  const required =
    assignment.requiredOverride ?? assignment.group.requiredDefault;
  const kind: AdminModifierGroupDto['kind'] =
    required && max === 1
      ? 'choice'
      : assignment.group.options.some((option) =>
            option.name.toLowerCase().startsWith('no '),
          ) || assignment.group.name.toLowerCase().includes('hold')
        ? 'included'
        : 'extra';

  return {
    id: assignment.group.id,
    name: assignment.group.name,
    kind,
    minSelections: min,
    maxSelections: max,
    required,
    options: assignment.group.options.map((option) => ({
      id: option.id,
      name: option.name,
      priceDelta: money(option.priceDelta),
      currencyCode: option.currencyCode,
    })),
  };
}
