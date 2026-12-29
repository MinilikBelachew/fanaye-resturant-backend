import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';

export const PDF_A4_LANDSCAPE = {
  width: 841.89,
  height: 595.28,
  margin: 28,
  contentWidth: 785.89, // 841.89 - 28 * 2 — uniform across ALL landscape reports
  footerY: 556,
  maxBodyY: 540,
} as const;

export const PDF_COLORS = {
  ink: '#0f172a',
  slate: '#475569',
  muted: '#64748b',
  border: '#cbd5e1',
  darkBorder: '#334155',
  headerBg: '#f1f5f9',
  zebraBg: '#f8fafc',
  accent: '#b45309',
  emerald: '#047857',
  rose: '#be123c',
  amber: '#b45309',
} as const;

export type PdfFontSet = {
  latin: string;
  latinBold: string;
  ethiopic: string;
  ethiopicBold: string;
};

const ETHIOPIC_RE = /[\u1200-\u139F\u2D80-\u2DDF\uAB00-\uAB2F]/;

function findFontsDir(): string | null {
  const candidates = [
    resolve(__dirname, '../../assets/fonts'),
    resolve(process.cwd(), 'dist/assets/fonts'),
    resolve(process.cwd(), 'src/assets/fonts'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'NotoSans-Regular.ttf'))) {
      return dir;
    }
  }
  return null;
}

export function createLandscapePdfDocument(): {
  doc: PDFKit.PDFDocument;
  fonts: PdfFontSet;
} {
  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: PDF_A4_LANDSCAPE.margin,
    autoFirstPage: true,
    bufferPages: false,
  });

  const fontsDir = findFontsDir();
  if (fontsDir) {
    const latin = join(fontsDir, 'NotoSans-Regular.ttf');
    const latinBold = join(fontsDir, 'NotoSans-Bold.ttf');
    const eth = join(fontsDir, 'NotoSansEthiopic-Regular.ttf');
    const ethBold = join(fontsDir, 'NotoSansEthiopic-Bold.ttf');
    doc.registerFont('Sans', latin);
    doc.registerFont('Sans-Bold', existsSync(latinBold) ? latinBold : latin);
    doc.registerFont('Ethiopic', existsSync(eth) ? eth : latin);
    doc.registerFont(
      'Ethiopic-Bold',
      existsSync(ethBold) ? ethBold : existsSync(eth) ? eth : latin,
    );
    return {
      doc,
      fonts: {
        latin: 'Sans',
        latinBold: 'Sans-Bold',
        ethiopic: 'Ethiopic',
        ethiopicBold: 'Ethiopic-Bold',
      },
    };
  }

  return {
    doc,
    fonts: {
      latin: 'Helvetica',
      latinBold: 'Helvetica-Bold',
      ethiopic: 'Helvetica',
      ethiopicBold: 'Helvetica-Bold',
    },
  };
}

export function pipePdfToResponse(
  res: Response,
  doc: PDFKit.PDFDocument,
  filename: string,
): void {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '-');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  doc.pipe(res);
}

export function splitScriptRuns(
  text: string,
): Array<{ text: string; isEthiopic: boolean }> {
  if (!text) return [];
  const runs: Array<{ text: string; isEthiopic: boolean }> = [];
  let buf = '';
  let currentEth = false;
  let initialized = false;

  for (const ch of text) {
    const isEth = ETHIOPIC_RE.test(ch);
    const keepCurrent =
      ch === ' ' || ch === '\t' || ch === '·' || ch === '-' || ch === '/';
    const resolvedEth = initialized && keepCurrent ? currentEth : isEth;
    if (!initialized) {
      currentEth = resolvedEth;
      initialized = true;
      buf = ch;
    } else if (resolvedEth === currentEth) {
      buf += ch;
    } else {
      runs.push({ text: buf, isEthiopic: currentEth });
      currentEth = resolvedEth;
      buf = ch;
    }
  }
  if (buf) runs.push({ text: buf, isEthiopic: currentEth });
  return runs;
}

export function measureMixedTextWidth(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  text: string,
  fontSize: number,
  bold = false,
): number {
  let total = 0;
  for (const run of splitScriptRuns(text)) {
    const fontName = run.isEthiopic
      ? bold
        ? fonts.ethiopicBold
        : fonts.ethiopic
      : bold
        ? fonts.latinBold
        : fonts.latin;
    doc.font(fontName).fontSize(fontSize);
    total += doc.widthOfString(run.text);
  }
  return total;
}

