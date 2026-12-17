import { PrismaClient } from '@prisma/client';
import { BRANCHES, MENU_DISHES, TENANT_ID } from './catalog';
import { id } from './ids';

export const INVENTORY_CATEGORIES = [
  {
    code: 'ETHIOPIAN_SPICES',
    name: 'Ethiopian Staples & Spices',
    amharicName: 'የኢትዮጵያ እህሎች እና ቅመሞች',
    description:
      'Traditional grains, spices, butters, and flatbreads (Teff, Injera, Berbere, Shiro, Mitmita, etc.)',
    sortOrder: 1,
  },
  {
    code: 'MEAT_POULTRY',
    name: 'Meat & Poultry',
    amharicName: 'ስጋ እና ዶሮ',
    description: 'Prime beef cuts, butchered poultry, minced meats, and lamb',
    sortOrder: 2,
  },
  {
    code: 'FISH_SEAFOOD',
    name: 'Fish & Seafood',
    amharicName: 'ዓሳ እና የባህር ምግቦች',
    description: 'Fresh tilapia, Lake Tana fish fillets, salmon, and seafood',
    sortOrder: 3,
  },
  {
    code: 'PRODUCE',
    name: 'Fresh Produce & Vegetables',
    amharicName: 'ትኩስ አትክልትና ፍራፍሬ',
    description:
      'Fresh vegetables, tubers, aromatics, herbs, and citrus (Onion, Garlic, Tomato, Gomen, etc.)',
    sortOrder: 4,
  },
  {
    code: 'DAIRY_EGGS',
    name: 'Dairy & Eggs',
    amharicName: 'የወተት ተዋጽኦ እና እንቁላል',
    description:
      'Pasteurized milk, cream, cheeses, table butter, and fresh eggs',
    sortOrder: 5,
  },
  {
    code: 'DRY_GOODS',
    name: 'Grains, Flours & Dry Goods',
    amharicName: 'እህሎች፣ ዱቄት እና ጥራጥሬ',
    description:
      'Flours, white and basmati rice, lentils, dry beans, sugar, salt, and pasta',
    sortOrder: 6,
  },
  {
    code: 'OILS_CONDIMENTS',
    name: 'Oils, Sauces & Condiments',
    amharicName: 'ዘይት፣ ማጣፈጫ እና መረቆች',
    description:
      'Vegetable cooking oils, olive oils, tomato pastes, soy sauces, vinegars, and condiments',
    sortOrder: 7,
  },
  {
    code: 'BAKERY',
    name: 'Bakery & Bread',
    amharicName: 'ዳቦ እና ኬክ',
    description:
      'Freshly baked sandwich breads, buns, baguettes, and bakery ingredients',
    sortOrder: 8,
  },
  {
    code: 'BEVERAGES',
    name: 'Coffee, Tea & Beverages',
    amharicName: 'ቡና፣ ሻይ እና መጠጦች',
    description:
      'Single-origin green and roasted coffee beans, black and herbal teas, and honey',
    sortOrder: 9,
  },
];

