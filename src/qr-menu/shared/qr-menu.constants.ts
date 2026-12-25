import { QrMenuConfigDto } from '../dto/qr-menu-config.dto';

export const DEFAULT_CONFIG: QrMenuConfigDto = {
  coverImageUrl:
    'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80',
  welcomeMessage: 'Welcome to Our Dining Room',
  subtitle:
    'Scan to explore chef specials, drinks, and place your order directly',
  wifiSsid: '',
  wifiPassword: '',
  featuredItemIds: [],
  allowGuestOrders: true,
  autoSendToKitchen: true,
  enabledDietaryTags: ['FASTING', 'VEGETARIAN', 'SPICY', 'CHEF_PICK'],
};