export function truncateMixedText(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  rawText: string,
  maxWidth: number,
  fontSize: number,
  bold = false,
): string {
  const clean = (rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || maxWidth <= 8) return '';
  if (measureMixedTextWidth(doc, fonts, clean, fontSize, bold) <= maxWidth) {
    return clean;
  }
  const suffix = '...';
  let out = clean;
  while (
    out.length > 0 &&
    measureMixedTextWidth(doc, fonts, out + suffix, fontSize, bold) > maxWidth
  ) {
    out = out.slice(0, -1);
  }
  return out ? out.trimEnd() + suffix : '';
}

export function drawMixedText(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  rawText: string,
  x: number,
  y: number,
  options: {
    width: number;
    fontSize?: number;
    bold?: boolean;
    color?: string;
    align?: 'left' | 'right' | 'center';
    ellipsis?: boolean;
  },
): void {
  const fontSize = options.fontSize ?? 9;
  const bold = Boolean(options.bold);
  const align = options.align ?? 'left';
  const color = options.color ?? PDF_COLORS.ink;
  const text =
    options.ellipsis !== false
      ? truncateMixedText(doc, fonts, rawText, options.width, fontSize, bold)
      : (rawText ?? '');
  if (!text) return;

  const textWidth = measureMixedTextWidth(doc, fonts, text, fontSize, bold);
  let cursorX = x;
  if (align === 'right') {
    cursorX = x + Math.max(0, options.width - textWidth);
  } else if (align === 'center') {
    cursorX = x + Math.max(0, (options.width - textWidth) / 2);
  }

  doc.fillColor(color);
  for (const run of splitScriptRuns(text)) {
    const fontName = run.isEthiopic
      ? bold
        ? fonts.ethiopicBold
        : fonts.ethiopic
      : bold
        ? fonts.latinBold
        : fonts.latin;
    doc.font(fontName).fontSize(fontSize);
    doc.text(run.text, cursorX, y, { lineBreak: false });
    cursorX += doc.widthOfString(run.text);
  }
}

export function drawReportHeader(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  opts: {
    restaurantName: string;
    subtitle: string;
    rightTop: string;
    rightBottom: string;
    filterNote?: string | null;
    badgeText?: string;
  },
): number {
  const m = PDF_A4_LANDSCAPE.margin;
  const cw = PDF_A4_LANDSCAPE.contentWidth;
  const badge = (opts.badgeText || opts.restaurantName || 'R')
    .slice(0, 2)
    .toUpperCase();

  doc
    .save()
    .roundedRect(m, m, 30, 30, 5)
    .fill(PDF_COLORS.ink)
    .restore();

  drawMixedText(doc, fonts, badge, m, m + 9, {
    width: 30,
    fontSize: 10,
    bold: true,
    color: '#ffffff',
    align: 'center',
    ellipsis: false,
  });

  drawMixedText(doc, fonts, opts.restaurantName, m + 38, m + 1, {
    width: 390,
    fontSize: 14,
    bold: true,
    color: PDF_COLORS.ink,
  });
  drawMixedText(doc, fonts, opts.subtitle, m + 38, m + 18, {
    width: 390,
    fontSize: 9.5,
    bold: true,
    color: PDF_COLORS.accent,
  });

  const rightW = 350;
  const rightX = m + cw - rightW;
  drawMixedText(doc, fonts, opts.rightTop, rightX, m + 1, {
    width: rightW,
    fontSize: 9,
    bold: true,
    color: PDF_COLORS.ink,
    align: 'right',
  });
  drawMixedText(doc, fonts, opts.rightBottom, rightX, m + 14, {
    width: rightW,
    fontSize: 8,
    color: PDF_COLORS.slate,
    align: 'right',
  });
  if (opts.filterNote) {
    drawMixedText(doc, fonts, opts.filterNote, rightX, m + 25, {
      width: rightW,
      fontSize: 7.5,
      color: PDF_COLORS.amber,
      align: 'right',
    });
  }

  const ruleY = m + 36;
  doc
    .save()
    .moveTo(m, ruleY)
    .lineTo(m + cw, ruleY)
    .lineWidth(1.2)
    .strokeColor(PDF_COLORS.ink)
    .stroke()
    .restore();

  return ruleY + 10;
}

