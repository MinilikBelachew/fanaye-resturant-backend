import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import {
  formatPdfOrderTimestamp,
  formatPdfShortDate,
  type PdfCalendarMode,
  type PdfLocale,
} from '../../common/pdf/pdf-date.util';
import {
  createLandscapePdfDocument,
  drawMixedText,
  drawPageFooter,
  drawReportHeader,
  drawStreamingTable,
  PDF_A4_LANDSCAPE,
  PDF_COLORS,
  pipePdfToResponse,
  type PdfFontSet,
  type VectorTableColumn,
} from '../../common/pdf/pdf-layout.util';
import type {
  FbReportCategoryRowDto,
  FbReportDailyVolumeDto,
  FbReportDataDto,
  FbReportHourlyPointDto,
  FbReportIngredientCostDriverDto,
  FbReportItemOrderInstanceDto,
  FbReportSoldItemDto,
  FbReportStationRowDto,
  FbReportStockVarianceDto,
  FbReportWasteItemDto,
} from '../dto/fb-report.dto';
import { ManagerReportsFbService } from './manager-reports-fb.service';

export interface FbReportPdfQueryOpts {
  period?: string;
  from?: string;
  to?: string;
  category?: string;
  dateFilter?: string;
  sections?: string;
  calendar?: string;
  locale?: string;
}

const ALL_FB_SECTIONS = [
  'overview',
  'variance',
  'items',
  'volumes',
  'audit',
] as const;

function parseMoney(val: string | number | undefined): number {
  const num = Number(val ?? 0);
  return Number.isFinite(num) ? num : 0;
}

