import {
  businessDayCode,
  businessYmd,
  calendarYmd,
} from './business-date';

describe('business day cutoff', () => {
  const tz = 'Africa/Addis_Ababa';

  it('should uses previous day before 06:00 local with cutoff 6', () => {
    // Saturday 02:00 Addis = Friday 23:00 UTC
    const beforeCutoff = new Date('2026-12-11T23:00:00.000Z');
    expect(calendarYmd(beforeCutoff, tz)).toBe('2026-12-12');
    expect(businessYmd(beforeCutoff, tz, 6)).toBe('2026-12-11');
    expect(businessDayCode(beforeCutoff, tz, 6)).toBe('Fri');
  });

  it('should rolls to calendar day at/after 06:00 local with cutoff 6', () => {
    // Saturday 06:00 Addis = Saturday 03:00 UTC
    const atCutoff = new Date('2026-12-12T03:00:00.000Z');
    expect(calendarYmd(atCutoff, tz)).toBe('2026-12-12');
    expect(businessYmd(atCutoff, tz, 6)).toBe('2026-12-12');
    expect(businessDayCode(atCutoff, tz, 6)).toBe('Sat');
  });

  it('should cutoff 0 matches calendar day', () => {
    const beforeMidnight = new Date('2026-12-11T23:00:00.000Z'); // Sat 02:00 Addis
    expect(businessYmd(beforeMidnight, tz, 0)).toBe(
      calendarYmd(beforeMidnight, tz),
    );
  });
});
