export interface DefaultSupplierProductSeed {
  name: string;
  marketItemSlug?: string;
  marketUnitCode?: string;
  photoUrl: string;
  unitLabel: string;
  price: number;
  discountPercent?: number | null;
  discountPrice?: number | null;
  deliveryIncluded: boolean | null;
  minOrderNote?: string;
  description?: string;
  sortOrder: number;
}

export interface DefaultSupplierSeed {
  name: string;
  slug: string;
  logoUrl: string | null;
  contactPerson: string;
  phone: string;
  altPhone?: string;
  whatsapp?: string;
  email?: string;
  website?: string;
  city: string;
  area?: string;
  address?: string;
  deliveryIncluded: boolean;
  deliveryNote: string;
  adminRating: number;
  description: string;
  products: DefaultSupplierProductSeed[];
}

export const DEFAULT_SUPPLIER_SEEDS: DefaultSupplierSeed[] = [
  {
    name: 'Merxy Trading PLC',
    slug: 'merxy-trading-plc',
    logoUrl: '/images/suppliers/merxy-logo.png',
    contactPerson: 'Wholesale & Restaurant Orders Desk',
    phone: '+251 989 704 020',
    altPhone: '+251 116 661 040',
    whatsapp: '+251 984 913 933',
    email: 'order@merxytrading.com',
    website: 'https://merxytrading.com',
    city: 'Addis Ababa',
    area: 'Megenagna',
    address:
      'Flintstone Building, 1st Floor (In front of Israel Embassy), Megenagna, Addis Ababa',
    deliveryIncluded: true,
    deliveryNote:
      'Scheduled wholesale delivery in Addis Ababa from Kotebe & Debre Birhan hubs; custom bulk quotes available by phone.',
    adminRating: 4.8,
    description:
      'Ethiopian food processing, stone-milling, and wholesale distribution supplier established in 2015 (EFDA & ECAE certified). Supplies cleaned single-origin Teff, stone-milled Teff flour, pure Teff Injera, spices, and coffee.',
    products: [
      {
        name: 'Highland White Teff (Cleaned Grade A)',
        marketItemSlug: 'white-teff',
        marketUnitCode: 'quintal',
        photoUrl: '/images/inventory/teff.jpg',
        unitLabel: 'quintal (100 kg)',
        price: 11400,
        discountPercent: 5,
        deliveryIncluded: true,
        minOrderNote: 'Min 1 quintal (100 kg bag)',
        description:
          'Multi-stage machine-cleaned highland white teff ready for restaurant milling or injera prep.',
        sortOrder: 1,
      },
      {
        name: 'Stone-Milled White / Magna Teff Flour',
        marketItemSlug: 'white-teff',
        marketUnitCode: 'sack',
        photoUrl: '/images/inventory/flour.jpg',
        unitLabel: '25 kg sack',
        price: 3100,
        discountPercent: 8,
        deliveryIncluded: true,
        minOrderNote: 'Min 2 sacks (50 kg)',
        description:
          'Low-temperature stone-milled pure teff flour from the Debre Birhan facility.',
        sortOrder: 2,
      },
      {
        name: 'Fresh 100% Pure Teff Injera (Commercial Pack)',
        marketUnitCode: 'pack',
        photoUrl: '/images/inventory/injera.jpg',
        unitLabel: 'pack (20 pcs)',
        price: 560,
        discountPercent: 10,
        deliveryIncluded: true,
        minOrderNote: 'Min 5 packs (100 pcs)',
        description:
          'Hygienically baked sourdough 100% pure teff injera from the Kotebe bakery hub.',
        sortOrder: 3,
      },
      {
        name: 'Red / Brown Teff Grain (Whole Unmilled)',
        marketUnitCode: 'sack',
        photoUrl: '/images/inventory/teff.jpg',
        unitLabel: '50 kg sack',
        price: 5400,
        discountPercent: null,
        deliveryIncluded: false,
        minOrderNote: 'Kotebe pickup or arrange bulk delivery',
        description:
          'Rich brown/red teff cleaned for wholesale kitchens and bakeries.',
        sortOrder: 4,
      },
    ],
  },
  {
    name: 'ADA Food Complex Factory S.C. (Mekiya Enterprise)',
    slug: 'ada-food-complex',
    logoUrl: null,
    contactPerson:
      'Mrs. Mekiya Mamiyo (CEO) · Mr. Hamdi Kamil / Mr. Kamil Abdulkadir / Mr. Tarekegn Lingo (Sales)',
    phone: '+251 911 245 724',
    altPhone: '+251 911 200 593',
    email: 'kamil@adafoodcomplex.com',
    website: 'https://www.adafcf.com',
    city: 'Addis Ababa',
    area: 'Bole Rwanda',
    address:
      'Mekiya Enterprise Bldg, Bole Rwanda (Woreda 02), Addis Ababa · Factory: Bishoftu (CEO: +251 911 200 594 · Sales: +251 933 715 870)',
    deliveryIncluded: false,
    deliveryNote:
      'Call Executive/Sales (+251 911 245 724 or +251 933 715 870) to confirm wholesale dispatch or Bishoftu factory pickup.',
    adminRating: 4.6,
    description:
      'Major Ethiopian food complex under Mekiya Enterprise producing SHIMAK pasta & macaroni (100% durum wheat semolina), bulk wheat flour, and biscuits.',
    products: [
      {
        name: 'SHIMAK Pasta & Spaghetti (400g Commercial Carton)',
        marketUnitCode: 'carton',
        photoUrl: '/images/inventory/pasta.jpg',
        unitLabel: 'carton',
        price: 0,
        deliveryIncluded: null,
        minOrderNote: 'Call for wholesale B2B quote',
        description:
          'Hard amber durum wheat semolina pasta made at ADA Food Complex (Bishoftu).',
        sortOrder: 1,
      },
      {
        name: 'SHIMAK Macaroni Assorted Shapes',
        marketUnitCode: 'carton',
        photoUrl: '/images/inventory/pasta.jpg',
        unitLabel: 'carton',
        price: 0,
        deliveryIncluded: null,
        minOrderNote: 'Call for wholesale B2B quote',
        description: 'Industrial restaurant & catering macaroni cartons.',
        sortOrder: 2,
      },
      {
        name: 'Bulk Wheat Flour (Mill Direct)',
        marketUnitCode: 'sack',
        photoUrl: '/images/inventory/flour.jpg',
        unitLabel: '25 / 50 kg sack',
        price: 0,
        deliveryIncluded: null,
        minOrderNote: 'Call for wholesale B2B quote',
        description:
          'High-volume commercial wheat flour milled for bakeries and kitchens.',
        sortOrder: 3,
      },
      {
        name: 'ADA Assorted Commercial Biscuits',
        marketUnitCode: 'carton',
        photoUrl: '/images/inventory/dough.jpg',
        unitLabel: 'carton',
        price: 0,
        deliveryIncluded: null,
        minOrderNote: 'Call for wholesale B2B quote',
        description: 'Boxed factory-direct biscuits for hospitality & catering.',
        sortOrder: 4,
      },
    ],
  },
  {
    name: 'Anna Coffee Ethiopia',
    slug: 'anna-coffee-ethiopia',
    logoUrl: null,
    contactPerson: 'Wholesale & Café Program Desk',
    phone: '+251 905 11 13 33',
    altPhone: '090 634 3536',
    email: 'info@annacoffee.shop',
    website: 'https://annacoffeeethiopia.com',
    city: 'Addis Ababa',
    area: 'Wollo Sefer, Bole',
    address:
      'Gorgorios Square, Wollo Sefer, Bole, Addis Ababa (Daily 7:00 AM–9:00 PM)',
    deliveryIncluded: false,
    deliveryNote:
      'In-house Addis Ababa delivery ETB 120–250 by area; free pickup at Wollo Sefer flagship café; weekly/fortnightly wholesale schedules.',
    adminRating: 4.8,
    description:
      'Specialty Ethiopian Arabica coffee roaster & café serving hotels, cafes, and offices with single-origin roasted beans from Yirgacheffe, Sidama, Guji, Limu, and Jimma.',
    products: [
      {
        name: 'Yirgacheffe Single-Origin Roasted Coffee',
        photoUrl: '/images/inventory/coffee.jpg',
        unitLabel: 'roast bag',
        price: 950,
        deliveryIncluded: false,
        minOrderNote: 'Call +251 905 11 13 33 for hotel/café bulk rates',
        description:
          'Freshly roasted single-origin Yirgacheffe Arabica with weekly/biweekly café supply option.',
        sortOrder: 1,
      },
      {
        name: 'Sidama / Guji Specialty Wholesale Blend',
        photoUrl: '/images/inventory/coffee.jpg',
        unitLabel: 'roast bag',
        price: 1150,
        deliveryIncluded: false,
        minOrderNote: 'Call +251 905 11 13 33 for hotel/café bulk rates',
        description:
          'Signature espresso & pour-over roast tailored for hospitality bars.',
        sortOrder: 2,
      },
      {
        name: 'Limu / Jimma Commercial Café Roast',
        photoUrl: '/images/inventory/coffee.jpg',
        unitLabel: 'roast bag',
        price: 850,
        deliveryIncluded: false,
        minOrderNote: 'Free pickup at Wollo Sefer or paid Addis rider',
        description: 'Balanced Ethiopian roast for daily high-volume café service.',
        sortOrder: 3,
      },
    ],
  },
  {
    name: 'Arat Mekerakir Trading PLC',
    slug: 'arat-mekerakir-trading-plc',
    logoUrl: '/images/suppliers/aratmekerakir-logo.png',
    contactPerson: 'B2B Sales & Distribution Partnership',
    phone: '+251 911 231 047',
    altPhone: '+251 911 491 201',
    email: 'info@aratmekerakir.com',
    website: 'https://aratmekerakir.com',
    city: 'Addis Ababa',
    area: 'Addis Ababa (Call for Office Address)',
    address:
      'Addis Ababa — call +251 911 231 047 or 4mekerakir@gmail.com to confirm exact office location.',
    deliveryIncluded: true,
    deliveryNote:
      'Cold-chain delivery across Addis Ababa via company refrigerated vehicles and authorized agents.',
    adminRating: 4.7,
    description:
      'Established 2020 dairy processor scaling from 10,000 to 20,000 L/day, supplying hotels, cafés, and pizzerias with Mozzarella, Provolone, Gouda, butter, yoghurt, and milk.',
    products: [
      {
        name: 'Mozzarella Cheese (Pizza & Kitchen Grade)',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/cheese.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B desk for daily quote',
        description:
          'Specialty melting mozzarella crafted for pizzerias, hotels, and restaurants.',
        sortOrder: 1,
      },
      {
        name: 'Provolone & Gouda Specialty Cheeses',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/cheese.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B desk for daily quote',
        description: 'Aged & semi-hard specialty cheeses supplied on cold chain.',
        sortOrder: 2,
      },
      {
        name: 'Fresh Culinary Dairy Butter',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/butter.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B desk for daily quote',
        description: 'Chilled wholesale butter from smallholder farm milk.',
        sortOrder: 3,
      },
      {
        name: 'Pasteurized Milk & Natural Yoghurt',
        marketUnitCode: 'liter',
        photoUrl: '/images/inventory/milk.jpg',
        unitLabel: 'liter',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Cold-chain delivery for hotels & cafés',
        description: 'Daily pasteurized milk and café yoghurt supply.',
        sortOrder: 4,
      },
    ],
  },
  {
    name: 'Enate Dairy Production PLC (Enat Dairy)',
    slug: 'enat-dairy',
    logoUrl: null,
    contactPerson: 'B2B & Distribution Desk',
    phone: '+251 934 214 953',
    altPhone: '+251 925 752 505',
    email: 'info@enatdairy.com',
    website: 'https://enatdairy.com',
    city: 'Addis Ababa',
    area: 'Lideta Sub-City',
    address:
      'Head Office: Lideta Sub-City, Addis Ababa · Plant: Oromia (call +251 934 214 953 before visiting for exact building pin).',
    deliveryIncluded: true,
    deliveryNote:
      'Strict cold-chain delivery from farm collection centers to hotels, restaurants, supermarkets, and cafés.',
    adminRating: 4.6,
    description:
      'Natural Ethiopian dairy processor supplying restaurants and hotels with traditional Ayib, Ergo, Kibe butter, pasteurized milk, and yoghurt.',
    products: [
      {
        name: 'Fresh Ayib (Traditional Cottage Cheese)',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/cheese.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B line for restaurant rate',
        description:
          'Fresh mild crumbled cottage cheese made to Ethiopian food-safety standards.',
        sortOrder: 1,
      },
      {
        name: 'Traditional Ergo & Commercial Yoghurt',
        marketUnitCode: 'liter',
        photoUrl: '/images/inventory/milk.jpg',
        unitLabel: 'liter',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B line for restaurant rate',
        description: 'Traditional fermented ergo and fresh yoghurt.',
        sortOrder: 2,
      },
      {
        name: 'Traditional Butter / Kibe',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/butter.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Call B2B line for restaurant rate',
        description: 'Pure dairy butter and traditional kitchen kibe.',
        sortOrder: 3,
      },
      {
        name: 'Pasteurized Whole Milk',
        marketUnitCode: 'liter',
        photoUrl: '/images/inventory/milk.jpg',
        unitLabel: 'liter',
        price: 0,
        deliveryIncluded: true,
        minOrderNote: 'Cold-chain daily delivery',
        description: 'Safety-tested pasteurized whole milk for espresso & kitchen.',
        sortOrder: 4,
      },
    ],
  },
  {
    name: 'Bekiabe Trading PLC',
    slug: 'bekiabe-trading-plc',
    logoUrl: null,
    contactPerson: 'Commercial Kitchen Supply Desk',
    phone: '0970 32 22 23',
    email: 'info@bekiabe.com',
    website: 'https://bekiabetrading.com',
    city: 'Addis Ababa',
    area: 'Addis Ababa (Call for Office Pin)',
    address:
      'Addis Ababa (Mon–Fri 8:00 AM–6:00 PM) · Call 0970 32 22 23 before visiting for exact building location.',
    deliveryIncluded: true,
    deliveryNote:
      'Morning wholesale kitchen deliveries across Addis Ababa; confirm minimum order by phone.',
    adminRating: 4.7,
    description:
      'Wholesale B2B kitchen & bakery ingredient distributor supplying 22+ essentials including flour, sugar, cooking oil, butter, margarine, yeast, cocoa, and flavorings.',
    products: [
      {
        name: 'Premium Wheat Flour',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/flour.jpg',
        unitLabel: 'kg',
        price: 45,
        deliveryIncluded: true,
        minOrderNote: 'Bulk wholesale kitchen bags available',
        description: 'Commercial bakery & kitchen wheat flour.',
        sortOrder: 1,
      },
      {
        name: 'Fine Sugar',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/sugar.jpg',
        unitLabel: 'kg',
        price: 55,
        deliveryIncluded: true,
        minOrderNote: 'Commercial wholesale sacks available',
        description: 'Fine granulated sugar for pastry, tea/coffee, and kitchens.',
        sortOrder: 2,
      },
      {
        name: 'Cooking Oil (Wholesale)',
        marketItemSlug: 'cooking-oil',
        marketUnitCode: 'liter',
        photoUrl: '/images/inventory/oil.jpg',
        unitLabel: 'liter',
        price: 120,
        deliveryIncluded: true,
        minOrderNote: 'Compare per liter against 5L Market Avg',
        description: 'Refined cooking oil for commercial fryers & line prep.',
        sortOrder: 3,
      },
      {
        name: 'Margarine & Instant Yeast',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/yeast.jpg',
        unitLabel: 'kg',
        price: 180,
        deliveryIncluded: true,
        description: 'Commercial pastry margarine and baker yeast.',
        sortOrder: 4,
      },
      {
        name: 'Culinary Butter',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/butter.jpg',
        unitLabel: 'kg',
        price: 250,
        deliveryIncluded: true,
        description: 'Bulk kitchen & bakery butter.',
        sortOrder: 5,
      },
      {
        name: 'Cocoa Powder',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/cocoa.jpg',
        unitLabel: 'kg',
        price: 420,
        deliveryIncluded: true,
        description: 'Commercial cocoa powder for bakery & beverage bars.',
        sortOrder: 6,
      },
    ],
  },
  {
    name: 'Addis Chicken PLC',
    slug: 'addis-chicken-plc',
    logoUrl: null,
    contactPerson: 'Main Business Sales & Bole Outlet',
    phone: '+251 929 337 331',
    altPhone: '+251 90 411 7623',
    city: 'Addis Ababa',
    area: 'Bole',
    address:
      'Addis Ababa (Bole shop reported · Call +251 929 337 331 to confirm active plant/office pin before visiting).',
    deliveryIncluded: false,
    deliveryNote:
      'Call +251 929 337 331 or Bole shop (+251 90 411 7623) to confirm stock, wholesale pricing, and delivery/pickup.',
    adminRating: 4.4,
    description:
      'Integrated poultry enterprise processing whole broiler chicken, breast cuts, seasoned wings, chicken burger patties, and nuggets for restaurants and burger houses.',
    products: [
      {
        name: 'Chicken Burger Patties & Nuggets',
        marketUnitCode: 'pack',
        photoUrl: '/images/inventory/chicken.jpg',
        unitLabel: 'pack',
        price: 0,
        deliveryIncluded: false,
        minOrderNote: 'Call main desk to verify active availability & quote',
        description: 'Ready-to-cook commercial burger patties and nuggets.',
        sortOrder: 1,
      },
      {
        name: 'Whole Broiler Chicken',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/chicken.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: false,
        minOrderNote: 'Call for wholesale rate',
        description: 'Cleaned whole chicken processed for kitchen service.',
        sortOrder: 2,
      },
      {
        name: 'Seasoned Chicken Wings & Drummets',
        marketUnitCode: 'pack',
        photoUrl: '/images/inventory/chicken.jpg',
        unitLabel: 'pack',
        price: 0,
        deliveryIncluded: false,
        minOrderNote: 'Call for wholesale rate',
        description: 'Portioned wings and drummets for fast casual kitchens.',
        sortOrder: 3,
      },
      {
        name: 'Boneless Chicken Breast',
        marketUnitCode: 'kg',
        photoUrl: '/images/inventory/chicken.jpg',
        unitLabel: 'kg',
        price: 0,
        deliveryIncluded: false,
        minOrderNote: 'Call for wholesale rate',
        description: 'Trimmed skinless chicken breast fillets.',
        sortOrder: 4,
      },
    ],
  },
];