/** Demo SKUs for Mama's Kitchen — stocked at every branch store + main warehouse. */
const DEMO_INGREDIENTS: Array<{
  key: string;
  name: string;
  unit: string;
  categoryCode: string;
  unitCost: number;
  parLevel: number;
  /** Qty at each branch store */
  branchQty: number;
  /** Qty at main warehouse */
  mainQty: number;
}> = [
  {
    key: 'beef-cubes',
    name: 'Beef Cubes',
    unit: 'kg',
    categoryCode: 'MEAT_POULTRY',
    unitCost: 680,
    parLevel: 15,
    branchQty: 25,
    mainQty: 80,
  },
  {
    key: 'kitfo-beef',
    name: 'Kitfo Beef (lean)',
    unit: 'kg',
    categoryCode: 'MEAT_POULTRY',
    unitCost: 720,
    parLevel: 10,
    branchQty: 18,
    mainQty: 50,
  },
  {
    key: 'niter-kibbeh',
    name: 'Niter Kibbeh',
    unit: 'kg',
    categoryCode: 'ETHIOPIAN_SPICES',
    unitCost: 450,
    parLevel: 5,
    branchQty: 8,
    mainQty: 30,
  },
  {
    key: 'mitmita',
    name: 'Mitmita',
    unit: 'kg',
    categoryCode: 'ETHIOPIAN_SPICES',
    unitCost: 380,
    parLevel: 2,
    branchQty: 3,
    mainQty: 12,
  },
  {
    key: 'berbere',
    name: 'Berbere',
    unit: 'kg',
    categoryCode: 'ETHIOPIAN_SPICES',
    unitCost: 320,
    parLevel: 3,
    branchQty: 5,
    mainQty: 20,
  },
  {
    key: 'shiro-powder',
    name: 'Shiro Powder',
    unit: 'kg',
    categoryCode: 'ETHIOPIAN_SPICES',
    unitCost: 180,
    parLevel: 8,
    branchQty: 12,
    mainQty: 40,
  },
  {
    key: 'onion',
    name: 'Onion',
    unit: 'kg',
    categoryCode: 'PRODUCE',
    unitCost: 45,
    parLevel: 20,
    branchQty: 35,
    mainQty: 100,
  },
  {
    key: 'tomato',
    name: 'Tomato',
    unit: 'kg',
    categoryCode: 'PRODUCE',
    unitCost: 55,
    parLevel: 15,
    branchQty: 22,
    mainQty: 60,
  },
  {
    key: 'cooking-oil',
    name: 'Cooking Oil',
    unit: 'L',
    categoryCode: 'OILS_CONDIMENTS',
    unitCost: 210,
    parLevel: 10,
    branchQty: 18,
    mainQty: 60,
  },
  {
    key: 'injera',
    name: 'Injera',
    unit: 'pcs',
    categoryCode: 'ETHIOPIAN_SPICES',
    unitCost: 15,
    parLevel: 80,
    branchQty: 120,
    mainQty: 0,
  },
  {
    key: 'burger-patty',
    name: 'Burger Patty',
    unit: 'pcs',
    categoryCode: 'MEAT_POULTRY',
    unitCost: 95,
    parLevel: 40,
    branchQty: 60,
    mainQty: 200,
  },
  {
    key: 'burger-bun',
    name: 'Burger Bun',
    unit: 'pcs',
    categoryCode: 'BAKERY',
    unitCost: 18,
    parLevel: 40,
    branchQty: 70,
    mainQty: 200,
  },
  {
    key: 'lettuce',
    name: 'Lettuce',
    unit: 'kg',
    categoryCode: 'PRODUCE',
    unitCost: 80,
    parLevel: 4,
    branchQty: 6,
    mainQty: 15,
  },
  {
    key: 'coffee-beans',
    name: 'Roasted Coffee Beans',
    unit: 'kg',
    categoryCode: 'BEVERAGES',
    unitCost: 650,
    parLevel: 5,
    branchQty: 8,
    mainQty: 40,
  },
  {
    key: 'fresh-milk',
    name: 'Fresh Milk',
    unit: 'L',
    categoryCode: 'DAIRY_EGGS',
    unitCost: 85,
    parLevel: 20,
    branchQty: 30,
    mainQty: 80,
  },
  {
    key: 'chocolate-cake',
    name: 'Chocolate Cake Slice',
    unit: 'pcs',
    categoryCode: 'BAKERY',
    unitCost: 45,
    parLevel: 20,
    branchQty: 28,
    mainQty: 0,
  },
  {
    key: 'cola-can',
    name: 'Cola Can',
    unit: 'pcs',
    categoryCode: 'BEVERAGES',
    unitCost: 22,
    parLevel: 48,
    branchQty: 96,
    mainQty: 240,
  },
];

/** dish key → recipe lines (ingredient key + qty per serving) */
const DEMO_RECIPES: Record<
  string,
  Array<{ ingredientKey: string; qty: number }>
