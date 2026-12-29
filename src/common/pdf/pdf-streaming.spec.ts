jest.mock('../../inventory/analytics/inventory-analytics.service', () => ({
  InventoryAnalyticsService: class {},
}));
jest.mock(
  '../../manager-dashboard/dashboard/export/manager-dashboard-export.service',
  () => ({ ManagerDashboardExportService: class {} }),
);

import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import {
  formatPdfPeriodCode,
  formatPdfShortDate,
  formatPdfSlashDate,
} from './pdf-date.util';
import { splitScriptRuns } from './pdf-layout.util';
import { ManagerDashboardPdfService } from '../../manager-dashboard/dashboard/export/manager-dashboard-pdf.service';
import { InventoryStoreSheetPdfService } from '../../inventory/analytics/store-sheet-pdf.service';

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

describe('Backend streaming vector PDF generators', () => {
  it('should split Latin and Ethiopic runs cleanly and format Ethiopian dates consistently', () => {
    const runs = splitScriptRuns('Beef Tibs (ጥብስ)');
    expect(runs.some((r) => !r.isEthiopic && r.text.includes('Beef'))).toBe(
      true,
    );
    expect(runs.some((r) => r.isEthiopic && r.text.includes('ጥብስ'))).toBe(
      true,
    );

    expect(formatPdfSlashDate('2026-12-27', 'ETHIOPIAN')).toMatch(
      /^\d{2}\/\d{2}\/2019$/,
    );
    expect(formatPdfSlashDate('2026-12-27', 'GREGORIAN')).toBe('12/27/2026');
    expect(formatPdfShortDate('2026-12-27', 'ETHIOPIAN', 'am')).toContain(
      '2019',
    );
    expect(
      formatPdfPeriodCode('2026-12-27', '2026-12-29', 'ETHIOPIAN'),
    ).toContain('2019');
  });

  it('should stream a valid multi-page A4 landscape PDF for large Manager/Owner dashboard exports', async () => {
    const orders = Array.from({ length: 65 }, (_, idx) => ({
      id: `ord-${idx + 1}`,
      branchId: 'b1',
      branchName: 'Bole',
      businessDate: '2026-12-29',
      confirmedAt: '2026-12-29T12:10:00.000Z',
      waiterId: 'w1',
      waiterName: 'Dawit Alemu',
      source: 'DINE_IN' as const,
      sourceLabel: `Table ${idx + 1}`,
      billId: `b-${idx + 1}`,
      billNumber: `BILL-${idx + 1}`,
      billStatus: 'PAID' as const,
      paymentMethods: ['Cash'],
      activeItemsCount: 2,
      cancelledItemsCount: 0,
      itemsSummary: '2x Derek Tibs',
      grossAmount: 500,
      cancelledAmount: 0,
      netAmount: 500,
      billTotalAmount: 500,
      billPaidAmount: 500,
    }));

    const exporter = {
      exportReport: jest.fn().mockResolvedValue({
        data: {
          restaurantName: "Mama's Kitchen",
          logoUrl: null,
          currencyCode: 'ETB',
          scope: 'all',
          branchName: 'All branches',
          period: 'year',
          periodLabel: 'Last 12 months',
          fromDate: '2026-01-01',
          toDate: '2026-12-29',
          generatedAt: '2026-12-29T12:30:00.000Z',
          preparedBy: 'OWNER_ADMIN',
          kpis: {
            billedRevenue: 32500,
            otherIncome: 0,
            totalIncome: 32500,
            collections: 32500,
            cashCollected: 20000,
            transferCollected: 12500,
            collectionGap: 0,
            cancelledAmount: 0,
            ordersCount: 65,
            coversCount: 110,
            avgCheck: 500,
            avgPrepMinutes: 11.4,
            activeTablesFormatted: '4 / 10',
            pendingActionsCount: 0,
            stationBacklogCount: 0,
          },
          finance: {
            cogsCost: 12000,
            wasteCost: 300,
            materialCost: 12300,
            foodCostPct: 37.8,
            payrollCost: 4000,
            payrollRunsCount: 1,
            manualExpenses: 1000,
            grossProfit: 20200,
            grossMarginPct: 62.2,
            primeCost: 16300,
            netProfit: 15200,
            netMarginPct: 46.8,
            purchasesCost: 15000,
            stockOnHandValue: 80000,
            lowStockCount: 1,
            expensesByCategory: [
              { name: 'Utilities', amount: 1000, sharePct: 100 },
            ],
          },
          channels: [{ name: 'Cash', amount: 20000, sharePct: 61.5 }],
          branchBreakdown: [
            {
              branchId: 'b1',
              branchName: 'Bole',
              ordersCount: 65,
              billedRevenue: 32500,
              collections: 32500,
              cancelledAmount: 0,
              materialCost: 12300,
              payrollCost: 4000,
              manualExpenses: 1000,
              netProfit: 15200,
              netMarginPct: 46.8,
            },
          ],
          topDishes: [
            {
              name: 'Derek Tibs',
              category: 'Grill',
              revenue: 25000,
              orders: 50,
              percent: 100,
            },
          ],
          stationThroughput: [
            {
              station: 'Kitchen',
              queued: 0,
              inPrep: 0,
              ready: 0,
              served: 65,
              cancelled: 0,
            },
          ],
          waiterSummary: [
            {
              waiterId: 'w1',
              waiterName: 'Dawit Alemu',
              ordersCount: 65,
              itemsCount: 130,
              grossSales: 32500,
              cancelledAmount: 0,
              netSales: 32500,
              cashCollected: 20000,
              cashDropped: 20000,
              undroppedCash: 0,
            },
          ],
          dailyBreakdown: [
            {
              date: '2026-12-29',
              ordersCount: 65,
              itemsCount: 130,
              grossSales: 32500,
              cancelledAmount: 0,
              netSales: 32500,
              collections: 32500,
            },
          ],
          orders,
          ordersSummary: {
            ordersCount: 65,
            totalItemsCount: 130,
            totalCancelledCount: 0,
            grossAmount: 32500,
            cancelledAmount: 0,
            netAmount: 32500,
            distinctBillTotal: 32500,
            distinctBillPaid: 32500,
            distinctUnpaidGap: 0,
          },
          totalMatchingOrders: 65,
          ordersTruncated: false,
          filterOptions: {
            branches: [{ id: 'b1', name: 'Bole' }],
            waiters: [{ id: 'w1', name: 'Dawit Alemu' }],
          },
        },
      }),
    };

    const pdfService = new ManagerDashboardPdfService(exporter as never);
    const { res, headers, done } = makeMockPdfResponse();

    await pdfService.streamDashboardPdf(
      'user-1',
      { audience: 'owner', period: 'year', scope: 'all', calendar: 'ETHIOPIAN' },
      res,
    );
    const buffer = await done;
    expect(headers['content-type']).toBe('application/pdf');
    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(buffer.length).toBeGreaterThan(2000);
    expect(exporter.exportReport).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ maxOrderRows: null }),
    );
  });

  it('should stream a valid vector PDF for Daily Store Sheet with Ethiopic form headers', async () => {
    const analytics = {
      getStoreSheet: jest.fn().mockResolvedValue({
        data: {
          range: 'custom',
          from: '2026-12-27',
          to: '2026-12-29',
          fromIso: '2026-12-26T21:00:00.000Z',
          toIso: '2026-12-29T20:59:59.999Z',
          restaurantName: 'National Village',
          location: {
            id: 'loc-1',
            name: 'Bar STORE',
            code: 'BAR',
            type: 'STATION_STORE',
            branchId: 'b1',
            branchName: 'Main',
            stationName: 'Bar',
          },
          days: [
            { date: '2026-12-27', isFuture: false },
            { date: '2026-12-28', isFuture: false },
            { date: '2026-12-29', isFuture: false },
          ],
          items: [
            {
              ingredientId: 'ing-1',
              name: 'SG BEER',
              unit: 'pcs',
              itemKind: 'FINISHED',
              categoryId: null,
              categoryName: null,
              parLevel: 24,
              currentOnHand: 168,
              openingQty: 216,
              totalIn: 0,
              totalOut: 48,
              closingQty: 168,
              hasActivity: true,
              days: [
                { date: '2026-12-27', inStore: 216, inQty: 0, outQty: 24, closing: 192 },
                { date: '2026-12-28', inStore: 192, inQty: 0, outQty: 24, closing: 168 },
                { date: '2026-12-29', inStore: 168, inQty: 0, outQty: 0, closing: 168 },
              ],
            },
          ],
          summary: {
            totalItems: 1,
            activeItems: 1,
            totalInQty: 0,
            totalOutQty: 48,
          },
        },
      }),
    };

    const storePdf = new InventoryStoreSheetPdfService(analytics as never);
    const { res, headers, done } = makeMockPdfResponse();

    await storePdf.streamStoreSheetPdf(
      'user-1',
      { calendar: 'ETHIOPIAN', headerScript: 'am', daysPerPage: '4' },
      res,
    );
    const buffer = await done;
    expect(headers['content-type']).toBe('application/pdf');
    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(buffer.length).toBeGreaterThan(2000);
  });
});