function fmtMoney(val: string | number | undefined, currency = 'ETB'): string {
  const num = parseMoney(val).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${currency} ${num}`;
}

function fmtNum(val: string | number | undefined, decimals = 2): string {
  return parseMoney(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function labelsFor(locale: PdfLocale) {
  if (locale === 'am') {
    return {
      overviewTitle: 'የምግብና መጠጥ ወጪ፣ ሽያጭ እና ትርፍ ሪፖርት',
      varianceTitle: 'የግብዓት ወጪ፣ ብክነት እና የክምችት ልዩነት',
      itemsTitle: 'የተሸጡ ምግቦች እና መጠጦች ዝርዝር',
      volumesTitle: 'ዕለታዊ ሽያጭ እና የሥራ ሰዓት ትንተና',
      auditTitle: 'የትዕዛዞች ዝርዝር መዝገብ',
      period: 'ጊዜ',
      currency: 'ገንዘብ',
      generated: 'የተዘጋጀበት',
      page: 'ገጽ',
      signPrepared: 'ያዘጋጀው',
      signChecked: 'ያረጋገጠው',
      signApproved: 'ያጸደቀው',
      categoryWord: 'ምድብ',
      dateFilterWord: 'ቀን',
      totalRevenue: 'ጠቅላላ ሽያጭ',
      totalCogs: 'ጠቅላላ የግብዓት ወጪ (COGS)',
      grossProfit: 'ጠቅላላ ትርፍ',
      wasteCost: 'የብክነት ወጪ',
      foodLabel: 'ምግብ (FOOD)',
      beverageLabel: 'መጠጥ (BEVERAGE)',
      revenueWord: 'ገቢ',
      costWord: 'ወጪ',
      marginWord: 'ትርፍ',
      shareWord: 'ድርሻ',
      targetWord: 'ዒላማ',
      onTarget: 'በዒላማ ውስጥ',
      overTarget: 'ከዒላማ በላይ',
      categoryBreakdown: 'የምድብ ትርፋማነት ትንተና',
      stationBreakdown: 'የክፍሎች (Stations) ወጪ ትንተና',
      topCostDrivers: 'ከፍተኛ ወጪ ያላቸው ግብዓቶች',
      topWasteItems: 'ከፍተኛ የብክነት ግብዓቶች',
      stockVariance: 'የክምችት ልዩነት (ቲዎሪቲካል ከትክክለኛ)',
      dailyVolumes: 'ዕለታዊ የሽያጭ መጠን',
      peakHours: 'የሰዓት ፍጥነት እና የትዕዛዝ ብዛት',
      colCategory: 'ምድብ',
      colQty: 'ብዛት',
      colRevenue: 'ገቢ',
      colCost: 'ወጪ',
      colMargin: 'ትርፍ',
      colCostMarginPct: 'ወጪ% / ትርፍ%',
      colStation: 'ክፍል',
      colWorkflow: 'ሂደት',
      colItemsPrepared: 'የተዘጋጀ',
      colCostPct: 'ወጪ %',
      colIngredient: 'ግብዓት',
      colUnit: 'መለኪያ',
      colQtyUsed: 'ጥቅም ላይ የዋለ',
      colUnitCost: 'የአንዱ ዋጋ',
      colSharePct: 'ድርሻ %',
      colWastedQty: 'የባከነ',
      colReason: 'ምክንያት',
      colTheo: 'ቲዎሪቲካል',
      colWaste: 'ብክነት',
      colCountAdj: 'የቆጠራ ማስተካከያ',
      colActual: 'ትክክለኛ',
      colVariance: 'ልዩነት',
      colItemName: 'የምግብ/መጠጥ ስም',
      colOrders: 'ትዕዛዝ',
      colUnitPrice: 'ነጠላ ዋጋ',
      colProfitMargin: 'ትርፍ / %',
      colDate: 'ቀን',
      colTotalItems: 'ጠቅላላ',
      colFoodItems: 'ምግብ',
      colBevItems: 'መጠጥ',
      colShareSplit: 'ምግብ/መጠጥ %',
      colHour: 'ሰዓት',
      colDelayed: 'የዘገየ',
      colAvgPrep: 'አማካይ ዝግጅት',
      colOnTimePct: 'በሰዓቱ %',
      colTime: 'ሰዓት',
      colTableBill: 'ጠረጴዛ / ደረሰኝ',
      colWaiter: 'አስተናጋጅ',
      colItemMods: 'ምግብ / ተጨማሪ',
      colTotal: 'ጠቅላላ',
      colStatePay: 'ሁኔታ / ክፍያ',
      noData: 'በተመረጠው ጊዜ ውስጥ መረጃ የለም።',
      itemsCountSuffix: 'ዓይነቶች',
    };
  }

  return {
    overviewTitle: 'Food & Beverage Cost, Sales & Margin Report',
    varianceTitle: 'Ingredients, Waste & Stock Variance',
    itemsTitle: 'Menu Item Sales & Costing',
    volumesTitle: 'Daily Sales Volume & Peak Service Hours',
    auditTitle: 'Itemized Order Audit Log',
    period: 'Period',
    currency: 'Currency',
    generated: 'Generated',
    page: 'Page',
    signPrepared: 'Prepared By',
    signChecked: 'Checked By',
    signApproved: 'Approved By',
    categoryWord: 'Category',
    dateFilterWord: 'Date',
    totalRevenue: 'Total F&B Revenue',
    totalCogs: 'Total COGS / Recipe Cost',
    grossProfit: 'Gross Profit',
    wasteCost: 'Waste / Spoilage Cost',
    foodLabel: 'Food Performance',
    beverageLabel: 'Beverage Performance',
    revenueWord: 'Revenue',
    costWord: 'Cost',
    marginWord: 'Profit',
    shareWord: 'Share',
    targetWord: 'Target',
    onTarget: 'On Target',
    overTarget: 'Over Target',
    categoryBreakdown: 'Category Profitability Breakdown',
    stationBreakdown: 'Station Cost & Preparation Breakdown',
    topCostDrivers: 'Top Ingredient Cost Drivers',
    topWasteItems: 'Top Waste & Spoilage Items',
    stockVariance: 'Theoretical vs. Actual Stock Variance',
    dailyVolumes: 'Daily Sales Volume Summary',
    peakHours: 'Hourly Service Volume & Prep Speed',
    colCategory: 'Category',
    colQty: 'Qty',
    colRevenue: 'Revenue',
    colCost: 'Cost',
    colMargin: 'Margin',
    colCostMarginPct: 'Cost% / Margin%',
    colStation: 'Station',
    colWorkflow: 'Workflow',
    colItemsPrepared: 'Items',
    colCostPct: 'Cost %',
    colIngredient: 'Ingredient',
    colUnit: 'Unit',
    colQtyUsed: 'Qty Used',
    colUnitCost: 'Unit Cost',
    colSharePct: 'Share %',
    colWastedQty: 'Wasted',
    colReason: 'Reason',
    colTheo: 'Theoretical',
    colWaste: 'Waste',
    colCountAdj: 'Count Adj.',
    colActual: 'Actual',
    colVariance: 'Variance',
    colItemName: 'Menu Item',
    colOrders: 'Orders',
    colUnitPrice: 'Price',
    colProfitMargin: 'Profit / Margin',
    colDate: 'Date',
    colTotalItems: 'Items',
    colFoodItems: 'Food',
    colBevItems: 'Beverage',
    colShareSplit: 'Food / Bev %',
    colHour: 'Hour',
    colDelayed: 'Delayed',
    colAvgPrep: 'Avg Prep',
    colOnTimePct: 'On-Time %',
    colTime: 'Time',
    colTableBill: 'Table / Bill',
    colWaiter: 'Waiter',
    colItemMods: 'Item & Modifiers',
    colTotal: 'Total',
    colStatePay: 'State / Payment',
    noData: 'No records matched the selected period and filters.',
    itemsCountSuffix: 'records',
  };
}

function periodDisplayLabel(period: string, locale: PdfLocale): string {
  const key = String(period || 'day').toLowerCase();
  if (locale === 'am') {
    if (key === 'month') return 'ወርሃዊ';
    if (key === 'week') return 'ሳምንታዊ';
    return 'ዕለታዊ';
  }
  if (key === 'month') return 'Monthly';
  if (key === 'week') return 'Weekly';
  return 'Daily';
}

@Injectable()
export class ManagerReportsFbPdfService {
  constructor(private readonly fbService: ManagerReportsFbService) {}

  async streamFbPdf(
    userId: string,
    opts: FbReportPdfQueryOpts,
    res: Response,
  ): Promise<void> {
    const { data: report } = await this.fbService.getFbReport(
      userId,
      opts.period,
      opts.from,
      opts.to,
    );

    const calendarMode: PdfCalendarMode =
      String(opts.calendar || '').toUpperCase() === 'GREGORIAN'
        ? 'GREGORIAN'
        : 'ETHIOPIAN';
    const locale: PdfLocale = opts.locale === 'am' ? 'am' : 'en';

    const requestedSections = (opts.sections || ALL_FB_SECTIONS.join(','))
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is (typeof ALL_FB_SECTIONS)[number] =>
        (ALL_FB_SECTIONS as readonly string[]).includes(s),
      );
    const secSet = new Set(
      requestedSections.length > 0 ? requestedSections : ALL_FB_SECTIONS,
    );

    const categoryFilter = opts.category?.trim();
    const hasCategoryFilter =
      Boolean(categoryFilter) && categoryFilter!.toLowerCase() !== 'all';
    const dateFilter = opts.dateFilter?.trim() || undefined;

    const filteredSoldItems = hasCategoryFilter
      ? report.soldItems.filter(
          (i) => i.categoryName.toLowerCase() === categoryFilter!.toLowerCase(),
        )
      : report.soldItems;

    const filteredOrders = report.orderInstances.filter((o) => {
      if (
        hasCategoryFilter &&
        o.categoryName.toLowerCase() !== categoryFilter!.toLowerCase()
      ) {
        return false;
      }
      if (dateFilter && !o.confirmedAt.startsWith(dateFilter)) {
        return false;
      }
      return true;
    });

    const L = labelsFor(locale);
    const { doc, fonts } = createLandscapePdfDocument();
    const restaurantTitle =
      report.restaurantName || report.branchName || 'Restaurant';
    const safeName = restaurantTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    pipePdfToResponse(
      res,
      doc,
      `${safeName || 'restaurant'}-fb-report-${report.from}-to-${report.to}.pdf`,
    );

    const dateText =
      report.from === report.to
        ? formatPdfShortDate(report.from, calendarMode, locale)
        : `${formatPdfShortDate(report.from, calendarMode, locale)} - ${formatPdfShortDate(report.to, calendarMode, locale)}`;

    const filterParts: string[] = [];
    if (hasCategoryFilter) {
      filterParts.push(`${L.categoryWord}: ${categoryFilter}`);
    }
    if (dateFilter) {
      filterParts.push(
        `${L.dateFilterWord}: ${formatPdfShortDate(dateFilter, calendarMode, locale)}`,
      );
    }
    const filterNote = filterParts.length > 0 ? filterParts.join(' · ') : null;

    const generatedText = `${L.generated}: ${new Date().toLocaleString()}`;
    let pageNumber = 1;
    let hasFirstPageRendered = false;

    const startNewPage = (subtitle: string): number => {
      if (hasFirstPageRendered) {
        drawPageFooter(doc, fonts, {
          leftText: `${restaurantTitle} · ${report.branchName}`,
          centerText: generatedText,
          pageLabel: `${L.page} ${pageNumber}`,
        });
        doc.addPage({
          size: 'A4',
          layout: 'landscape',
          margin: PDF_A4_LANDSCAPE.margin,
        });
        pageNumber += 1;
      }
      hasFirstPageRendered = true;
      return drawReportHeader(doc, fonts, {
        restaurantName: restaurantTitle,
        subtitle,
        rightTop: `${report.branchName} · ${dateText}`,
        rightBottom: `${L.period}: ${periodDisplayLabel(report.period, locale)} · ${L.currency}: ${report.currencyCode}`,
        filterNote,
      });
    };

    if (secSet.has('overview')) {
      const startY = startNewPage(L.overviewTitle);
      this.renderOverviewSection(
        doc,
        fonts,
        report,
        L,
        startY,
        () => startNewPage(L.overviewTitle),
      );
    }

    if (secSet.has('variance')) {
      const startY = startNewPage(L.varianceTitle);
      this.renderVarianceSection(
        doc,
        fonts,
        report,
        L,
        startY,
        () => startNewPage(L.varianceTitle),
      );
    }

    if (secSet.has('items')) {
      const sub = `${L.itemsTitle} (${filteredSoldItems.length})`;
      const startY = startNewPage(sub);
      this.renderSoldItemsSection(
        doc,
        fonts,
        filteredSoldItems,
        L,
        startY,
        () => startNewPage(sub),
      );
    }

    if (secSet.has('volumes')) {
      const startY = startNewPage(L.volumesTitle);
      this.renderVolumesSection(
        doc,
        fonts,
        report,
        L,
        calendarMode,
        locale,
        startY,
        () => startNewPage(L.volumesTitle),
      );
    }

    if (secSet.has('audit')) {
      const sub = `${L.auditTitle} (${filteredOrders.length})`;
      const startY = startNewPage(sub);
      this.renderAuditSection(
        doc,
        fonts,
        filteredOrders,
        L,
        calendarMode,
        startY,
        () => startNewPage(sub),
      );
    }

    if (!hasFirstPageRendered) {
      startNewPage(L.overviewTitle);
    }

    drawPageFooter(doc, fonts, {
      leftText: `${restaurantTitle} · ${report.branchName}`,
      centerText: generatedText,
      pageLabel: `${L.page} ${pageNumber}`,
      signatures: [L.signPrepared, L.signChecked, L.signApproved],
    });

    doc.end();
  }

  private drawSectionHeading(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    title: string,
    y: number,
  ): number {
    drawMixedText(doc, fonts, title.toUpperCase(), PDF_A4_LANDSCAPE.margin, y, {
      width: PDF_A4_LANDSCAPE.contentWidth,
      fontSize: 8.5,
      bold: true,
      color: PDF_COLORS.ink,
    });
    return y + 14;
  }

  private renderOverviewSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: FbReportDataDto,
    L: ReturnType<typeof labelsFor>,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const cw = PDF_A4_LANDSCAPE.contentWidth;
    const c = report.currencyCode;

    const kpiCards = [
      {
        label: L.totalRevenue,
        value: fmtMoney(report.totalRevenue, c),
        sub: `${L.foodLabel.split(' ')[0]} ${report.food.sharePct}% · ${L.beverageLabel.split(' ')[0]} ${report.beverage.sharePct}%`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.totalCogs,
        value: fmtMoney(report.totalCost, c),
        sub: `${L.colCostPct}: ${report.overallCostPct}%`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.grossProfit,
        value: fmtMoney(report.grossProfit, c),
        sub: `${L.colMargin}: ${report.overallMarginPct}%`,
        color:
          parseMoney(report.grossProfit) >= 0
            ? PDF_COLORS.emerald
            : PDF_COLORS.rose,
      },
      {
        label: L.wasteCost,
        value: fmtMoney(report.totalWasteCost, c),
        sub: `${report.topWasteItems.length} ${L.itemsCountSuffix}`,
        color:
          parseMoney(report.totalWasteCost) > 0
            ? PDF_COLORS.amber
            : PDF_COLORS.ink,
      },
    ];

    const gap = 8;
    const cardW = (cw - gap * 3) / 4;
    const cardH = 44;

    kpiCards.forEach((card, idx) => {
      const x = m + idx * (cardW + gap);
      doc
        .save()
        .roundedRect(x, startY, cardW, cardH, 4)
        .fillAndStroke('#f8fafc', PDF_COLORS.border)
        .restore();
      drawMixedText(doc, fonts, card.label.toUpperCase(), x + 8, startY + 6, {
        width: cardW - 16,
        fontSize: 7,
        bold: true,
        color: PDF_COLORS.muted,
      });
      drawMixedText(doc, fonts, card.value, x + 8, startY + 17, {
        width: cardW - 16,
        fontSize: 10.5,
        bold: true,
        color: card.color,
      });
      drawMixedText(doc, fonts, card.sub, x + 8, startY + 31, {
        width: cardW - 16,
        fontSize: 7,
        color: PDF_COLORS.slate,
      });
    });

    const splitY = startY + cardH + 10;
    const halfGap = 10;
    const halfW = (cw - halfGap) / 2;
    const splitH = 48;

    const splits = [
      {
        title: L.foodLabel,
        data: report.food,
        target: report.targets.foodCostPctTarget,
      },
      {
        title: L.beverageLabel,
        data: report.beverage,
        target: report.targets.beverageCostPctTarget,
      },
    ];

    splits.forEach((sp, idx) => {
      const x = m + idx * (halfW + halfGap);
      const onTarget = sp.data.costPct <= sp.target;
      doc
        .save()
        .roundedRect(x, splitY, halfW, splitH, 4)
        .fillAndStroke('#ffffff', PDF_COLORS.border)
        .restore();

      drawMixedText(doc, fonts, sp.title.toUpperCase(), x + 10, splitY + 7, {
        width: 200,
        fontSize: 8,
        bold: true,
        color: PDF_COLORS.ink,
      });
      drawMixedText(
        doc,
        fonts,
        `${L.colCostPct}: ${sp.data.costPct}% (${L.targetWord} <= ${sp.target}%) · ${onTarget ? L.onTarget : L.overTarget}`,
        x + 170,
        splitY + 7,
        {
          width: halfW - 180,
          fontSize: 7.5,
          bold: true,
          color: onTarget ? PDF_COLORS.emerald : PDF_COLORS.rose,
          align: 'right',
        },
      );

      drawMixedText(
        doc,
        fonts,
        `${L.revenueWord}: ${fmtMoney(sp.data.revenue, c)}   |   ${L.costWord}: ${fmtMoney(sp.data.cost, c)}   |   ${L.marginWord}: ${fmtMoney(sp.data.margin, c)} (${sp.data.marginPct}%)   |   ${L.shareWord}: ${sp.data.sharePct}%`,
        x + 10,
        splitY + 25,
        {
          width: halfW - 20,
          fontSize: 8,
          color: PDF_COLORS.slate,
        },
      );
    });

    let curY = this.drawSectionHeading(
      doc,
      fonts,
      L.categoryBreakdown,
      splitY + splitH + 14,
    );

    const catCols: VectorTableColumn<FbReportCategoryRowDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'cat', label: L.colCategory, width: 225.89, bold: true, render: (r) => r.categoryName },
      { key: 'qty', label: L.colQty, width: 72, align: 'right', render: (r) => fmtNum(r.quantitySold, 0) },
      { key: 'rev', label: L.colRevenue, width: 120, align: 'right', render: (r) => fmtMoney(r.revenue, c) },
      { key: 'cost', label: L.colCost, width: 115, align: 'right', render: (r) => fmtMoney(r.cost, c) },
      { key: 'mar', label: L.colMargin, width: 120, align: 'right', bold: true, color: (r) => (parseMoney(r.grossMargin) >= 0 ? PDF_COLORS.emerald : PDF_COLORS.rose), render: (r) => fmtMoney(r.grossMargin, c) },
      { key: 'pct', label: L.colCostMarginPct, width: 105, align: 'right', render: (r) => `${r.costPct}% / ${r.marginPct}%` },
    ];

    curY = drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: catCols,
      rows: report.categories,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });

    if (curY + 95 > PDF_A4_LANDSCAPE.maxBodyY) {
      curY = onPageBreak();
    } else {
      curY += 14;
    }

    curY = this.drawSectionHeading(doc, fonts, L.stationBreakdown, curY);

    const stationCols: VectorTableColumn<FbReportStationRowDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'st', label: L.colStation, width: 225.89, bold: true, render: (r) => r.stationName },
      { key: 'wf', label: L.colWorkflow, width: 130, render: (r) => r.workflowMode },
      { key: 'it', label: L.colItemsPrepared, width: 80, align: 'right', render: (r) => fmtNum(r.itemsPrepared, 0) },
      { key: 'rev', label: L.colRevenue, width: 120, align: 'right', render: (r) => fmtMoney(r.revenue, c) },
      { key: 'cost', label: L.colCost, width: 120, align: 'right', render: (r) => fmtMoney(r.cost, c) },
      { key: 'pct', label: L.colCostPct, width: 82, align: 'right', bold: true, render: (r) => `${r.costPct}%` },
    ];

    drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: stationCols,
      rows: report.stations,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });
  }

  private renderVarianceSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: FbReportDataDto,
    L: ReturnType<typeof labelsFor>,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const c = report.currencyCode;

    let curY = this.drawSectionHeading(doc, fonts, L.topCostDrivers, startY);

    const driverCols: VectorTableColumn<FbReportIngredientCostDriverDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'name', label: L.colIngredient, width: 255.89, bold: true, render: (r) => r.name },
      { key: 'unit', label: L.colUnit, width: 60, render: (r) => r.unit },
      { key: 'qty', label: L.colQtyUsed, width: 100, align: 'right', render: (r) => fmtNum(r.quantityConsumed) },
      { key: 'uCost', label: L.colUnitCost, width: 110, align: 'right', render: (r) => fmtMoney(r.unitCost, c) },
      { key: 'tCost', label: L.colCost, width: 132, align: 'right', bold: true, render: (r) => fmtMoney(r.totalCost, c) },
      { key: 'share', label: L.colSharePct, width: 100, align: 'right', render: (r) => `${r.costSharePct}%` },
    ];

    curY = drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: driverCols,
      rows: report.topCostDrivers,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });

    if (curY + 95 > PDF_A4_LANDSCAPE.maxBodyY) {
      curY = onPageBreak();
    } else {
      curY += 14;
    }

    curY = this.drawSectionHeading(doc, fonts, L.topWasteItems, curY);

    const wasteCols: VectorTableColumn<FbReportWasteItemDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'name', label: L.colIngredient, width: 275.89, bold: true, render: (r) => r.name },
      { key: 'unit', label: L.colUnit, width: 60, render: (r) => r.unit },
      { key: 'qty', label: L.colWastedQty, width: 110, align: 'right', render: (r) => fmtNum(r.quantityWasted) },
      { key: 'reason', label: L.colReason, width: 162, render: (r) => r.reason || '-' },
      { key: 'cost', label: L.wasteCost, width: 150, align: 'right', bold: true, color: PDF_COLORS.rose, render: (r) => fmtMoney(r.wasteCost, c) },
    ];

    curY = drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: wasteCols,
      rows: report.topWasteItems,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });

    if (curY + 95 > PDF_A4_LANDSCAPE.maxBodyY) {
      curY = onPageBreak();
    } else {
      curY += 14;
    }

    curY = this.drawSectionHeading(doc, fonts, L.stockVariance, curY);

    const varianceCols: VectorTableColumn<FbReportStockVarianceDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'name', label: L.colIngredient, width: 215.89, bold: true, render: (r) => r.name },
      { key: 'unit', label: L.colUnit, width: 52, render: (r) => r.unit },
      { key: 'theo', label: L.colTheo, width: 95, align: 'right', render: (r) => fmtNum(r.theoreticalQty) },
      { key: 'waste', label: L.colWaste, width: 80, align: 'right', render: (r) => fmtNum(r.wasteQty) },
      { key: 'adj', label: L.colCountAdj, width: 90, align: 'right', render: (r) => fmtNum(r.countAdjustQty) },
      { key: 'act', label: L.colActual, width: 95, align: 'right', render: (r) => fmtNum(r.actualQty) },
      {
        key: 'var',
        label: L.colVariance,
        width: 130,
        align: 'right',
        bold: true,
        color: (r) =>
          Math.abs(r.varianceQty) < 0.01
            ? PDF_COLORS.muted
            : r.varianceQty > 0
              ? PDF_COLORS.rose
              : PDF_COLORS.amber,
        render: (r) =>
          `${r.varianceQty > 0 ? '+' : ''}${fmtNum(r.varianceQty)} (${fmtMoney(r.varianceCost, c)})`,
      },
    ];

    drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: varianceCols,
      rows: report.stockVariance,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });
  }

  private renderSoldItemsSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    items: FbReportSoldItemDto[],
    L: ReturnType<typeof labelsFor>,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const cols: VectorTableColumn<FbReportSoldItemDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'name', label: L.colItemName, width: 185.89, bold: true, render: (r) => r.name },
      { key: 'cat', label: L.colCategory, width: 100, render: (r) => r.categoryName },
      { key: 'st', label: L.colStation, width: 82, render: (r) => r.station },
      { key: 'qty', label: L.colQty, width: 45, align: 'right', bold: true, render: (r) => fmtNum(r.quantitySold, 0) },
      { key: 'ord', label: L.colOrders, width: 45, align: 'right', render: (r) => fmtNum(r.orderCount, 0) },
      { key: 'price', label: L.colUnitPrice, width: 65, align: 'right', render: (r) => fmtNum(r.unitPrice) },
      { key: 'rev', label: L.colRevenue, width: 75, align: 'right', render: (r) => fmtNum(r.revenue) },
      { key: 'cost', label: L.colCost, width: 70, align: 'right', render: (r) => fmtNum(r.cost) },
      {
        key: 'prof',
        label: L.colProfitMargin,
        width: 90,
        align: 'right',
        bold: true,
        color: (r) => (parseMoney(r.profit) >= 0 ? PDF_COLORS.emerald : PDF_COLORS.rose),
        render: (r) => `${fmtNum(r.profit)} (${r.marginPct}%)`,
      },
    ];

    drawStreamingTable(doc, fonts, {
      x: PDF_A4_LANDSCAPE.margin,
      startY,
      columns: cols,
      rows: items,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });
  }

  private renderVolumesSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: FbReportDataDto,
    L: ReturnType<typeof labelsFor>,
    calendarMode: PdfCalendarMode,
    locale: PdfLocale,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const c = report.currencyCode;

    let curY = this.drawSectionHeading(doc, fonts, L.dailyVolumes, startY);

    const dailyCols: VectorTableColumn<FbReportDailyVolumeDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'dt', label: L.colDate, width: 190.89, bold: true, render: (r) => formatPdfShortDate(r.date, calendarMode, locale) },
      { key: 'tot', label: L.colTotalItems, width: 110, align: 'right', render: (r) => fmtNum(r.totalItems, 0) },
      { key: 'fd', label: L.colFoodItems, width: 110, align: 'right', render: (r) => fmtNum(r.foodCount, 0) },
      { key: 'bv', label: L.colBevItems, width: 115, align: 'right', render: (r) => fmtNum(r.beverageCount, 0) },
      {
        key: 'sh',
        label: L.colShareSplit,
        width: 92,
        align: 'right',
        render: (r) => {
          const total = Math.max(1, r.totalItems);
          const fPct = Math.round((r.foodCount / total) * 100);
          return `${fPct}% / ${100 - fPct}%`;
        },
      },
      { key: 'rev', label: L.colRevenue, width: 140, align: 'right', bold: true, render: (r) => fmtMoney(r.totalRevenue, c) },
    ];

    curY = drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: dailyCols,
      rows: report.dailyVolumes,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });

    if (curY + 95 > PDF_A4_LANDSCAPE.maxBodyY) {
      curY = onPageBreak();
    } else {
      curY += 14;
    }

    curY = this.drawSectionHeading(doc, fonts, L.peakHours, curY);

    const hourCols: VectorTableColumn<FbReportHourlyPointDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'hr', label: L.colHour, width: 155.89, bold: true, render: (r) => r.hourLabel },
      { key: 'cnt', label: L.colTotalItems, width: 120, align: 'right', render: (r) => fmtNum(r.itemCount, 0) },
      { key: 'rev', label: L.colRevenue, width: 162, align: 'right', bold: true, render: (r) => fmtMoney(r.revenue, c) },
      {
        key: 'del',
        label: L.colDelayed,
        width: 110,
        align: 'right',
        color: (r) => (r.delayedCount > 0 ? PDF_COLORS.rose : PDF_COLORS.muted),
        render: (r) => String(r.delayedCount),
      },
      {
        key: 'prep',
        label: L.colAvgPrep,
        width: 110,
        align: 'right',
        render: (r) => (r.avgPrepMinutes != null ? `${r.avgPrepMinutes} min` : '-'),
      },
      {
        key: 'onTime',
        label: L.colOnTimePct,
        width: 100,
        align: 'right',
        bold: true,
        render: (r) => {
          const tot = Math.max(1, r.itemCount);
          const onTime = Math.max(0, tot - r.delayedCount);
          return `${Math.round((onTime / tot) * 100)}%`;
        },
      },
    ];

    drawStreamingTable(doc, fonts, {
      x: m,
      startY: curY,
      columns: hourCols,
      rows: report.hourlyBreakdown,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });
  }

  private renderAuditSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    orders: FbReportItemOrderInstanceDto[],
    L: ReturnType<typeof labelsFor>,
    calendarMode: PdfCalendarMode,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const cols: VectorTableColumn<FbReportItemOrderInstanceDto>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 'tm', label: L.colTime, width: 70, render: (r) => formatPdfOrderTimestamp(r.confirmedAt, calendarMode) },
      {
        key: 'tbl',
        label: L.colTableBill,
        width: 105,
        bold: true,
        render: (r) => (r.billNumber ? `${r.tableLabel} · ${r.billNumber}` : r.tableLabel),
      },
      { key: 'wtr', label: L.colWaiter, width: 82, render: (r) => r.waiterName },
      {
        key: 'it',
        label: L.colItemMods,
        width: 215.89,
        render: (r) => {
          const mods = r.modifiers?.length ? ` (${r.modifiers.join(', ')})` : '';
          const note = r.specialInstruction ? ` [${r.specialInstruction}]` : '';
          return `${r.itemName}${mods}${note}`;
        },
      },
      { key: 'cat', label: L.colCategory, width: 85, render: (r) => r.categoryName },
      { key: 'qty', label: L.colQty, width: 36, align: 'right', render: (r) => String(r.quantity) },
      { key: 'tot', label: L.colTotal, width: 65, align: 'right', bold: true, render: (r) => fmtNum(r.totalPrice) },
      {
        key: 'pay',
        label: L.colStatePay,
        width: 99,
        align: 'right',
        bold: true,
        color: (r) =>
          r.paymentStatus === 'PAID'
            ? PDF_COLORS.emerald
            : r.paymentStatus === 'CANCELLED'
              ? PDF_COLORS.rose
              : PDF_COLORS.amber,
        render: (r) =>
          r.paymentMethods?.length > 0
            ? `${r.paymentMethods.join('+')} · ${r.paymentStatus}`
            : `${r.state} · ${r.paymentStatus}`,
      },
    ];

    drawStreamingTable(doc, fonts, {
      x: PDF_A4_LANDSCAPE.margin,
      startY,
      columns: cols,
      rows: orders,
      rowHeight: 16,
      fontSize: 7.5,
      onPageBreak,
      emptyText: L.noData,
    });
  }
}
