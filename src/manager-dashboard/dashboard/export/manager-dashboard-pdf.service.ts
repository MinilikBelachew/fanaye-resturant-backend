import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import {
  formatPdfOrderTimestamp,
  formatPdfShortDate,
  type PdfCalendarMode,
  type PdfLocale,
} from '../../../common/pdf/pdf-date.util';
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
} from '../../../common/pdf/pdf-layout.util';
import { ManagerDashboardExportService } from './manager-dashboard-export.service';

export interface DashboardPdfQueryOpts {
  businessDate?: string;
  period?: string;
  fromDate?: string;
  toDate?: string;
  scope?: string;
  branchId?: string;
  waiterId?: string;
  source?: string;
  status?: string;
  sections?: string;
  calendar?: string;
  locale?: string;
  audience?: string;
}

type ExportReportPayload = Awaited<
  ReturnType<ManagerDashboardExportService['exportReport']>
>['data'];

function fmtMoney(val: number, currency = 'ETB'): string {
  const num = Number(val || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${currency} ${num}`;
}

function fmtNum(val: number): string {
  return Number(val || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function labelsFor(locale: PdfLocale) {
  if (locale === 'am') {
    return {
      managerTitle: 'የቅርንጫፍ የሥራና የፋይናንስ ሪፖርት',
      ownerTitle: 'አጠቃላይ የንግድ አፈጻጸም ሪፖርት',
      operationsSub: 'የሥራ፣ የቅርንጫፎች እና የሠራተኞች ዝርዝር',
      dailySub: 'ዕለታዊ የሽያጭ እና የትዕዛዞች ማጠቃለያ',
      ordersSub: 'የትዕዛዞች እና የአስተናጋጆች ዝርዝር',
      period: 'ጊዜ',
      preparedBy: 'ያዘጋጀው',
      generated: 'የተዘጋጀበት',
      page: 'ገጽ',
      signPrepared: 'ያዘጋጀው',
      signChecked: 'ያረጋገጠው',
      signApproved: 'ያጸደቀው',
      billed: 'የሂሳብ ገቢ',
      collections: 'የተሰበሰበ ገቢ',
      gap: 'ያልተሰበሰበ ቀሪ',
      avgCheck: 'አማካይ ሂሳብ',
      cogs: 'የግብዓት ወጪ (COGS)',
      payrollExp: 'ደመወዝ እና ወጪ',
      grossProfit: 'ጠቅላላ ትርፍ',
      netProfit: 'የተጣራ ትርፍ',
      pnlTitle: 'የትርፍ እና ኪሳራ መግለጫ',
      billedSales: 'የሽያጭ ሂሳብ',
      otherIncome: 'ሌላ ገቢ',
      wasteTrim: 'የክምችት ብክነት',
      payrollRuns: 'የደመወዝ ክፍያ',
      opExpenses: 'የሥራ ማስኬጃ ወጪ',
      stockOnHand: 'ያለ ክምችት',
      purchases: 'ግዥ',
      lowStock: 'ዝቅተኛ ክምችት',
      channelsTitle: 'የክፍያ መንገዶች',
      expensesTitle: 'ወጪዎች በምድብ',
      branchCompTitle: 'የቅርንጫፎች ንጽጽር',
      waiterTitle: 'የአስተናጋጆች ሽያጭ እና ጥሬ ገንዘብ',
      topDishesTitle: 'ብዙ የተሸጡ ምግቦች',
      stationsTitle: 'ክፍሎች (Stations)',
      colBranch: 'ቅርንጫፍ',
      colOrders: 'ትዕዛዝ',
      colBilled: 'ገቢ',
      colCollected: 'የተሰበሰበ',
      colMaterial: 'ግብዓት',
      colPayroll: 'ደመወዝ',
      colExpenses: 'ወጪ',
      colNet: 'የተጣራ',
      colWaiter: 'አስተናጋጅ',
      colCash: 'ጥሬ ገንዘብ',
      colDropped: 'ገቢ የተደረገ',
      colUndropped: 'ያልተረከበ',
      colItem: 'ምግብ / መጠጥ',
      colStation: 'ክፍል',
      colServed: 'የቀረበ',
      colCancelled: 'የተሰረዘ',
      colQueue: 'በመጠባበቅ',
      colDate: 'ቀን',
      colItems: 'ዕቃዎች',
      colGross: 'ጠቅላላ',
      colTime: 'ሰዓት',
      colTableBill: 'ጠረጴዛ / ቢል',
      colItemsList: 'ዝርዝር',
      colPayStatus: 'ክፍያ / ሁኔታ',
      colChannel: 'መንገድ',
      colCategory: 'ምድብ',
      colShare: 'ድርሻ',
      colAmount: 'መጠን',
      ordersWord: 'ትዕዛዞች',
      coversWord: 'እንግዶች',
      cashWord: 'ጥሬ ገንዘብ',
      avgPrepWord: 'አማካይ ዝግጅት',
      marginWord: 'የትርፍ %',
      billsTotal: 'የቢሎች ድምር',
      paidWord: 'የተከፈለ',
      unpaidWord: 'ያልተከፈለ',
      noData: 'ምንም መረጃ የለም',
    };
  }
  return {
    managerTitle: 'Branch Operations & Financial Report',
    ownerTitle: 'Executive Business Performance Report',
    operationsSub: 'Operations, Staff & Branch Breakdown',
    dailySub: 'Day-by-Day Sales & Orders Summary',
    ordersSub: 'Daily Orders & Waiters Detail',
    period: 'Period',
    preparedBy: 'Prepared by',
    generated: 'Generated',
    page: 'Page',
    signPrepared: 'Prepared by',
    signChecked: 'Checked by',
    signApproved: 'Approved by',
    billed: 'Billed Revenue',
    collections: 'Collections',
    gap: 'Uncollected Gap',
    avgCheck: 'Avg Check',
    cogs: 'Material / COGS',
    payrollExp: 'Payroll & Expenses',
    grossProfit: 'Gross Profit',
    netProfit: 'Net Profit',
    pnlTitle: 'Profit & Loss Statement',
    billedSales: 'Billed Sales',
    otherIncome: 'Other Income',
    wasteTrim: 'Inventory Waste & Trim',
    payrollRuns: 'Payroll Runs',
    opExpenses: 'Operating Expenses',
    stockOnHand: 'Stock on hand',
    purchases: 'Purchases',
    lowStock: 'Low stock',
    channelsTitle: 'Payment Channels',
    expensesTitle: 'Operating Expenses by Category',
    branchCompTitle: 'Branch-by-Branch Performance',
    waiterTitle: 'Waiter Sales & Cash Custody',
    topDishesTitle: 'Top Menu Items',
    stationsTitle: 'Stations',
    colBranch: 'Branch',
    colOrders: 'Orders',
    colBilled: 'Billed',
    colCollected: 'Collected',
    colMaterial: 'COGS',
    colPayroll: 'Payroll',
    colExpenses: 'Expenses',
    colNet: 'Net',
    colWaiter: 'Waiter',
    colCash: 'Cash',
    colDropped: 'Dropped',
    colUndropped: 'Undropped',
    colItem: 'Item',
    colStation: 'Station',
    colServed: 'Served',
    colCancelled: 'Cancel',
    colQueue: 'Queue',
    colDate: 'Date',
    colItems: 'Items',
    colGross: 'Gross',
    colTime: 'Time',
    colTableBill: 'Table / Bill #',
    colItemsList: 'Items Summary',
    colPayStatus: 'Payment / Status',
    colChannel: 'Channel',
    colCategory: 'Category',
    colShare: 'Share',
    colAmount: 'Amount',
    ordersWord: 'orders',
    coversWord: 'covers',
    cashWord: 'Cash',
    avgPrepWord: 'Avg prep',
    marginWord: 'Margin',
    billsTotal: 'Bills Total',
    paidWord: 'Paid',
    unpaidWord: 'Unpaid',
    noData: 'No records in period',
  };
}

@Injectable()
export class ManagerDashboardPdfService {
  constructor(private readonly exporter: ManagerDashboardExportService) {}

  async streamDashboardPdf(
    userId: string,
    opts: DashboardPdfQueryOpts,
    res: Response,
  ): Promise<void> {
    const report = (
      await this.exporter.exportReport(userId, {
        businessDate: opts.businessDate,
        period: opts.period,
        fromDate: opts.fromDate,
        toDate: opts.toDate,
        scope: opts.scope,
        branchId: opts.branchId,
        waiterId: opts.waiterId,
        source: opts.source,
        status: opts.status,
        maxOrderRows: null,
      })
    ).data;

    const calendarMode: PdfCalendarMode =
      String(opts.calendar || '').toUpperCase() === 'GREGORIAN'
        ? 'GREGORIAN'
        : 'ETHIOPIAN';
    const locale: PdfLocale = opts.locale === 'am' ? 'am' : 'en';
    const audience = opts.audience === 'owner' ? 'owner' : 'manager';
    const secRaw = (opts.sections || 'summary,operations,orders')
      .split(',')
      .map((s) => s.trim().toLowerCase());
    const secSet = new Set(secRaw.filter(Boolean));
    if (secSet.size === 0) {
      secSet.add('summary');
      secSet.add('operations');
      secSet.add('orders');
    }

    const L = labelsFor(locale);
    const { doc, fonts } = createLandscapePdfDocument();
    const safeName = (report.restaurantName || 'restaurant')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-');
    pipePdfToResponse(
      res,
      doc,
      `${safeName}-${audience}-report-${report.fromDate}-to-${report.toDate}.pdf`,
    );

    const dateText =
      report.fromDate === report.toDate
        ? formatPdfShortDate(report.fromDate, calendarMode, locale)
        : `${formatPdfShortDate(report.fromDate, calendarMode, locale)} - ${formatPdfShortDate(report.toDate, calendarMode, locale)}`;

    const filterParts: string[] = [];
    if (opts.waiterId) {
      const w = report.filterOptions.waiters.find(
        (x) => x.id === opts.waiterId,
      );
      if (w) filterParts.push(`${L.colWaiter}: ${w.name}`);
    }
    if (opts.source && opts.source !== 'ALL') {
      filterParts.push(opts.source);
    }
    if (opts.status && opts.status !== 'ALL') {
      filterParts.push(opts.status);
    }
    const filterNote = filterParts.length ? filterParts.join(' · ') : null;

    const generatedText = `${L.generated}: ${new Date(report.generatedAt).toLocaleString()}`;
    let pageNumber = 1;
    let hasFirstPageRendered = false;

    const startNewPage = (subtitle: string, isContinuing = false): number => {
      if (hasFirstPageRendered) {
        drawPageFooter(doc, fonts, {
          leftText: `${report.restaurantName} · ${report.branchName}`,
          centerText: generatedText,
          pageLabel: `${L.page} ${pageNumber}`,
        });
        doc.addPage({
          size: 'A4',
          layout: 'landscape',
          margin: PDF_A4_LANDSCAPE.margin,
        });
        pageNumber += 1;
      } else if (isContinuing) {
        // safety
      }
      hasFirstPageRendered = true;
      return drawReportHeader(doc, fonts, {
        restaurantName: report.restaurantName,
        subtitle,
        rightTop: `${report.branchName} · ${dateText}`,
        rightBottom: `${L.period}: ${report.periodLabel} · ${L.preparedBy}: ${report.preparedBy}`,
        filterNote,
      });
    };

    if (secSet.has('summary')) {
      const startY = startNewPage(
        audience === 'owner' ? L.ownerTitle : L.managerTitle,
      );
      this.renderSummaryPage(doc, fonts, report, L, startY);
    }

    if (secSet.has('operations')) {
      const startY = startNewPage(L.operationsSub);
      this.renderOperationsSection(
        doc,
        fonts,
        report,
        L,
        calendarMode,
        locale,
        startY,
        (sub) => startNewPage(sub, true),
      );
    }

    if (secSet.has('orders')) {
      const startY = startNewPage(
        `${L.ordersSub} (${report.totalMatchingOrders})`,
      );
      this.renderOrdersSection(
        doc,
        fonts,
        report,
        L,
        calendarMode,
        startY,
        () => startNewPage(`${L.ordersSub} (${report.totalMatchingOrders})`, true),
      );
    }

    drawPageFooter(doc, fonts, {
      leftText: `${report.restaurantName} · ${report.branchName}`,
      centerText: generatedText,
      pageLabel: `${L.page} ${pageNumber}`,
      signatures: [L.signPrepared, L.signChecked, L.signApproved],
    });

    doc.end();
  }

  private renderSummaryPage(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: ExportReportPayload,
    L: ReturnType<typeof labelsFor>,
    startY: number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const cw = PDF_A4_LANDSCAPE.contentWidth;
    const c = report.currencyCode;
    const k = report.kpis;
    const f = report.finance;

    const kpis = [
      {
        label: L.billed,
        value: fmtMoney(k.billedRevenue, c),
        sub: `${k.ordersCount} ${L.ordersWord} · ${k.coversCount} ${L.coversWord}`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.collections,
        value: fmtMoney(k.collections, c),
        sub: `${L.cashWord}: ${fmtMoney(k.cashCollected, c)}`,
        color: PDF_COLORS.emerald,
      },
      {
        label: L.gap,
        value: fmtMoney(k.collectionGap, c),
        sub: `${L.colCancelled}: ${fmtMoney(k.cancelledAmount, c)}`,
        color: k.collectionGap > 0 ? PDF_COLORS.amber : PDF_COLORS.ink,
      },
      {
        label: L.avgCheck,
        value: fmtMoney(k.avgCheck, c),
        sub: `${L.avgPrepWord}: ${k.avgPrepMinutes} min`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.cogs,
        value: fmtMoney(f.materialCost, c),
        sub: `${f.foodCostPct}% · ${L.wasteTrim}: ${fmtMoney(f.wasteCost, c)}`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.payrollExp,
        value: fmtMoney(f.payrollCost + f.manualExpenses, c),
        sub: `${L.colPayroll}: ${fmtMoney(f.payrollCost, c)}`,
        color: PDF_COLORS.ink,
      },
      {
        label: L.grossProfit,
        value: fmtMoney(f.grossProfit, c),
        sub: `${L.marginWord}: ${f.grossMarginPct}%`,
        color: f.grossProfit >= 0 ? PDF_COLORS.emerald : PDF_COLORS.rose,
      },
      {
        label: L.netProfit,
        value: fmtMoney(f.netProfit, c),
        sub: `${L.marginWord}: ${f.netMarginPct}%`,
        color: f.netProfit >= 0 ? PDF_COLORS.emerald : PDF_COLORS.rose,
      },
    ];

    const gap = 8;
    const cardW = (cw - gap * 3) / 4;
    const cardH = 44;

    kpis.forEach((tile, idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      const x = m + col * (cardW + gap);
      const y = startY + row * (cardH + 7);
      doc
        .save()
        .roundedRect(x, y, cardW, cardH, 4)
        .fillAndStroke('#f8fafc', PDF_COLORS.border)
        .restore();
      drawMixedText(doc, fonts, tile.label.toUpperCase(), x + 8, y + 6, {
        width: cardW - 16,
        fontSize: 7,
        bold: true,
        color: PDF_COLORS.muted,
      });
      drawMixedText(doc, fonts, tile.value, x + 8, y + 17, {
        width: cardW - 16,
        fontSize: 10.5,
        bold: true,
        color: tile.color,
      });
      drawMixedText(doc, fonts, tile.sub, x + 8, y + 31, {
        width: cardW - 16,
        fontSize: 7,
        color: PDF_COLORS.slate,
      });
    });

    const colsY = startY + cardH * 2 + 20;
    const halfGap = 14;
    const halfW = (cw - halfGap) / 2;

    // Left panel: P&L statement + Inventory summary strip
    const pnlH = 262;
    doc
      .save()
      .roundedRect(m, colsY, halfW, pnlH, 4)
      .strokeColor(PDF_COLORS.border)
      .lineWidth(0.75)
      .stroke()
      .restore();
    drawMixedText(doc, fonts, L.pnlTitle.toUpperCase(), m + 10, colsY + 9, {
      width: halfW - 20,
      fontSize: 8.5,
      bold: true,
      color: PDF_COLORS.ink,
    });

    const pnlRows = [
      { label: L.billedSales, val: fmtMoney(k.billedRevenue, c), bold: false },
      { label: L.otherIncome, val: fmtMoney(k.otherIncome, c), bold: false },
      { label: L.cogs, val: `-${fmtMoney(f.cogsCost, c)}`, bold: false },
      { label: L.wasteTrim, val: `-${fmtMoney(f.wasteCost, c)}`, bold: false },
      {
        label: `${L.grossProfit} (${f.grossMarginPct}%)`,
        val: fmtMoney(f.grossProfit, c),
        bold: true,
      },
      {
        label: `${L.payrollRuns} (${f.payrollRunsCount})`,
        val: `-${fmtMoney(f.payrollCost, c)}`,
        bold: false,
      },
      {
        label: L.opExpenses,
        val: `-${fmtMoney(f.manualExpenses, c)}`,
        bold: false,
      },
      {
        label: `${L.netProfit} (${f.netMarginPct}%)`,
        val: fmtMoney(f.netProfit, c),
        bold: true,
        highlight: true,
      },
    ];

    let rowY = colsY + 26;
    for (const r of pnlRows) {
      if (r.highlight) {
        doc
          .save()
          .rect(m + 8, rowY - 2, halfW - 16, 20)
          .fill(PDF_COLORS.headerBg)
          .restore();
      }
      drawMixedText(doc, fonts, r.label, m + 12, rowY + 3, {
        width: halfW - 135,
        fontSize: 8.5,
        bold: r.bold,
        color: PDF_COLORS.ink,
      });
      drawMixedText(doc, fonts, r.val, m + halfW - 125, rowY + 3, {
        width: 113,
        fontSize: 8.5,
        bold: r.bold,
        color: PDF_COLORS.ink,
        align: 'right',
      });
      rowY += 21;
      doc
        .save()
        .moveTo(m + 10, rowY - 2)
        .lineTo(m + halfW - 10, rowY - 2)
        .lineWidth(0.4)
        .strokeColor('#e2e8f0')
        .stroke()
        .restore();
    }

    const invY = colsY + pnlH - 46;
    doc
      .save()
      .roundedRect(m + 10, invY, halfW - 20, 36, 3)
      .fill('#f8fafc')
      .restore();
    const invColW = (halfW - 28) / 3;
    const invStats = [
      { label: L.stockOnHand, value: fmtMoney(f.stockOnHandValue, c) },
      { label: L.purchases, value: fmtMoney(f.purchasesCost, c) },
      { label: L.lowStock, value: String(f.lowStockCount) },
    ];
    invStats.forEach((st, idx) => {
      const sx = m + 14 + idx * invColW;
      drawMixedText(doc, fonts, st.label.toUpperCase(), sx, invY + 5, {
        width: invColW - 6,
        fontSize: 6.5,
        bold: true,
        color: PDF_COLORS.muted,
      });
      drawMixedText(doc, fonts, st.value, sx, invY + 17, {
        width: invColW - 6,
        fontSize: 8.5,
        bold: true,
        color: idx === 2 && f.lowStockCount > 0 ? PDF_COLORS.amber : PDF_COLORS.ink,
      });
    });

    // Right column: Channels + Manual Expenses by Category
    const rightX = m + halfW + halfGap;
    const chBoxH = 128;
    doc
      .save()
      .roundedRect(rightX, colsY, halfW, chBoxH, 4)
      .strokeColor(PDF_COLORS.border)
      .lineWidth(0.75)
      .stroke()
      .restore();
    drawMixedText(
      doc,
      fonts,
      L.channelsTitle.toUpperCase(),
      rightX + 10,
      colsY + 8,
      { width: halfW - 20, fontSize: 8.5, bold: true },
    );
    drawStreamingTable(doc, fonts, {
      x: rightX + 8,
      startY: colsY + 23,
      columns: [
        { key: 'name', label: L.colChannel, width: halfW - 180, render: (r) => r.name, bold: true },
        { key: 'share', label: L.colShare, width: 55, align: 'right', render: (r) => `${r.sharePct}%` },
        { key: 'amt', label: L.colAmount, width: 109, align: 'right', bold: true, render: (r) => fmtMoney(r.amount, c) },
      ],
      rows: report.channels.slice(0, 5),
      rowHeight: 16,
      headerHeight: 16,
      fontSize: 8,
      maxY: colsY + chBoxH - 4,
      onPageBreak: () => colsY + 23,
      emptyText: L.noData,
    });

    const expY = colsY + chBoxH + 10;
    const expH = pnlH - chBoxH - 10;
    doc
      .save()
      .roundedRect(rightX, expY, halfW, expH, 4)
      .strokeColor(PDF_COLORS.border)
      .lineWidth(0.75)
      .stroke()
      .restore();
    drawMixedText(
      doc,
      fonts,
      L.expensesTitle.toUpperCase(),
      rightX + 10,
      expY + 8,
      { width: halfW - 20, fontSize: 8.5, bold: true },
    );
    drawStreamingTable(doc, fonts, {
      x: rightX + 8,
      startY: expY + 23,
      columns: [
        { key: 'name', label: L.colCategory, width: halfW - 180, render: (r) => r.name, bold: true },
        { key: 'share', label: L.colShare, width: 55, align: 'right', render: (r) => `${r.sharePct}%` },
        { key: 'amt', label: L.colAmount, width: 109, align: 'right', bold: true, render: (r) => fmtMoney(r.amount, c) },
      ],
      rows: f.expensesByCategory.slice(0, 5),
      rowHeight: 16,
      headerHeight: 16,
      fontSize: 8,
      maxY: expY + expH - 4,
      onPageBreak: () => expY + 23,
      emptyText: L.noData,
    });
  }

  private renderOperationsSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: ExportReportPayload,
    L: ReturnType<typeof labelsFor>,
    calendarMode: PdfCalendarMode,
    locale: PdfLocale,
    initialY: number,
    onNewPage: (subtitle: string) => number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const cw = PDF_A4_LANDSCAPE.contentWidth;
    const c = report.currencyCode;
    let y = initialY;

    if (report.branchBreakdown.length > 1 || report.scope === 'all') {
      drawMixedText(doc, fonts, L.branchCompTitle.toUpperCase(), m, y, {
        width: cw,
        fontSize: 9,
        bold: true,
      });
      y += 14;
      y = drawStreamingTable(doc, fonts, {
        x: m,
        startY: y,
        columns: [
          { key: 'b', label: L.colBranch, width: 145.89, bold: true, render: (r) => r.branchName },
          { key: 'o', label: L.colOrders, width: 56, align: 'right', render: (r) => String(r.ordersCount) },
          { key: 'rev', label: L.colBilled, width: 98, align: 'right', render: (r) => fmtMoney(r.billedRevenue, c) },
          { key: 'col', label: L.colCollected, width: 98, align: 'right', color: PDF_COLORS.emerald, render: (r) => fmtMoney(r.collections, c) },
          { key: 'mat', label: L.colMaterial, width: 96, align: 'right', render: (r) => fmtMoney(r.materialCost, c) },
          { key: 'pay', label: L.colPayroll, width: 96, align: 'right', render: (r) => fmtMoney(r.payrollCost, c) },
          { key: 'exp', label: L.colExpenses, width: 96, align: 'right', render: (r) => fmtMoney(r.manualExpenses, c) },
          { key: 'net', label: L.colNet, width: 100, align: 'right', bold: true, render: (r) => fmtMoney(r.netProfit, c) },
        ],
        rows: report.branchBreakdown,
        rowHeight: 16,
        fontSize: 8,
        onPageBreak: () => onNewPage(L.operationsSub),
        emptyText: L.noData,
      });
      y += 14;
    }

    if (y + 90 > PDF_A4_LANDSCAPE.maxBodyY) {
      y = onNewPage(L.operationsSub);
    }
    drawMixedText(doc, fonts, L.waiterTitle.toUpperCase(), m, y, {
      width: cw,
      fontSize: 9,
      bold: true,
    });
    y += 14;
    y = drawStreamingTable(doc, fonts, {
      x: m,
      startY: y,
      columns: [
        { key: 'w', label: L.colWaiter, width: 195.89, bold: true, render: (r) => r.waiterName },
        { key: 'o', label: L.colOrders, width: 70, align: 'right', render: (r) => String(r.ordersCount) },
        { key: 'n', label: L.colNet, width: 130, align: 'right', bold: true, render: (r) => fmtMoney(r.netSales, c) },
        { key: 'cc', label: L.colCash, width: 130, align: 'right', render: (r) => fmtMoney(r.cashCollected, c) },
        { key: 'cd', label: L.colDropped, width: 130, align: 'right', color: PDF_COLORS.emerald, render: (r) => fmtMoney(r.cashDropped, c) },
        { key: 'cu', label: L.colUndropped, width: 130, align: 'right', color: PDF_COLORS.amber, render: (r) => fmtMoney(r.undroppedCash, c) },
      ],
      rows: report.waiterSummary,
      rowHeight: 16,
      fontSize: 8,
      onPageBreak: () => onNewPage(L.operationsSub),
      emptyText: L.noData,
    });
    y += 14;

    if (y + 110 > PDF_A4_LANDSCAPE.maxBodyY) {
      y = onNewPage(L.operationsSub);
    }

    const halfGap = 14;
    const halfW = (cw - halfGap) / 2;
    const dishCols: VectorTableColumn<(typeof report.topDishes)[number]>[] = [
      { key: 'n', label: L.colItem, width: halfW - 155, bold: true, render: (r) => r.name },
      { key: 'o', label: L.colOrders, width: 55, align: 'right', render: (r) => String(r.orders) },
      { key: 'rev', label: L.colAmount, width: 100, align: 'right', bold: true, render: (r) => fmtMoney(r.revenue, c) },
    ];
    const stationCols: VectorTableColumn<(typeof report.stationThroughput)[number]>[] = [
      { key: 's', label: L.colStation, width: halfW - 165, bold: true, render: (r) => r.station },
      { key: 'sv', label: L.colServed, width: 55, align: 'right', color: PDF_COLORS.emerald, render: (r) => String(r.served) },
      { key: 'cn', label: L.colCancelled, width: 55, align: 'right', color: PDF_COLORS.rose, render: (r) => String(r.cancelled) },
      { key: 'q', label: L.colQueue, width: 55, align: 'right', render: (r) => String(r.queued + r.inPrep + r.ready) },
    ];

    drawMixedText(doc, fonts, L.topDishesTitle.toUpperCase(), m, y, {
      width: halfW,
      fontSize: 9,
      bold: true,
    });
    drawMixedText(doc, fonts, L.stationsTitle.toUpperCase(), m + halfW + halfGap, y, {
      width: halfW,
      fontSize: 9,
      bold: true,
    });
    const yLeft = drawStreamingTable(doc, fonts, {
      x: m,
      startY: y + 14,
      columns: dishCols,
      rows: report.topDishes.slice(0, 8),
      rowHeight: 15,
      fontSize: 8,
      onPageBreak: () => onNewPage(L.operationsSub),
      emptyText: L.noData,
    });
    const yRight = drawStreamingTable(doc, fonts, {
      x: m + halfW + halfGap,
      startY: y + 14,
      columns: stationCols,
      rows: report.stationThroughput.slice(0, 8),
      rowHeight: 15,
      fontSize: 8,
      onPageBreak: () => onNewPage(L.operationsSub),
      emptyText: L.noData,
    });
    y = Math.max(yLeft, yRight) + 14;

    if (report.dailyBreakdown.length > 0) {
      y = onNewPage(L.dailySub);
      drawStreamingTable(doc, fonts, {
        x: m,
        startY: y,
        columns: [
          {
            key: 'd',
            label: L.colDate,
            width: 175.89,
            bold: true,
            render: (r) => formatPdfShortDate(r.date, calendarMode, locale),
          },
          { key: 'o', label: L.colOrders, width: 80, align: 'right', render: (r) => String(r.ordersCount) },
          { key: 'i', label: L.colItems, width: 80, align: 'right', render: (r) => String(r.itemsCount) },
          { key: 'g', label: L.colGross, width: 112, align: 'right', render: (r) => fmtMoney(r.grossSales, c) },
          { key: 'ca', label: L.colCancelled, width: 112, align: 'right', color: PDF_COLORS.rose, render: (r) => fmtMoney(r.cancelledAmount, c) },
          { key: 'n', label: L.colNet, width: 113, align: 'right', bold: true, render: (r) => fmtMoney(r.netSales, c) },
          { key: 'co', label: L.colCollected, width: 113, align: 'right', color: PDF_COLORS.emerald, bold: true, render: (r) => fmtMoney(r.collections, c) },
        ],
        rows: report.dailyBreakdown,
        rowHeight: 16,
        fontSize: 8,
        onPageBreak: () => onNewPage(L.dailySub),
        emptyText: L.noData,
      });
    }
  }

  private renderOrdersSection(
    doc: PDFKit.PDFDocument,
    fonts: PdfFontSet,
    report: ExportReportPayload,
    L: ReturnType<typeof labelsFor>,
    calendarMode: PdfCalendarMode,
    startY: number,
    onPageBreak: () => number,
  ): void {
    const m = PDF_A4_LANDSCAPE.margin;
    const cw = PDF_A4_LANDSCAPE.contentWidth;
    const showBranch =
      report.scope === 'all' && report.filterOptions.branches.length > 1;

    const cols: VectorTableColumn<(typeof report.orders)[number]>[] = [
      { key: 'idx', label: '#', width: 28, align: 'center', color: PDF_COLORS.muted, render: (_r, i) => String(i + 1) },
      { key: 't', label: L.colTime, width: 68, render: (r) => formatPdfOrderTimestamp(r.confirmedAt, calendarMode) },
      ...(showBranch
        ? [{ key: 'br', label: L.colBranch, width: 72, render: (r: (typeof report.orders)[number]) => r.branchName } satisfies VectorTableColumn<(typeof report.orders)[number]>]
        : []),
      {
        key: 'src',
        label: L.colTableBill,
        width: 108,
        bold: true,
        render: (r) => (r.billNumber ? `${r.sourceLabel} · ${r.billNumber}` : r.sourceLabel),
      },
      { key: 'w', label: L.colWaiter, width: 82, render: (r) => r.waiterName },
      {
        key: 'it',
        label: L.colItemsList,
        width: showBranch ? 178.89 : 250.89,
        render: (r) => r.itemsSummary || '-',
      },
      { key: 'gr', label: L.colGross, width: 54, align: 'right', render: (r) => fmtNum(r.grossAmount) },
      {
        key: 'cn',
        label: L.colCancelled,
        width: 48,
        align: 'right',
        color: (r) => (r.cancelledAmount > 0 ? PDF_COLORS.rose : PDF_COLORS.muted),
        render: (r) => (r.cancelledAmount > 0 ? fmtNum(r.cancelledAmount) : '-'),
      },
      { key: 'nt', label: L.colNet, width: 57, align: 'right', bold: true, render: (r) => fmtNum(r.netAmount) },
      {
        key: 'st',
        label: L.colPayStatus,
        width: 90,
        align: 'right',
        bold: true,
        color: (r) =>
          r.billStatus === 'PAID'
            ? PDF_COLORS.emerald
            : r.billStatus === 'CANCELLED'
              ? PDF_COLORS.rose
              : PDF_COLORS.amber,
        render: (r) =>
          r.paymentMethods.length > 0
            ? `${r.paymentMethods.join('+')} · ${r.billStatus}`
            : r.billStatus,
      },
    ];

    let endY = drawStreamingTable(doc, fonts, {
      x: m,
      startY,
      columns: cols,
      rows: report.orders,
      rowHeight: 16,
      fontSize: 7.5,
      maxY: PDF_A4_LANDSCAPE.maxBodyY - 28,
      onPageBreak,
      emptyText: L.noData,
    });

    if (endY + 30 > PDF_A4_LANDSCAPE.maxBodyY) {
      endY = onPageBreak();
    }

    const sum = report.ordersSummary;
    const c = report.currencyCode;
    const summaryY = endY + 8;
    doc
      .save()
      .roundedRect(m, summaryY, cw, 24, 3)
      .fillAndStroke(PDF_COLORS.headerBg, PDF_COLORS.border)
      .restore();

    const leftText = `${L.ordersWord}: ${sum.ordersCount}   |   ${L.colGross}: ${fmtMoney(sum.grossAmount, c)}   |   ${L.colCancelled}: ${fmtMoney(sum.cancelledAmount, c)}   |   ${L.colNet}: ${fmtMoney(sum.netAmount, c)}`;
    const rightText = `${L.billsTotal}: ${fmtMoney(sum.distinctBillTotal, c)}   |   ${L.paidWord}: ${fmtMoney(sum.distinctBillPaid, c)}   |   ${L.unpaidWord}: ${fmtMoney(sum.distinctUnpaidGap, c)}`;
    drawMixedText(doc, fonts, leftText, m + 8, summaryY + 8, {
      width: 420,
      fontSize: 7.5,
      bold: true,
      color: PDF_COLORS.ink,
    });
    drawMixedText(doc, fonts, rightText, m + 428, summaryY + 8, {
      width: cw - 436,
      fontSize: 7.5,
      bold: true,
      color: PDF_COLORS.ink,
      align: 'right',
    });
  }
}
