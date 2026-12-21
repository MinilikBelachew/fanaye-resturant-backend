import { Prisma } from '@prisma/client';

export const TIMED_ADJUSTMENT_KINDS = [
  'PERCENT_OFF',
  'PERCENT_ON',
  'AMOUNT_OFF',
  'AMOUNT_ON',
  'FIXED_PRICE',
] as const;
export type TimedAdjustmentKind = (typeof TIMED_ADJUSTMENT_KINDS)[number];

export const TIMED_SCHEDULE_KINDS = ['RECURRING', 'ONE_OFF'] as const;
export type TimedScheduleKind = (typeof TIMED_SCHEDULE_KINDS)[number];

export const TIMED_SCOPE_KINDS = ['ALL_ITEMS', 'CATEGORIES', 'ITEMS'] as const;
export type TimedScopeKind = (typeof TIMED_SCOPE_KINDS)[number];

export const TIMED_RULE_STATUSES = [
  'DRAFT',
  'ACTIVE',
  'PAUSED',
  'ENDED',
] as const;
export type TimedRuleStatus = (typeof TIMED_RULE_STATUSES)[number];

export type TimedPriceRuleTarget = {
  fixedPrice?: Prisma.Decimal | number | string | null;
  menuItemId: string | null;
  menuCategoryId: string | null;
};

export type TimedPriceRuleLike = {
  id: string;
  name: string;
  status: TimedRuleStatus;
  scheduleKind: TimedScheduleKind;
  daysOfWeek: number[];
  startLocalTime: Date | string | null;
  endLocalTime: Date | string | null;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
  adjustmentKind: TimedAdjustmentKind;
  adjustmentValue: Prisma.Decimal | number | string;
  scopeKind: TimedScopeKind;
  priority: number;
  updatedAt: Date | string;
  targets: TimedPriceRuleTarget[];
};

export function asTimedScheduleKind(value: string): TimedScheduleKind {
  return (TIMED_SCHEDULE_KINDS as readonly string[]).includes(value)
    ? (value as TimedScheduleKind)
    : 'RECURRING';
}

export function asTimedAdjustmentKind(value: string): TimedAdjustmentKind {
  return (TIMED_ADJUSTMENT_KINDS as readonly string[]).includes(value)
    ? (value as TimedAdjustmentKind)
    : 'PERCENT_OFF';
}

export function asTimedScopeKind(value: string): TimedScopeKind {
  return (TIMED_SCOPE_KINDS as readonly string[]).includes(value)
    ? (value as TimedScopeKind)
    : 'ALL_ITEMS';
}

export function asTimedRuleStatus(value: string): TimedRuleStatus {
  return (TIMED_RULE_STATUSES as readonly string[]).includes(value)
    ? (value as TimedRuleStatus)
    : 'DRAFT';
}

export type ResolvedTimedPrice = {
  unitPrice: Prisma.Decimal;
  priceRuleId: string | null;
  priceRuleName: string | null;
};

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function toDecimal(value: Prisma.Decimal | number | string): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

function floorMoney(value: Prisma.Decimal): Prisma.Decimal {
  const zero = new Prisma.Decimal(0);
  const rounded = value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return rounded.lt(zero) ? zero : rounded;
}

/** Minutes since local midnight from a Prisma @db.Time value or HH:mm string. */
export function localTimeToMinutes(
  value: Date | string | null | undefined,
): number {
  if (value == null) return 0;
  if (typeof value === 'string') {
    const m = value.match(/(\d{1,2}):(\d{2})/);
    if (!m) return 0;
    return Number(m[1]) * 60 + Number(m[2]);
  }
  return value.getUTCHours() * 60 + value.getUTCMinutes();
}

export function zonedClock(
  now: Date,
  timeZone: string,
): { isoWeekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || 'Africa/Addis_Ababa',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return {
    isoWeekday: WEEKDAY_TO_ISO[weekday] ?? 1,
    minutes: hour * 60 + minute,
  };
}

export function isRecurringWindowActive(
  now: Date,
  timeZone: string,
  daysOfWeek: number[],
  startLocalTime: Date | string | null,
  endLocalTime: Date | string | null,
): boolean {
  if (!daysOfWeek?.length) return false;
  const start = localTimeToMinutes(startLocalTime);
  const end = localTimeToMinutes(endLocalTime);
  const { isoWeekday, minutes } = zonedClock(now, timeZone);

  if (start === end) {
    // Full-day window on matching days
    return daysOfWeek.includes(isoWeekday);
  }

  if (start < end) {
    // Same-day window e.g. 16:00–18:00
    return daysOfWeek.includes(isoWeekday) && minutes >= start && minutes < end;
  }

  // Overnight e.g. 22:00–02:00: active on start day from start→midnight,
  // or on end day from midnight→end (previous calendar day must be in daysOfWeek).
  if (minutes >= start) {
    return daysOfWeek.includes(isoWeekday);
  }
  if (minutes < end) {
    const prev = isoWeekday === 1 ? 7 : isoWeekday - 1;
    return daysOfWeek.includes(prev);
  }
  return false;
}

