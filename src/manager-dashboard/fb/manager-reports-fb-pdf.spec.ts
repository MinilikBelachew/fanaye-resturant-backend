jest.mock('./manager-reports-fb.service', () => ({
  ManagerReportsFbService: class {},
}));

import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import { ManagerReportsFbPdfService } from './manager-reports-fb-pdf.service';

function makeMockPdfResponse() {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  stream.on('data', (c) => chunks.push(Buffer.from(c)));
  const done = new Promise<Buffer>((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
  const res = stream as unknown as Response;
  res.setHeader = ((k: string, v: string | number | readonly string[]) => {
    headers[k.toLowerCase()] = String(v);
    return res;
  }) as Response['setHeader'];
  return { res, headers, done };
}

function buildSampleFbPayload() {
  const orderInstances = Array.from({ length: 70 }, (_, idx) => ({
    id: `oi-${idx + 1}`,
    orderId: `ord-${idx + 1}`,
    menuItemId: idx % 2 === 0 ? 'm-1' : 'm-2',
    itemName: idx % 2 === 0 ? 'Doro Wat (ዶሮ ወጥ)' : 'St. George Beer',
    categoryName: idx % 2 === 0 ? 'Main Dishes' : 'Beverages',
    quantity: 2,
    unitPrice: idx % 2 === 0 ? '350.00' : '90.00',
    totalPrice: idx % 2 === 0 ? '700.00' : '180.00',
    tableLabel: `Table ${(idx % 12) + 1}`,
    waiterName: idx % 2 === 0 ? 'Dawit Alemu' : 'Helena',
    confirmedAt:
      idx % 3 === 0 ? '2026-12-28T13:15:00.000Z' : '2026-12-29T18:40:00.000Z',
    state: 'DELIVERED',
    specialInstruction: idx % 5 === 0 ? 'Extra spicy' : undefined,
    modifiers: idx % 4 === 0 ? ['Extra Injera'] : [],
    billNumber: `B-${1000 + idx}`,
    paymentStatus: 'PAID',
    billTotal: idx % 2 === 0 ? '700.00' : '180.00',
    amountPaid: idx % 2 === 0 ? '700.00' : '180.00',
    paymentMethods: ['CASH'],
  }));

  return {
    data: {
      period: 'week',
      from: '2026-12-23',
      to: '2026-12-29',
      currencyCode: 'ETB',
      restaurantName: "Mama's Kitchen",
      branchName: 'Bole Branch',
      totalRevenue: '45000.00',
      totalCost: '13500.00',
      grossProfit: '31500.00',
      overallCostPct: 30.0,
      overallMarginPct: 70.0,
      food: {
        revenue: '34000.00',
        cost: '10880.00',
        margin: '23120.00',
        costPct: 32.0,
        marginPct: 68.0,
        sharePct: 75.6,
      },
      beverage: {
        revenue: '11000.00',
        cost: '2620.00',
        margin: '8380.00',
        costPct: 23.8,
        marginPct: 76.2,
        sharePct: 24.4,
      },
      totalWasteCost: '420.00',
      topWasteItems: [
        {
          name: 'Fresh Milk (ወተት)',
          unit: 'L',
          quantityWasted: 3.5,
          wasteCost: '420.00',
          reason: 'EXPIRED',
        },
      ],
      topCostDrivers: [
        {
          name: 'Beef Tenderloin',
          unit: 'kg',
          quantityConsumed: 18.5,
          totalCost: '9250.00',
          unitCost: '500.00',
          costSharePct: 68.5,
        },
      ],
      categories: [
        {
          categoryName: 'Main Dishes',
          quantitySold: 120,
          revenue: '34000.00',
          cost: '10880.00',
          grossMargin: '23120.00',
          marginPct: 68.0,
          costPct: 32.0,
        },
        {
          categoryName: 'Beverages',
          quantitySold: 110,
          revenue: '11000.00',
          cost: '2620.00',
          grossMargin: '8380.00',
          marginPct: 76.2,
          costPct: 23.8,
        },
      ],
      stations: [
        {
          stationName: 'Hot Kitchen',
          workflowMode: 'FULL_PREP',
          itemsPrepared: 120,
          revenue: '34000.00',
          cost: '10880.00',
          costPct: 32.0,
        },
        {
          stationName: 'Main Bar',
          workflowMode: 'READY_TO_SERVE',
          itemsPrepared: 110,
          revenue: '11000.00',
          cost: '2620.00',
          costPct: 23.8,
        },
      ],
      topSellingItems: [],
      topProfitableItems: [],
      dailyVolumes: [
        {
          date: '2026-12-28',
          displayDate: 'Mon, Dec 28',
          totalItems: 112,
          foodCount: 62,
          beverageCount: 50,
          totalRevenue: '21500.00',
        },
        {
          date: '2026-12-29',
          displayDate: 'Tue, Dec 29',
          totalItems: 118,
          foodCount: 58,
          beverageCount: 60,
          totalRevenue: '23500.00',
        },
      ],
      soldItems: [
        {
          id: 'm-1',
          name: 'Doro Wat (ዶሮ ወጥ)',
          categoryName: 'Main Dishes',
          station: 'Hot Kitchen',
          quantitySold: 120,
          unitPrice: '350.00',
          revenue: '34000.00',
          cost: '10880.00',
          profit: '23120.00',
          marginPct: 68.0,
          orderCount: 60,
          ingredients: [],
        },
        {
          id: 'm-2',
          name: 'St. George Beer',
          categoryName: 'Beverages',
          station: 'Main Bar',
          quantitySold: 110,
          unitPrice: '90.00',
          revenue: '11000.00',
          cost: '2620.00',
          profit: '8380.00',
          marginPct: 76.2,
          orderCount: 52,
          ingredients: [],
        },
      ],
      orderInstances,
      stockVariance: [
        {
          ingredientId: 'ing-1',
          name: 'Beef Tenderloin',
          unit: 'kg',
          theoreticalQty: 18.5,
          wasteQty: 0.5,
          countAdjustQty: -0.2,
          actualQty: 19.2,
          varianceQty: 0.7,
          varianceCost: '350.00',
        },
      ],
      hourlyBreakdown: [
        {
          hourLabel: '13:00',
          itemCount: 44,
          revenue: '9800.00',
          delayedCount: 2,
          avgPrepMinutes: 11.4,
        },
      ],
      targets: {
        foodCostPctTarget: 32,
        beverageCostPctTarget: 22,
      },
    },
  };
}

describe('ManagerReportsFbPdfService', () => {
  it('should stream a multi-page A4 landscape F&B report PDF with Ethiopic & Latin scripts', async () => {
    const fbService = {
      getFbReport: jest.fn().mockResolvedValue(buildSampleFbPayload()),
    };

    const service = new ManagerReportsFbPdfService(fbService as never);
    const { res, headers, done } = makeMockPdfResponse();

    await service.streamFbPdf(
      'user-1',
      {
        period: 'week',
        from: '2026-12-23',
        to: '2026-12-29',
        sections: 'overview,variance,items,volumes,audit',
        calendar: 'ETHIOPIAN',
        locale: 'en',
      },
      res,
    );

    const buf = await done;
    expect(fbService.getFbReport).toHaveBeenCalledWith(
      'user-1',
      'week',
      '2026-12-23',
      '2026-12-29',
    );
    expect(headers['content-type']).toBe('application/pdf');
    expect(headers['content-disposition']).toContain(
      'mama-s-kitchen-fb-report-2026-12-23-to-2026-12-29.pdf',
    );
    expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(buf.toString('utf8', Math.max(0, buf.length - 64))).toContain(
      '%%EOF',
    );
    expect(buf.length).toBeGreaterThan(8000);
  });

  it('should support Amharic locale, Gregorian calendar, and category/date filtering cleanly', async () => {
    const fbService = {
      getFbReport: jest.fn().mockResolvedValue(buildSampleFbPayload()),
    };

    const service = new ManagerReportsFbPdfService(fbService as never);
    const { res, done } = makeMockPdfResponse();

    await service.streamFbPdf(
      'user-1',
      {
        period: 'week',
        category: 'Main Dishes',
        dateFilter: '2026-12-28',
        sections: 'overview,items,audit',
        calendar: 'GREGORIAN',
        locale: 'am',
      },
      res,
    );

    const buf = await done;
    expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(5000);
  });
});
