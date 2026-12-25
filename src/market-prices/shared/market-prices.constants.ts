import { PLATFORM_ROLE_CODE } from '../../identity/identity.constants';

export const SUPER_ADMIN_ROLES = new Set([
  PLATFORM_ROLE_CODE,
  'PLATFORM_ADMIN',
  'SUPER_ADMIN',
]);

export const MARKET_REPORTER_PERMISSIONS_CATALOG = [
  {
    code: 'market.prices.update',
    label: 'Update Market Prices',
    description: 'Post and update daily prices for items across marketplaces.',
  },
  {
    code: 'market.items.manage',
    label: 'Manage Market Items',
    description: 'Create, edit, feature, or archive market goods (e.g. Red Onion, Cooking Oil).',
  },
  {
    code: 'market.locations.manage',
    label: 'Manage Marketplaces, Categories & Units',
    description: 'Add or edit marketplaces (gebeya), categories, and units.',
  },
] as const;
