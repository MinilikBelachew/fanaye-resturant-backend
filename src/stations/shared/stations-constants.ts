export const DEFAULT_STATES = [
  'WAITING_BUTCHER',
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'CANNOT_PREPARE',
];

export const ACTIVE_COOKING = ['QUEUED', 'ACKNOWLEDGED', 'IN_PREPARATION'];
export const WAITING_BUTCHER = 'WAITING_BUTCHER';
/** Station queue only returns tickets queued within this window. */
export const QUEUE_WINDOW_HOURS = 24;
/** Hard cap so a bad day can't ship thousands of rows to the KDS. */
export const QUEUE_MAX_ITEMS = 300;
/** Hard stale threshold — ticket belongs under Exceptions, not a live rush. */
export const STALE_EXCEPTION_SECONDS = 4 * 60 * 60;
export const HISTORY_STATES = [
  'QUEUED',
  'ACKNOWLEDGED',
  'IN_PREPARATION',
  'READY',
  'SERVED',
  'CANCELLED',
  'CANNOT_PREPARE',
];
