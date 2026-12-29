import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import {
  formatPdfPeriodCode,
  formatPdfSlashDate,
  type PdfCalendarMode,
} from '../../common/pdf/pdf-date.util';
import {
  createLandscapePdfDocument,
  drawMixedText,
  drawPageFooter,
  PDF_A4_LANDSCAPE,
  PDF_COLORS,
  pipePdfToResponse,
} from '../../common/pdf/pdf-layout.util';
import { StoreSheetPdfQueryDto } from '../dto/inventory.dto';
import { InventoryAnalyticsService } from './inventory-analytics.service';
import type { StoreSheetDayMeta, StoreSheetItemRow } from './store-sheet.util';

function formatCellQty(
  value: number,
  options: { showZero?: boolean; blank?: boolean },
): string {
  if (options.blank) return '';
  if (value === 0 && !options.showZero) return '';
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

interface StoreSheetPageSlice {
  pageIndex: number;
  totalPages: number;
  days: StoreSheetDayMeta[];
  dayOffset: number;
  items: StoreSheetItemRow[];
  blankRowsCount: number;
}

function paginateSheet(
  days: StoreSheetDayMeta[],
  items: StoreSheetItemRow[],
  daysPerPage: number,
  rowsPerPage: number,
  minBlankRows: number,
): StoreSheetPageSlice[] {
  const daySlices: Array<{ days: StoreSheetDayMeta[]; offset: number }> = [];
  for (let i = 0; i < days.length; i += daysPerPage) {
    daySlices.push({ days: days.slice(i, i + daysPerPage), offset: i });
  }
  if (daySlices.length === 0) daySlices.push({ days: [], offset: 0 });

  const rowSlices: Array<{ items: StoreSheetItemRow[]; blankRowsCount: number }> =
    [];
  if (items.length === 0) {
    rowSlices.push({ items: [], blankRowsCount: Math.max(14, minBlankRows) });
  } else {
    for (let i = 0; i < items.length; i += rowsPerPage) {
      const slice = items.slice(i, i + rowsPerPage);
      const deficit =
        slice.length < minBlankRows ? minBlankRows - slice.length : 0;
      rowSlices.push({ items: slice, blankRowsCount: deficit });
    }
  }

  const totalPages = daySlices.length * rowSlices.length;
  const pages: StoreSheetPageSlice[] = [];
  let pageIndex = 0;
  for (const rSlice of rowSlices) {
    for (const dSlice of daySlices) {
      pages.push({
        pageIndex,
        totalPages,
        days: dSlice.days,
        dayOffset: dSlice.offset,
        items: rSlice.items,
        blankRowsCount: rSlice.blankRowsCount,
      });
      pageIndex += 1;
    }
  }
  return pages;
}

@Injectable()
export class InventoryStoreSheetPdfService {
  constructor(private readonly analytics: InventoryAnalyticsService) {}

  async streamStoreSheetPdf(
    userId: string,
    query: StoreSheetPdfQueryDto,
    res: Response,
  ): Promise<void> {
    const sheet = (await this.analytics.getStoreSheet(userId, query)).data;

    const calendarMode: PdfCalendarMode =
      String(query.calendar || '').toUpperCase() === 'GREGORIAN'
        ? 'GREGORIAN'
        : 'ETHIOPIAN';
    const fillMode =
      String(query.fillMode || '').toLowerCase() === 'blank'
        ? 'blank'
        : 'filled';
    const headerScript =
      String(query.headerScript || '').toLowerCase() === 'en' ? 'en' : 'am';
    const isAm = query.locale === 'am';
    const daysPerPage = Math.max(
      1,
      Math.min(6, Number(query.daysPerPage) || 4),
    );
    const rowsPerPage = 22;
    const minBlankRows = fillMode === 'blank' ? 20 : 10;

    const pages = paginateSheet(
      sheet.days,
      sheet.items,
      daysPerPage,
      rowsPerPage,
      minBlankRows,
    );

    const storeName = sheet.location?.name || 'Store';
    const periodCode = formatPdfPeriodCode(sheet.from, sheet.to, calendarMode);
    const formTitle = `${storeName}  ${periodCode}  FORM`;

    const labels =
      headerScript === 'am'
        ? {
            item: 'ዝርዝር',
            inStore: 'እስቶር ያለ',
            inQty: 'ወደ እስቶር የገባ',
            outQty: 'ከእስቶር የወጣ',
          }
        : {
            item: 'Item',
            inStore: 'In Store',
            inQty: 'In',
            outQty: 'Out',
          };

    const sigs = isAm
      ? ['ያዘጋጀው', 'እስቶር ጠባቂ', 'ያጸደቀው']
      : ['Prepared by', 'Storekeeper', 'Approved by'];

    const { doc, fonts } = createLandscapePdfDocument();
    const safeStore = storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    pipePdfToResponse(
      res,
      doc,
      `${safeStore}-${sheet.from}-to-${sheet.to}.pdf`,
    );

    const m = PDF_A4_LANDSCAPE.margin;
    const cw = PDF_A4_LANDSCAPE.contentWidth;

    pages.forEach((page, pIdx) => {
      if (pIdx > 0) {
        doc.addPage({
          size: 'A4',
          layout: 'landscape',
          margin: m,
        });
      }

      if (sheet.restaurantName) {
        drawMixedText(doc, fonts, sheet.restaurantName, m, m, {
          width: cw,
          fontSize: 13,
          bold: true,
          color: PDF_COLORS.ink,
          align: 'center',
        });
      }
      drawMixedText(doc, fonts, formTitle, m, m + 16, {
        width: cw,
        fontSize: 10.5,
        bold: true,
        color: PDF_COLORS.darkBorder,
        align: 'center',
      });

      const pageTag = isAm
        ? `ገጽ ${page.pageIndex + 1} ከ ${page.totalPages}`
        : `Page ${page.pageIndex + 1} of ${page.totalPages}`;
      drawMixedText(doc, fonts, pageTag, m + cw - 150, m + 4, {
        width: 150,
        fontSize: 8,
        color: PDF_COLORS.muted,
        align: 'right',
      });

      const tableY = m + 34;
      const itemColW = page.days.length > 0 ? 165.89 : cw;
      const dayColW =
        page.days.length > 0 ? (cw - itemColW) / page.days.length : 0;
      const subColW = dayColW / 3;
      const headerRow1H = 16;
      const headerRow2H = 22;
      const headerTotalH = headerRow1H + headerRow2H;

      // Header backgrounds
      doc
        .save()
        .rect(m, tableY, cw, headerTotalH)
        .fillAndStroke('#f1f5f9', PDF_COLORS.darkBorder)
        .restore();

      drawMixedText(doc, fonts, labels.item, m + 6, tableY + 13, {
        width: itemColW - 12,
        fontSize: 8.5,
        bold: true,
        color: PDF_COLORS.ink,
      });

      page.days.forEach((day, dIdx) => {
        const dx = m + itemColW + dIdx * dayColW;
        doc
          .save()
          .moveTo(dx, tableY)
          .lineTo(dx, tableY + headerTotalH)
          .lineWidth(0.9)
          .strokeColor(PDF_COLORS.darkBorder)
          .stroke()
          .restore();

        drawMixedText(
          doc,
          fonts,
          formatPdfSlashDate(day.date, calendarMode),
          dx + 2,
          tableY + 3.5,
          {
            width: dayColW - 4,
            fontSize: 8.5,
            bold: true,
            color: PDF_COLORS.ink,
            align: 'center',
          },
        );

        doc
          .save()
          .moveTo(dx, tableY + headerRow1H)
          .lineTo(dx + dayColW, tableY + headerRow1H)
          .lineWidth(0.7)
          .strokeColor(PDF_COLORS.darkBorder)
          .stroke()
          .restore();

        const subHeaders = [labels.inStore, labels.inQty, labels.outQty];
        subHeaders.forEach((lbl, sIdx) => {
          const sx = dx + sIdx * subColW;
          if (sIdx > 0) {
            doc
              .save()
              .moveTo(sx, tableY + headerRow1H)
              .lineTo(sx, tableY + headerTotalH)
              .lineWidth(0.5)
              .strokeColor(PDF_COLORS.darkBorder)
              .stroke()
              .restore();
          }
          drawMixedText(doc, fonts, lbl, sx + 2, tableY + headerRow1H + 6, {
            width: subColW - 4,
            fontSize: 7,
            bold: true,
            color: PDF_COLORS.darkBorder,
            align: 'center',
          });
        });
      });

      const rowH = 19;
      let y = tableY + headerTotalH;
      const totalRowsOnPage = page.items.length + page.blankRowsCount;

      for (let rIdx = 0; rIdx < totalRowsOnPage; rIdx++) {
        const item = rIdx < page.items.length ? page.items[rIdx] : null;
        if (rIdx % 2 === 1 && item) {
          doc
            .save()
            .rect(m, y, cw, rowH)
            .fill('#f8fafc')
            .restore();
        }
        doc
          .save()
          .rect(m, y, cw, rowH)
          .lineWidth(0.5)
          .strokeColor(PDF_COLORS.darkBorder)
          .stroke()
          .restore();

        if (item) {
          drawMixedText(
            doc,
            fonts,
            `${item.name} (${item.unit})`,
            m + 5,
            y + 5.5,
            {
              width: itemColW - 10,
              fontSize: 7.5,
              bold: true,
              color: PDF_COLORS.ink,
            },
          );
        }

        page.days.forEach((day, dIdx) => {
          const dx = m + itemColW + dIdx * dayColW;
          doc
            .save()
            .moveTo(dx, y)
            .lineTo(dx, y + rowH)
            .lineWidth(0.9)
            .strokeColor(PDF_COLORS.darkBorder)
            .stroke()
            .restore();

          for (let sIdx = 1; sIdx < 3; sIdx++) {
            const sx = dx + sIdx * subColW;
            doc
              .save()
              .moveTo(sx, y)
              .lineTo(sx, y + rowH)
              .lineWidth(0.45)
              .strokeColor('#64748b')
              .stroke()
              .restore();
          }

          if (item && fillMode !== 'blank' && !day.isFuture) {
            const cell = item.days[page.dayOffset + dIdx];
            if (cell) {
              const vals = [
                {
                  text: formatCellQty(cell.inStore, { showZero: false }),
                  color: PDF_COLORS.ink,
                  bold: true,
                },
                {
                  text: formatCellQty(cell.inQty, { showZero: false }),
                  color: PDF_COLORS.emerald,
                  bold: false,
                },
                {
                  text: formatCellQty(cell.outQty, { showZero: false }),
                  color: PDF_COLORS.rose,
                  bold: false,
                },
              ];
              vals.forEach((v, sIdx) => {
                if (!v.text) return;
                drawMixedText(doc, fonts, v.text, dx + sIdx * subColW + 2, y + 5.5, {
                  width: subColW - 4,
                  fontSize: 7.5,
                  bold: v.bold,
                  color: v.color,
                  align: 'center',
                });
              });
            }
          }
        });

        y += rowH;
      }

      drawPageFooter(doc, fonts, {
        leftText: `${sheet.restaurantName ? `${sheet.restaurantName} · ` : ''}${storeName}`,
        centerText: periodCode,
        pageLabel: pageTag,
        signatures: sigs,
      });
    });

    doc.end();
  }
}
