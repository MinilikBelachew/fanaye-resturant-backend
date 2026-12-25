/** Resolve analytics window from preset range or custom from/to (YYYY-MM-DD / ISO). */
export function resolveAnalyticsWindow(query: {
  range?: string;
  from?: string;
  to?: string;
}): { range: string; from: Date; to: Date; days: number; now: Date } {
  const now = new Date();
  const hasCustom = Boolean(query.from || query.to);

  if (hasCustom) {
    let from = query.from ? new Date(query.from) : new Date(now);
    let to = query.to ? new Date(query.to) : new Date(now);
    if (Number.isNaN(from.getTime())) from = new Date(now);
    if (Number.isNaN(to.getTime())) to = new Date(now);
    if (from > to) {
      const tmp = from;
      from = to;
      to = tmp;
    }
    from.setHours(0, 0, 0, 0);
    to.setHours(23, 59, 59, 999);

    // Cap at 92 days so daily arrays stay bounded.
    const maxMs = 91 * 24 * 60 * 60 * 1000;
    if (to.getTime() - from.getTime() > maxMs) {
      from = new Date(to.getTime() - maxMs);
      from.setHours(0, 0, 0, 0);
    }

    const days =
      Math.floor((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000)) + 1;
    return { range: 'custom', from, to, days: Math.max(1, days), now };
  }

  const range =
    query.range === 'week' || query.range === 'month' ? query.range : 'today';
  const days = range === 'week' ? 7 : range === 'month' ? 30 : 1;
  const to = new Date(now);
  to.setHours(23, 59, 59, 999);
  const from = new Date(to.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  from.setHours(0, 0, 0, 0);
  return { range, from, to, days, now };
}