> = {
  tibs: [
    { ingredientKey: 'beef-cubes', qty: 0.25 },
    { ingredientKey: 'onion', qty: 0.08 },
    { ingredientKey: 'berbere', qty: 0.015 },
    { ingredientKey: 'cooking-oil', qty: 0.03 },
    { ingredientKey: 'injera', qty: 2 },
  ],
  kitfo: [
    { ingredientKey: 'kitfo-beef', qty: 0.22 },
    { ingredientKey: 'niter-kibbeh', qty: 0.03 },
    { ingredientKey: 'mitmita', qty: 0.01 },
    { ingredientKey: 'injera', qty: 2 },
  ],
  shiro: [
    { ingredientKey: 'shiro-powder', qty: 0.08 },
    { ingredientKey: 'onion', qty: 0.06 },
    { ingredientKey: 'cooking-oil', qty: 0.025 },
    { ingredientKey: 'injera', qty: 2 },
  ],
  burger: [
    { ingredientKey: 'burger-patty', qty: 1 },
    { ingredientKey: 'burger-bun', qty: 1 },
    { ingredientKey: 'lettuce', qty: 0.03 },
    { ingredientKey: 'tomato', qty: 0.04 },
  ],
  macchiato: [
    { ingredientKey: 'coffee-beans', qty: 0.018 },
    { ingredientKey: 'fresh-milk', qty: 0.08 },
  ],
  latte: [
    { ingredientKey: 'coffee-beans', qty: 0.018 },
    { ingredientKey: 'fresh-milk', qty: 0.22 },
  ],
  cake: [{ ingredientKey: 'chocolate-cake', qty: 1 }],
  cola: [{ ingredientKey: 'cola-can', qty: 1 }],
};