export function drawPageFooter(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  opts: {
    leftText: string;
    centerText: string;
    pageLabel: string;
    signatures?: string[] | null;
  },
): void {
  const m = PDF_A4_LANDSCAPE.margin;
  const cw = PDF_A4_LANDSCAPE.contentWidth;
  const y = PDF_A4_LANDSCAPE.footerY;

  if (opts.signatures?.length) {
    const sigY = y - 14;
    const step = cw / opts.signatures.length;
    opts.signatures.forEach((label, idx) => {
      drawMixedText(
        doc,
        fonts,
        `${label}: ______________________`,
        m + idx * step,
        sigY,
        {
          width: step - 8,
          fontSize: 8,
          color: PDF_COLORS.ink,
        },
      );
    });
  }

  doc
    .save()
    .moveTo(m, y)
    .lineTo(m + cw, y)
    .lineWidth(0.5)
    .strokeColor(PDF_COLORS.border)
    .stroke()
    .restore();

  drawMixedText(doc, fonts, opts.leftText, m, y + 4, {
    width: 260,
    fontSize: 7.5,
    color: PDF_COLORS.muted,
  });
  drawMixedText(doc, fonts, opts.centerText, m + 260, y + 4, {
    width: 265,
    fontSize: 7.5,
    color: PDF_COLORS.muted,
    align: 'center',
  });
  drawMixedText(doc, fonts, opts.pageLabel, m + 525, y + 4, {
    width: cw - 525,
    fontSize: 8,
    bold: true,
    color: PDF_COLORS.slate,
    align: 'right',
  });
}

export interface VectorTableColumn<T> {
  key: string;
  label: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  color?: string | ((row: T) => string);
  bold?: boolean | ((row: T) => boolean);
  render: (row: T, index: number) => string;
}

export function drawTableHeaderRow<T>(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  x: number,
  y: number,
  columns: VectorTableColumn<T>[],
  rowHeight = 18,
  fontSize = 7.5,
): number {
  const totalW = columns.reduce((s, c) => s + c.width, 0);
  doc
    .save()
    .rect(x, y, totalW, rowHeight)
    .fillAndStroke(PDF_COLORS.headerBg, PDF_COLORS.border)
    .restore();

  let colX = x;
  for (const col of columns) {
    drawMixedText(doc, fonts, col.label, colX + 4, y + (rowHeight - fontSize) / 2 - 1, {
      width: col.width - 8,
      fontSize,
      bold: true,
      color: PDF_COLORS.darkBorder,
      align: col.align ?? 'left',
    });
    colX += col.width;
  }
  return y + rowHeight;
}

export function drawStreamingTable<T>(
  doc: PDFKit.PDFDocument,
  fonts: PdfFontSet,
  params: {
    x: number;
    startY: number;
    columns: VectorTableColumn<T>[];
    rows: T[];
    rowHeight?: number;
    headerHeight?: number;
    fontSize?: number;
    maxY?: number;
    onPageBreak: () => number;
    emptyText?: string;
  },
): number {
  const rowH = params.rowHeight ?? 17;
  const headerH = params.headerHeight ?? 18;
  const fontSize = params.fontSize ?? 8;
  const maxY = params.maxY ?? PDF_A4_LANDSCAPE.maxBodyY;
  const totalW = params.columns.reduce((s, c) => s + c.width, 0);

  let y = drawTableHeaderRow(
    doc,
    fonts,
    params.x,
    params.startY,
    params.columns,
    headerH,
    Math.max(7, fontSize - 0.5),
  );

  if (params.rows.length === 0) {
    doc
      .save()
      .rect(params.x, y, totalW, rowH + 6)
      .strokeColor(PDF_COLORS.border)
      .lineWidth(0.5)
      .stroke()
      .restore();
    drawMixedText(doc, fonts, params.emptyText || '—', params.x + 8, y + 6, {
      width: totalW - 16,
      fontSize,
      color: PDF_COLORS.muted,
      align: 'center',
    });
    return y + rowH + 6;
  }

  for (let i = 0; i < params.rows.length; i++) {
    if (y + rowH > maxY) {
      y = params.onPageBreak();
      y = drawTableHeaderRow(
        doc,
        fonts,
        params.x,
        y,
        params.columns,
        headerH,
        Math.max(7, fontSize - 0.5),
      );
    }

    const row = params.rows[i];
    if (i % 2 === 1) {
      doc.save().rect(params.x, y, totalW, rowH).fill(PDF_COLORS.zebraBg).restore();
    }
    doc
      .save()
      .moveTo(params.x, y + rowH)
      .lineTo(params.x + totalW, y + rowH)
      .lineWidth(0.4)
      .strokeColor(PDF_COLORS.border)
      .stroke()
      .restore();

    let colX = params.x;
    for (const col of params.columns) {
      const color =
        typeof col.color === 'function'
          ? col.color(row)
          : col.color ?? PDF_COLORS.ink;
      const bold =
        typeof col.bold === 'function' ? col.bold(row) : Boolean(col.bold);
      drawMixedText(doc, fonts, col.render(row, i), colX + 4, y + (rowH - fontSize) / 2 - 1, {
        width: col.width - 8,
        fontSize,
        bold,
        color,
        align: col.align ?? 'left',
      });
      colX += col.width;
    }

    y += rowH;
  }

  return y;
}