export function isOneOffWindowActive(
  now: Date,
  startsAt: Date | string | null,
  endsAt: Date | string | null,
): boolean {
  if (!startsAt || !endsAt) return false;
  const start = new Date(startsAt).getTime();
  const end = new Date(endsAt).getTime();
  const t = now.getTime();
  return t >= start && t < end;
}

export function ruleIsActiveAt(
  rule: TimedPriceRuleLike,
  now: Date,
  timeZone: string,
): boolean {
  if (rule.status !== 'ACTIVE') return false;
  if (rule.scheduleKind === 'ONE_OFF') {
    return isOneOffWindowActive(now, rule.startsAt, rule.endsAt);
  }
  return isRecurringWindowActive(
    now,
    timeZone,
    rule.daysOfWeek ?? [],
    rule.startLocalTime,
    rule.endLocalTime,
  );
}

export function ruleAppliesToItem(
  rule: TimedPriceRuleLike,
  menuItemId: string,
  menuCategoryId: string | null | undefined,
): boolean {
  if (rule.scopeKind === 'ALL_ITEMS') return true;
  if (rule.scopeKind === 'ITEMS') {
    return rule.targets.some((t) => t.menuItemId === menuItemId);
  }
  if (rule.scopeKind === 'CATEGORIES') {
    if (!menuCategoryId) return false;
    return rule.targets.some((t) => t.menuCategoryId === menuCategoryId);
  }
  return false;
}

export function applyTimedAdjustment(
  basePrice: Prisma.Decimal | number | string,
  kind: TimedAdjustmentKind,
  value: Prisma.Decimal | number | string,
): Prisma.Decimal {
  const base = toDecimal(basePrice);
  const amount = toDecimal(value);

  switch (kind) {
    case 'PERCENT_OFF':
      return floorMoney(base.mul(new Prisma.Decimal(1).minus(amount.div(100))));
    case 'PERCENT_ON':
      return floorMoney(base.mul(new Prisma.Decimal(1).plus(amount.div(100))));
    case 'AMOUNT_OFF':
      return floorMoney(base.minus(amount));
    case 'AMOUNT_ON':
      return floorMoney(base.plus(amount));
    case 'FIXED_PRICE':
      return floorMoney(amount);
    default: {
      const _exhaustive: never = kind;
      return floorMoney(base);
      void _exhaustive;
    }
  }
}

export function pickBestTimedRule(
  rules: TimedPriceRuleLike[],
  menuItemId: string,
  menuCategoryId: string | null | undefined,
  now: Date,
  timeZone: string,
): TimedPriceRuleLike | null {
  const matches = rules.filter(
    (rule) =>
      ruleIsActiveAt(rule, now, timeZone) &&
      ruleAppliesToItem(rule, menuItemId, menuCategoryId),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });
  const best = matches[0];
  if (best.scopeKind === 'ITEMS') {
    // The legacy fixedPrice column stores the override in the rule's own units.
    const price = best.targets.find(
      (t) => t.menuItemId === menuItemId,
    )?.fixedPrice;
    if (price != null) return { ...best, adjustmentValue: price };
  }
  return best;
}

/**
 * VIP and timed never stack: VIP seating uses VIP only;
 * otherwise apply the best active timed rule (if any).
 */
export function resolveUnitPrice(args: {
  currentPrice: Prisma.Decimal | number | string;
  isVip: boolean;
  itemVipPercent: Prisma.Decimal | number | string | null | undefined;
  defaultVipPercent: Prisma.Decimal | number | string | null | undefined;
  rules: TimedPriceRuleLike[];
  menuItemId: string;
  menuCategoryId: string | null | undefined;
  now?: Date;
  timeZone: string;
  resolveVip: (
    currentPrice: Prisma.Decimal | number | string,
    effectiveVip: boolean,
    itemVipPercent: Prisma.Decimal | number | string | null | undefined,
    defaultVipPercent: Prisma.Decimal | number | string | null | undefined,
  ) => Prisma.Decimal;
}): ResolvedTimedPrice {
  const now = args.now ?? new Date();
  if (args.isVip) {
    return {
      unitPrice: args.resolveVip(
        args.currentPrice,
        true,
        args.itemVipPercent,
        args.defaultVipPercent,
      ),
      priceRuleId: null,
      priceRuleName: null,
    };
  }

  const rule = pickBestTimedRule(
    args.rules,
    args.menuItemId,
    args.menuCategoryId,
    now,
    args.timeZone,
  );
  if (!rule) {
    return {
      unitPrice: floorMoney(toDecimal(args.currentPrice)),
      priceRuleId: null,
      priceRuleName: null,
    };
  }

  return {
    unitPrice: applyTimedAdjustment(
      args.currentPrice,
      rule.adjustmentKind,
      rule.adjustmentValue,
    ),
    priceRuleId: rule.id,
    priceRuleName: rule.name,
  };
}