export async function seedInventory(prisma: PrismaClient) {
  console.log('Seeding Inventory System for tenant:', TENANT_ID);

  // 1. Central Warehouse Location
  const mainWarehouse = await prisma.inventoryLocation.upsert({
    where: {
      tenantId_code: {
        tenantId: TENANT_ID,
        code: 'MAIN',
      },
    },
    update: {
      name: 'Main Central Warehouse',
      type: 'MAIN_WAREHOUSE',
      status: 'ACTIVE',
      isDefault: true,
    },
    create: {
      id: id('inventory-location:main-warehouse'),
      tenantId: TENANT_ID,
      code: 'MAIN',
      name: 'Main Central Warehouse',
      type: 'MAIN_WAREHOUSE',
      status: 'ACTIVE',
      isDefault: true,
    },
  });
  console.log(`✓ Main Warehouse: ${mainWarehouse.name} (${mainWarehouse.id})`);

  // 2. Branch Store Locations
  const branchStores: Array<{ branchId: string; locationId: string }> = [];
  for (const branch of BRANCHES) {
    const storeCode = `BRANCH_${branch.displayCode}`.slice(0, 40);
    const store = await prisma.inventoryLocation.upsert({
      where: {
        tenantId_code: {
          tenantId: TENANT_ID,
          code: storeCode,
        },
      },
      update: {
        name: `${branch.name} Store`,
        type: 'BRANCH_STORE',
        branchId: branch.id,
        status: 'ACTIVE',
        isDefault: true,
      },
      create: {
        id: id(`inventory-location:branch-store:${branch.id}`),
        tenantId: TENANT_ID,
        branchId: branch.id,
        code: storeCode,
        name: `${branch.name} Store`,
        type: 'BRANCH_STORE',
        status: 'ACTIVE',
        isDefault: true,
      },
    });
    branchStores.push({ branchId: branch.id, locationId: store.id });
    console.log(`✓ Branch Store: ${store.name} -> ${store.id}`);
  }

  // 3. Seed Inventory Categories
  const categoryIdByCode = new Map<string, string>();
  for (const cat of INVENTORY_CATEGORIES) {
    const row = await prisma.inventoryCategory.upsert({
      where: {
        tenantId_code: {
          tenantId: TENANT_ID,
          code: cat.code,
        },
      },
      update: {
        name: cat.name,
        amharicName: cat.amharicName,
        description: cat.description,
        sortOrder: cat.sortOrder,
        status: 'ACTIVE',
      },
      create: {
        id: id(`inventory-category:${cat.code}`),
        tenantId: TENANT_ID,
        code: cat.code,
        name: cat.name,
        amharicName: cat.amharicName,
        description: cat.description,
        sortOrder: cat.sortOrder,
        status: 'ACTIVE',
      },
    });
    categoryIdByCode.set(cat.code, row.id);
  }
  console.log(`✓ Seeded ${INVENTORY_CATEGORIES.length} inventory categories.`);

  // 4. Ingredients + stock balances
  const ingredientIdByKey = new Map<string, string>();
  for (const item of DEMO_INGREDIENTS) {
    const ingredientId = id(`inventory-ingredient:${item.key}`);
    const categoryId = categoryIdByCode.get(item.categoryCode) ?? null;

    const existing = await prisma.inventoryIngredient.findFirst({
      where: {
        OR: [{ id: ingredientId }, { tenantId: TENANT_ID, name: item.name }],
      },
    });

    const ingredient = existing
      ? await prisma.inventoryIngredient.update({
          where: { id: existing.id },
          data: {
            name: item.name,
            unit: item.unit,
            unitCost: item.unitCost,
            parLevel: item.parLevel,
            categoryId,
            status: 'ACTIVE',
            itemKind: 'RAW',
          },
        })
      : await prisma.inventoryIngredient.create({
          data: {
            id: ingredientId,
            tenantId: TENANT_ID,
            name: item.name,
            unit: item.unit,
            unitCost: item.unitCost,
            parLevel: item.parLevel,
            categoryId,
            status: 'ACTIVE',
            itemKind: 'RAW',
          },
        });

    ingredientIdByKey.set(item.key, ingredient.id);

    // Main warehouse stock
    if (item.mainQty > 0) {
      await upsertBalance(prisma, {
        tenantId: TENANT_ID,
        branchId: null,
        locationId: mainWarehouse.id,
        ingredientId: ingredient.id,
        onHandQty: item.mainQty,
        balanceKey: `main:${item.key}`,
      });
    }

    // Each branch store stock
    for (const store of branchStores) {
      await upsertBalance(prisma, {
        tenantId: TENANT_ID,
        branchId: store.branchId,
        locationId: store.locationId,
        ingredientId: ingredient.id,
        onHandQty: item.branchQty,
        balanceKey: `${store.branchId}:${item.key}`,
      });
    }
  }
  console.log(
    `✓ Seeded ${DEMO_INGREDIENTS.length} ingredients with stock at main + ${branchStores.length} branch stores.`,
  );

  // 5. Link recipes to every branch's menu items
  let recipeLinks = 0;
  for (const branch of BRANCHES) {
    const menuId = id(`menu:${branch.key}`);
    const menu = await prisma.menu.findFirst({
      where: {
        OR: [
          { id: menuId },
          { tenantId: TENANT_ID, branchId: branch.id, name: 'All day' },
        ],
      },
      select: { id: true },
    });
    if (!menu) continue;

    for (const dish of MENU_DISHES) {
      const lines = DEMO_RECIPES[dish.key];
      if (!lines?.length) continue;

      const menuItemId = id(`item:${branch.key}:${dish.key}`);
      const menuItem = await prisma.menuItem.findFirst({
        where: {
          OR: [
            { id: menuItemId },
            { menuId: menu.id, name: dish.name },
          ],
        },
        select: { id: true },
      });
      if (!menuItem) continue;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const ingredientId = ingredientIdByKey.get(line.ingredientKey);
        if (!ingredientId) continue;

        const existingLine = await prisma.menuItemRecipeLine.findFirst({
          where: {
            menuItemId: menuItem.id,
            ingredientId,
          },
        });

        if (existingLine) {
          await prisma.menuItemRecipeLine.update({
            where: { id: existingLine.id },
            data: {
              quantityPerServing: line.qty,
              sortOrder: i,
            },
          });
        } else {
          await prisma.menuItemRecipeLine.create({
            data: {
              id: id(
                `recipe:${branch.key}:${dish.key}:${line.ingredientKey}`,
              ),
              tenantId: TENANT_ID,
              menuItemId: menuItem.id,
              ingredientId,
              quantityPerServing: line.qty,
              sortOrder: i,
            },
          });
        }
        recipeLinks += 1;
      }
    }
  }
  console.log(`✓ Linked ${recipeLinks} menu recipe lines to inventory.`);

  // 6. Enable station inventory + seed station stores with a bit of stock
  for (const branch of BRANCHES) {
    await prisma.branchSettings.upsert({
      where: { branchId: branch.id },
      update: { stationInventoryEnabled: true },
      create: {
        branchId: branch.id,
        tenantId: TENANT_ID,
        stationInventoryEnabled: true,
      },
    });

    const stations = await prisma.preparationStation.findMany({
      where: {
        tenantId: TENANT_ID,
        branchId: branch.id,
        status: 'ACTIVE',
      },
      select: { id: true, name: true, code: true },
    });

    for (const station of stations) {
      const code =
        `ST_${station.id.replace(/-/g, '').slice(0, 14)}_${branch.id.replace(/-/g, '').slice(0, 8)}`.toUpperCase();
      let stationStore = await prisma.inventoryLocation.findFirst({
        where: {
          tenantId: TENANT_ID,
          branchId: branch.id,
          stationId: station.id,
          type: 'STATION_STORE',
        },
      });
      if (!stationStore) {
        stationStore = await prisma.inventoryLocation.create({
          data: {
            id: id(`inventory-location:station:${branch.key}:${station.code}`),
            tenantId: TENANT_ID,
            branchId: branch.id,
            stationId: station.id,
            code: code.slice(0, 40),
            name: `${station.name} store`.slice(0, 120),
            type: 'STATION_STORE',
            isDefault: false,
            status: 'ACTIVE',
          },
        });
      }

      // Barista shelf demo stock (recipe-linked items)
      if (station.code === 'BARISTA') {
        const baristaKeys = ['coffee-beans', 'fresh-milk'] as const;
        for (const key of baristaKeys) {
          const ingredientId = ingredientIdByKey.get(key);
          if (!ingredientId) continue;
          await upsertBalance(prisma, {
            tenantId: TENANT_ID,
            branchId: branch.id,
            locationId: stationStore.id,
            ingredientId,
            onHandQty: key === 'coffee-beans' ? 2 : 8,
            balanceKey: `station:${branch.key}:barista:${key}`,
          });
        }
      }

      // Kitchen shelf demo stock
      if (station.code === 'KITCHEN') {
        const kitchenKeys = [
          'beef-cubes',
          'onion',
          'berbere',
          'cooking-oil',
        ] as const;
        for (const key of kitchenKeys) {
          const ingredientId = ingredientIdByKey.get(key);
          if (!ingredientId) continue;
          await upsertBalance(prisma, {
            tenantId: TENANT_ID,
            branchId: branch.id,
            locationId: stationStore.id,
            ingredientId,
            onHandQty: key === 'beef-cubes' ? 4 : 3,
            balanceKey: `station:${branch.key}:kitchen:${key}`,
          });
        }
      }
    }
  }
  console.log(
    '✓ Station inventory enabled; station stores created with demo shelf stock.',
  );
}

async function upsertBalance(
  prisma: PrismaClient,
  args: {
    tenantId: string;
    branchId: string | null;
    locationId: string;
    ingredientId: string;
    onHandQty: number;
    balanceKey: string;
  },
) {
  const balanceId = id(`inventory-balance:${args.balanceKey}`);
  const existing = await prisma.inventoryStockBalance.findFirst({
    where: {
      OR: [
        { id: balanceId },
        {
          locationId: args.locationId,
          ingredientId: args.ingredientId,
        },
      ],
    },
  });

  if (existing) {
    await prisma.inventoryStockBalance.update({
      where: { id: existing.id },
      data: {
        onHandQty: args.onHandQty,
        branchId: args.branchId,
        locationId: args.locationId,
      },
    });
    return;
  }

  await prisma.inventoryStockBalance.create({
    data: {
      id: balanceId,
      tenantId: args.tenantId,
      branchId: args.branchId,
      locationId: args.locationId,
      ingredientId: args.ingredientId,
      onHandQty: args.onHandQty,
    },
  });
}
