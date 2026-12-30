import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SuppliersService } from './suppliers.service';
import { DEFAULT_SUPPLIER_SEEDS } from './suppliers.seed-data';
import {
  computeEffectiveSupplierRating,
  computeOfferPricing,
} from './suppliers.util';

describe('SuppliersService & pricing helpers', () => {
  it('should calculate discount price and savings accurately', () => {
    const pct = computeOfferPricing({
      price: 1000,
      discountPercent: 15,
    });
    expect(pct.hasDiscount).toBe(true);
    expect(pct.effectivePrice).toBe(850);
    expect(pct.savingsAmount).toBe(150);

    const promo = computeOfferPricing({
      price: 200,
      discountPrice: 150,
    });
    expect(promo.hasDiscount).toBe(true);
    expect(promo.discountPercent).toBe(25);
    expect(promo.effectivePrice).toBe(150);

    const quote = computeOfferPricing({ price: 0 });
    expect(quote.isQuoteOnly).toBe(true);
    expect(quote.effectivePrice).toBe(0);
    expect(quote.hasDiscount).toBe(false);

    expect(() =>
      computeOfferPricing({ price: 100, discountPrice: 120 }),
    ).toThrow(BadRequestException);
    expect(() => computeOfferPricing({ price: -10 })).toThrow(
      BadRequestException,
    );
  });

  it('should blend starting adminRating and tenant ratings correctly', () => {
    expect(
      computeEffectiveSupplierRating({ ratings: [], adminRating: 4.8 }),
    ).toEqual({
      averageRating: 4.8,
      ratingCount: 0,
    });

    expect(
      computeEffectiveSupplierRating({
        ratings: [5, 4, 5],
        adminRating: 3.0,
      }),
    ).toEqual({
      averageRating: 4.67,
      ratingCount: 3,
    });
  });

  it('should include all 7 verified starter suppliers in default seeds', () => {
    expect(DEFAULT_SUPPLIER_SEEDS.length).toBeGreaterThanOrEqual(7);
    const merxy = DEFAULT_SUPPLIER_SEEDS.find(
      (s) => s.slug === 'merxy-trading-plc',
    );
    expect(merxy).toBeDefined();
    expect(merxy?.logoUrl).toBe('/images/suppliers/merxy-logo.png');
    expect(merxy?.products.length).toBeGreaterThanOrEqual(4);
    expect(merxy?.products.some((p) => p.marketItemSlug === 'white-teff')).toBe(
      true,
    );
    expect(
      DEFAULT_SUPPLIER_SEEDS.some((s) => s.slug === 'bekiabe-trading-plc'),
    ).toBe(true);
    expect(
      DEFAULT_SUPPLIER_SEEDS.some((s) => s.slug === 'ada-food-complex'),
    ).toBe(true);
  });

  it('should restrict tenant directory to Owner, Manager, Store Manager, and Super Admin', async () => {
    const supplierRow = {
      id: 'sup-1',
      name: 'Merxy Trading PLC',
      slug: 'merxy-trading-plc',
      logoUrl: '/images/suppliers/merxy-logo.png',
      contactPerson: 'Sales Desk',
      phone: '+251 989 704 020',
      altPhone: null,
      whatsapp: '+251 984 913 933',
      email: 'order@merxytrading.com',
      website: 'https://merxytrading.com',
      city: 'Addis Ababa',
      area: 'Megenagna',
      address: 'Flintstone Building',
      deliveryIncluded: true,
      deliveryNote: 'Free delivery in Addis Ababa',
      adminRating: new Prisma.Decimal(4.8),
      averageRating: new Prisma.Decimal(4.8),
      ratingCount: 0,
      description: 'Teff & injera wholesaler',
      isVerified: true,
      isActive: true,
      sortOrder: 0,
      createdById: null,
      createdAt: new Date('2026-12-30T00:00:00Z'),
      updatedAt: new Date('2026-12-30T00:00:00Z'),
      products: [
        {
          id: 'prod-1',
          supplierId: 'sup-1',
          marketItemId: 'mi-1',
          marketUnitId: 'mu-1',
          name: 'Highland White Teff',
          photoUrl: '/images/inventory/teff.jpg',
          unitLabel: 'quintal (100 kg)',
          price: new Prisma.Decimal(11400),
          discountPercent: new Prisma.Decimal(5),
          discountPrice: new Prisma.Decimal(10830),
          deliveryIncluded: null,
          minOrderNote: 'Min 1 quintal',
          description: null,
          inStock: true,
          isActive: true,
          sortOrder: 1,
          createdAt: new Date('2026-12-30T00:00:00Z'),
          updatedAt: new Date('2026-12-30T00:00:00Z'),
          marketItem: {
            id: 'mi-1',
            name: 'White Teff',
            slug: 'white-teff',
            photoUrl: null,
            unit: { code: 'quintal', label: 'Quintal' },
            category: { id: 'cat-1', name: 'Grains & Flours' },
            prices: [
              {
                price: new Prisma.Decimal(11500),
                marketplace: { isActive: true },
              },
            ],
          },
          marketUnit: { id: 'mu-1', code: 'quintal', label: 'Quintal' },
        },
      ],
      ratings: [],
    };

    const identityContext = {
      getByUserId: jest.fn().mockImplementation((userId: string) =>
        Promise.resolve({
          userId,
          tenantId: 'tenant-1',
          roleCode: userId === 'u-store' ? 'STORE_MANAGER' : 'PURCHASER',
          displayName: 'Abebe',
          tenantName: 'Fanaye Restaurant',
        }),
      ),
    };
    const prisma = {
      supplier: {
        findMany: jest.fn().mockResolvedValue([supplierRow]),
      },
    };
    const superAdminAccess = { verifySuperAdminAccess: jest.fn() };
    const service = new SuppliersService(
      prisma as never,
      identityContext as never,
      superAdminAccess as never,
    );

    const storeRes = await service.listForTenant('u-store', {});
    expect(storeRes.total).toBe(1);
    expect(storeRes.items[0].products[0].deliveryIncluded).toBe(true);
    expect(storeRes.items[0].products[0].effectivePrice).toBe(10830);
    expect(storeRes.items[0].products[0].marketItem?.averagePrice).toBe(11500);

    await expect(service.listForTenant('u-purchaser', {})).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should upsert tenant rating and recalculate supplier averageRating', async () => {
    const ratingUpsert = jest.fn().mockResolvedValue({});
    const ratingFindMany = jest.fn().mockResolvedValue([{ rating: 5 }, { rating: 4 }]);
    const supplierUpdate = jest.fn().mockResolvedValue({
      id: 'sup-1',
      name: 'Merxy Trading PLC',
      slug: 'merxy-trading-plc',
      logoUrl: null,
      contactPerson: null,
      phone: null,
      altPhone: null,
      whatsapp: null,
      email: null,
      website: null,
      city: null,
      area: null,
      address: null,
      deliveryIncluded: true,
      deliveryNote: null,
      adminRating: new Prisma.Decimal(4.8),
      averageRating: new Prisma.Decimal(4.5),
      ratingCount: 2,
      description: null,
      isVerified: true,
      isActive: true,
      sortOrder: 0,
      createdById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      products: [],
      ratings: [
        {
          id: 'r-1',
          tenantId: 'tenant-1',
          tenantName: 'Fanaye',
          ratedByName: 'Mekdes',
          rating: 5,
          comment: 'Fresh grain',
          updatedAt: new Date(),
        },
      ],
    });

    const prisma = {
      supplier: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sup-1',
          adminRating: new Prisma.Decimal(4.8),
          isActive: true,
        }),
      },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
        cb({
          supplierRating: {
            upsert: ratingUpsert,
            findMany: ratingFindMany,
          },
          supplier: {
            update: supplierUpdate,
          },
        }),
      ),
    };

    const identityContext = {
      getByUserId: jest.fn().mockResolvedValue({
        userId: 'u-mgr',
        tenantId: 'tenant-1',
        roleCode: 'MANAGER',
        displayName: 'Mekdes',
        tenantName: 'Fanaye',
      }),
    };
    const service = new SuppliersService(
      prisma as never,
      identityContext as never,
      { verifySuperAdminAccess: jest.fn() } as never,
    );

    const out = await service.rateSupplier('u-mgr', 'sup-1', {
      rating: 5,
      comment: 'Fresh grain',
    });

    expect(ratingUpsert).toHaveBeenCalledTimes(1);
    expect(supplierUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          averageRating: new Prisma.Decimal(4.5),
          ratingCount: 2,
        },
      }),
    );
    expect(out.averageRating).toBe(4.5);
    expect(out.ratingCount).toBe(2);
    expect(out.myRating?.rating).toBe(5);
  });
});
