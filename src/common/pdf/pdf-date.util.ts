import { gregYmdToEthParts } from '../../hr/payroll-attendance.util';

export type PdfCalendarMode = 'ETHIOPIAN' | 'GREGORIAN';
export type PdfLocale = 'en' | 'am';

const ETH_MONTHS_EN = [
  'Meskerem',
  'Tikimt',
  'Hidar',
  'Tahsas',
  'Tir',
  'Yakatit',
  'Megabit',
  'Miyazya',
  'Ginbot',
  'Sene',
  'Hamle',
  'Nehase',
  'Pagume',
];

const ETH_MONTHS_AM = [
  'መስከረም',
  'ጥቅምት',
  'ኅዳር',
  'ታኅሣሥ',
  'ጥር',
  'የካቲት',
  'መጋቢት',
  'ሚያዝያ',
  'ግንቦት',
  'ሰኔ',
  'ሐምሌ',
  'ነሐሴ',
  'ጳጉሜ',
];

const GREG_MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export function formatPdfShortDate(
  ymd: string,
  mode: PdfCalendarMode = 'ETHIOPIAN',
  locale: PdfLocale = 'en',
): string {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || '';
  if (mode === 'ETHIOPIAN') {
    const eth = gregYmdToEthParts(ymd);
    const monthName =
      locale === 'am'
        ? ETH_MONTHS_AM[eth.month - 1] ?? ''
        : ETH_MONTHS_EN[eth.month - 1] ?? '';
    return locale === 'am'
      ? `${monthName} ${eth.day}፣ ${eth.year}`
      : `${monthName} ${eth.day}, ${eth.year}`;
  }
  const [y, m, d] = ymd.split('-').map(Number);
  const mon = GREG_MONTHS_SHORT[(m || 1) - 1] ?? String(m);
  return `${mon} ${d}, ${y}`;
}

export function formatPdfSlashDate(
  ymd: string,
  mode: PdfCalendarMode = 'ETHIOPIAN',
): string {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || '';
  if (mode === 'ETHIOPIAN') {
    const eth = gregYmdToEthParts(ymd);
    return `${String(eth.month).padStart(2, '0')}/${String(eth.day).padStart(2, '0')}/${eth.year}`;
  }
  const [y, m, d] = ymd.split('-').map(Number);
  return `${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}/${y}`;
}

export function formatPdfPeriodCode(
  fromYmd: string,
  toYmd: string,
  mode: PdfCalendarMode = 'ETHIOPIAN',
): string {
  if (mode === 'ETHIOPIAN') {
    const e1 = gregYmdToEthParts(fromYmd);
    const e2 = gregYmdToEthParts(toYmd);
    const m1 = String(e1.month).padStart(2, '0');
    const d1 = String(e1.day).padStart(2, '0');
    const m2 = String(e2.month).padStart(2, '0');
    const d2 = String(e2.day).padStart(2, '0');
    if (e1.year === e2.year && e1.month === e2.month) {
      return e1.day === e2.day
        ? `${e1.year} ${m1}/${d1}`
        : `${e1.year} ${m1} (${m1}/${d1}-${d2})`;
    }
    return `${m1}/${d1}/${e1.year} - ${m2}/${d2}/${e2.year}`;
  }
  const f = formatPdfSlashDate(fromYmd, 'GREGORIAN');
  const t = formatPdfSlashDate(toYmd, 'GREGORIAN');
  return fromYmd === toYmd ? f : `${f} - ${t}`;
}

export function formatPdfOrderTimestamp(
  iso: string | Date,
  mode: PdfCalendarMode = 'ETHIOPIAN',
  timeZone = 'Africa/Addis_Ababa',
): string {
  const date = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);

  if (mode === 'ETHIOPIAN') {
    const eth = gregYmdToEthParts(ymd);
    return `${String(eth.month).padStart(2, '0')}/${String(eth.day).padStart(2, '0')} ${hm}`;
  }
  const [, m, d] = ymd.split('-').map(Number);
  const mon = GREG_MONTHS_SHORT[(m || 1) - 1] ?? String(m);
  return `${mon} ${d} ${hm}`;
}
