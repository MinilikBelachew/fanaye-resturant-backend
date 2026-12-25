import { PLATFORM_ROLE_CODE } from '../../identity/identity.constants';

/** Roles allowed to read menu engineering analytics. */
export const MENU_ENGINEERING_ROLES = [
  'OWNER_ADMIN',
  'MANAGER',
  'FNB_MANAGER',
  PLATFORM_ROLE_CODE,
];

/** Order item states that should not count as a sale. */
export const NON_SALE_STATES = ['CANCELLED', 'CANNOT_PREPARE'];

/** Kasavana–Smith popularity rule: an item must beat 70% of an equal share. */
export const POPULARITY_RULE = 0.7;

export const DEFAULT_PERIOD_DAYS = 30;
export const DEFAULT_TARGET_FOOD_COST_PERCENT = 30;
export const DEFAULT_FOOD_COST_ALERT_PERCENT = 35;

/** Periods longer than this are bucketed by week instead of by day. */
export const DAILY_BUCKET_MAX_DAYS = 60;

/** Ingredient cost jumps above this % are surfaced as spikes. */
export const COST_SPIKE_THRESHOLD_PERCENT = 5;

/** Upper bound for the usage-variance shrink factor to avoid absurd values. */
export const SHRINK_FACTOR_CAP = 3;

/** How many ranked entries each summary list carries. */
export const SUMMARY_LIST_SIZE = 5;

export const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Ledger entry types used to derive the usage-variance shrink factor. */
export const THEORETICAL_USAGE_TYPE = 'SALE_DEPLETE';
export const WASTE_TYPE = 'WASTE';
export const COUNT_ADJUST_TYPE = 'COUNT_ADJUST';
