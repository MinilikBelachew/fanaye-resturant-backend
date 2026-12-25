export const ROLE_LABELS: Record<string, string> = {
  OWNER_ADMIN: 'Owner / Tenant Admin',
  MANAGER: 'Manager',
  CASHIER: 'Cashier',
  WAITER: 'Waiter',
  STATION_OPERATOR: 'Station operator',
  DISPATCHER: 'Dispatcher',
  STORE_MANAGER: 'Store manager',
  FNB_MANAGER: 'F&B Manager',
  CHEF: 'Chef',
  BUTCHER: 'Butcher',
  PURCHASER: 'Purchaser',
  SUPERVISOR: 'Supervisor',
};

export const UI_ROLE_TO_CODE: Record<string, string> = {
  waiter: 'WAITER',
  manager: 'MANAGER',
  fnb_manager: 'FNB_MANAGER',
  fnbManager: 'FNB_MANAGER',
  cashier: 'CASHIER',
  owner: 'OWNER_ADMIN',
  kitchen: 'STATION_OPERATOR',
  barista: 'STATION_OPERATOR',
  cakes: 'STATION_OPERATOR',
  soft_drinks: 'STATION_OPERATOR',
  dispatcher: 'DISPATCHER',
  store_manager: 'STORE_MANAGER',
  storeManager: 'STORE_MANAGER',
  driver: 'DRIVER',
  DRIVER: 'DRIVER',
  WAITER: 'WAITER',
  MANAGER: 'MANAGER',
  CASHIER: 'CASHIER',
  OWNER_ADMIN: 'OWNER_ADMIN',
  STATION_OPERATOR: 'STATION_OPERATOR',
  DISPATCHER: 'DISPATCHER',
  STORE_MANAGER: 'STORE_MANAGER',
  FNB_MANAGER: 'FNB_MANAGER',
  receptionist: 'RECEPTIONIST',
  RECEPTIONIST: 'RECEPTIONIST',
  chef: 'CHEF',
  CHEF: 'CHEF',
  butcher: 'BUTCHER',
  BUTCHER: 'BUTCHER',
  purchaser: 'PURCHASER',
  PURCHASER: 'PURCHASER',
  supervisor: 'SUPERVISOR',
  SUPERVISOR: 'SUPERVISOR',
};

export const UI_ROLE_TO_STATION_CODE: Record<string, string> = {
  kitchen: 'KITCHEN',
  barista: 'BARISTA',
  cakes: 'CAKES',
  soft_drinks: 'SOFT_DRINKS',
};

export const WEEKDAY_ORDER = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
] as const;

export const DEFAULT_WORKING_DAYS = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
] as const;

export type DayShiftInput = { dayCode: string; shiftDefinitionId: string };
