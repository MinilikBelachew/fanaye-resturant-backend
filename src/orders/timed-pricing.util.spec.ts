import { resolveVipUnitPrice } from './vip-pricing.util';
import {
  applyTimedAdjustment,
  isOneOffWindowActive,
  isRecurringWindowActive,
  localTimeToMinutes,
  pickBestTimedRule,
  resolveUnitPrice,
  ruleAppliesToItem,
  ruleIsActiveAt,
  type TimedPriceRuleLike,
} from './timed-pricing.util';

function rule(
  partial: Partial<TimedPriceRuleLike> &
    Pick<TimedPriceRuleLike, 'id' | 'name'>,
): TimedPriceRuleLike {
  return {
    status: 'ACTIVE',
    scheduleKind: 'RECURRING',
    daysOfWeek: [1, 2, 3, 4, 5],
    startLocalTime: new Date(Date.UTC(1970, 0, 1, 16, 0, 0)),
    endLocalTime: new Date(Date.UTC(1970, 0, 1, 18, 0, 0)),
    startsAt: null,
    endsAt: null,
    adjustmentKind: 'PERCENT_OFF',
    adjustmentValue: 20,
    scopeKind: 'ALL_ITEMS',
    priority: 0,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    targets: [],
    ...partial,
  };
}

/** Monday 17:00 Africa/Addis_Ababa (UTC+3) */
const MON_1700 = new Date('2026-06-01T14:00:00.000Z');
const TZ = 'Africa/Addis_Ababa';

describe('timed-pricing.util', () => {
  describe('applyTimedAdjustment', () => {
    it('should supports percent off / on, amount off / on, fixed, and floors at 0', () => {
      expect(applyTimedAdjustment(100, 'PERCENT_OFF', 20).toFixed(2)).toBe(
        '80.00',
      );
      expect(applyTimedAdjustment(100, 'PERCENT_ON', 10).toFixed(2)).toBe(
        '110.00',
      );
      expect(applyTimedAdjustment(100, 'AMOUNT_OFF', 50).toFixed(2)).toBe(
        '50.00',
      );
      expect(applyTimedAdjustment(100, 'AMOUNT_ON', 50).toFixed(2)).toBe(
        '150.00',
      );
      expect(applyTimedAdjustment(100, 'FIXED_PRICE', 80).toFixed(2)).toBe(
        '80.00',
      );
      expect(applyTimedAdjustment(40, 'AMOUNT_OFF', 50).toFixed(2)).toBe(
        '0.00',
      );
      expect(applyTimedAdjustment(200, 'FIXED_PRICE', 250).toFixed(2)).toBe(
        '250.00',
      );
    });
  });

  describe('localTimeToMinutes', () => {
    it('should parses Date and HH:mm strings', () => {
      expect(localTimeToMinutes(new Date(Date.UTC(1970, 0, 1, 16, 30)))).toBe(
        16 * 60 + 30,
      );
      expect(localTimeToMinutes('09:15')).toBe(9 * 60 + 15);
      expect(localTimeToMinutes(null)).toBe(0);
    });
  });

  describe('recurring windows', () => {
    it('should matches same-day window and rejects outside hours / wrong day', () => {
      expect(
        isRecurringWindowActive(
          MON_1700,
          TZ,
          [1],
          new Date(Date.UTC(1970, 0, 1, 16, 0)),
          new Date(Date.UTC(1970, 0, 1, 18, 0)),
        ),
      ).toBe(true);

      const mon1500 = new Date('2026-06-01T12:00:00.000Z');
      expect(
        isRecurringWindowActive(
          mon1500,
          TZ,
          [1],
          new Date(Date.UTC(1970, 0, 1, 16, 0)),
          new Date(Date.UTC(1970, 0, 1, 18, 0)),
        ),
      ).toBe(false);

      // Tuesday same clock — Mon-only rule
      const tue1700 = new Date('2026-06-02T14:00:00.000Z');
      expect(
        isRecurringWindowActive(
          tue1700,
          TZ,
          [1],
          new Date(Date.UTC(1970, 0, 1, 16, 0)),
          new Date(Date.UTC(1970, 0, 1, 18, 0)),
        ),
      ).toBe(false);
    });

    it('should supports HH:mm string times', () => {
      expect(isRecurringWindowActive(MON_1700, TZ, [1], '16:00', '18:00')).toBe(
        true,
      );
    });

    it('should matches overnight windows across midnight', () => {
      const fri2300 = new Date('2026-06-05T20:00:00.000Z');
      expect(
        isRecurringWindowActive(
          fri2300,
          TZ,
          [5],
          new Date(Date.UTC(1970, 0, 1, 22, 0)),
          new Date(Date.UTC(1970, 0, 1, 2, 0)),
        ),
      ).toBe(true);

      const sat0100 = new Date('2026-06-05T22:00:00.000Z');
      expect(
        isRecurringWindowActive(
          sat0100,
          TZ,
          [5],
          new Date(Date.UTC(1970, 0, 1, 22, 0)),
          new Date(Date.UTC(1970, 0, 1, 2, 0)),
        ),
      ).toBe(true);

      // Saturday 03:00 — past overnight end
      const sat0300 = new Date('2026-06-06T00:00:00.000Z');
      expect(
        isRecurringWindowActive(
          sat0300,
          TZ,
          [5],
          new Date(Date.UTC(1970, 0, 1, 22, 0)),
          new Date(Date.UTC(1970, 0, 1, 2, 0)),
        ),
      ).toBe(false);
    });
  });

  describe('one-off windows', () => {
    it('should is active only inside [startsAt, endsAt)', () => {
      const now = new Date('2026-06-01T12:00:00.000Z');
      expect(
        isOneOffWindowActive(
          now,
          '2026-06-01T10:00:00.000Z',
          '2026-06-01T14:00:00.000Z',
        ),
      ).toBe(true);
      expect(
        isOneOffWindowActive(
          now,
          '2026-06-01T13:00:00.000Z',
          '2026-06-01T14:00:00.000Z',
        ),
      ).toBe(false);
      expect(
        isOneOffWindowActive(
          new Date('2026-06-01T14:00:00.000Z'),
          '2026-06-01T10:00:00.000Z',
          '2026-06-01T14:00:00.000Z',
        ),
      ).toBe(false);
    });
  });

  describe('scope', () => {
    it('should ALL_ITEMS always applies', () => {
      expect(
        ruleAppliesToItem(rule({ id: '1', name: 'All' }), 'i1', 'c1'),
      ).toBe(true);
    });

    it('should ITEMS matches only listed menu items', () => {
      const r = rule({
        id: '2',
        name: 'Drinks',
        scopeKind: 'ITEMS',
        targets: [
          { menuItemId: 'beer', menuCategoryId: null },
          { menuItemId: 'wine', menuCategoryId: null },
        ],
      });
      expect(ruleAppliesToItem(r, 'beer', null)).toBe(true);
      expect(ruleAppliesToItem(r, 'burger', null)).toBe(false);
    });

    it('should CATEGORIES matches only listed categories', () => {
      const r = rule({
        id: '3',
        name: 'Apps',
        scopeKind: 'CATEGORIES',
        targets: [{ menuItemId: null, menuCategoryId: 'apps' }],
      });
      expect(ruleAppliesToItem(r, 'x', 'apps')).toBe(true);
      expect(ruleAppliesToItem(r, 'x', 'mains')).toBe(false);
      expect(ruleAppliesToItem(r, 'x', null)).toBe(false);
    });
  });

  describe('pickBestTimedRule', () => {
    it.each([
      ['PERCENT_ON', 384, 494],
      ['PERCENT_OFF', 256, 266],
      ['AMOUNT_ON', 340, 410],
      ['AMOUNT_OFF', 300, 350],
      ['FIXED_PRICE', 20, 30],
    ] as const)(
      'should resolve independent %s adjustments for each item',
      (adjustmentKind, first, second) => {
        const r = rule({
          id: 'special',
          name: 'Special',
          scopeKind: 'ITEMS',
          adjustmentKind,
          adjustmentValue: 5,
          targets: [
            { menuItemId: 'beef', fixedPrice: '20.00', menuCategoryId: null },
            { menuItemId: 'kitfo', fixedPrice: '30.00', menuCategoryId: null },
          ],
        });
        for (const [menuItemId, currentPrice, expected] of [
          ['beef', 320, first],
          ['kitfo', 380, second],
        ] as const) {
          const result = resolveUnitPrice({
            currentPrice,
            isVip: false,
            itemVipPercent: null,
            defaultVipPercent: null,
            rules: [r],
            menuItemId,
            menuCategoryId: null,
            now: MON_1700,
            timeZone: TZ,
            resolveVip: resolveVipUnitPrice,
          });
          expect(result.unitPrice.toNumber()).toBe(expected);
        }
        expect(r.adjustmentValue).toBe(5);
      },
    );
    it('should use each item price in preview and checkout without changing the shared rule', () => {
      const prices = {
        coffee: 70,
        tea: 40,
        burger: 350,
        free: 0,
        legacy: null,
      };
      const r = rule({
        id: 'special',
        name: 'Special',
        scopeKind: 'ITEMS',
        adjustmentKind: 'FIXED_PRICE',
        adjustmentValue: 55,
        targets: Object.entries(prices).map(([menuItemId, fixedPrice]) => ({
          menuItemId,
          fixedPrice,
          menuCategoryId: null,
        })),
      });
      for (const [menuItemId, price] of Object.entries(prices)) {
        const expected = price ?? 55;
        expect(
          pickBestTimedRule([r], menuItemId, null, MON_1700, TZ)
            ?.adjustmentValue,
        ).toBe(expected);
        const result = resolveUnitPrice({
          currentPrice: 50,
          isVip: false,
          itemVipPercent: null,
          defaultVipPercent: null,
          rules: [r],
          menuItemId,
          menuCategoryId: null,
          now: MON_1700,
          timeZone: TZ,
          resolveVip: resolveVipUnitPrice,
        });
        expect(result.unitPrice.toNumber()).toBe(expected);
      }
      expect(r.adjustmentValue).toBe(55);
    });
    it('should ignores PAUSED / DRAFT and prefers higher priority then newer updatedAt', () => {
      const paused = rule({
        id: 'paused',
        name: 'Paused',
        status: 'PAUSED',
        priority: 99,
      });
      const low = rule({
        id: 'low',
        name: 'Low',
        priority: 1,
        updatedAt: new Date('2026-02-01T00:00:00Z'),
      });
      const highOld = rule({
        id: 'high-old',
        name: 'High old',
        priority: 5,
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      });
      const highNew = rule({
        id: 'high-new',
        name: 'High new',
        priority: 5,
        updatedAt: new Date('2026-03-01T00:00:00Z'),
      });

      expect(
        pickBestTimedRule(
          [paused, low, highOld, highNew],
          'item-1',
          null,
          MON_1700,
          TZ,
        )?.id,
      ).toBe('high-new');
    });

    it('should returns null when no rule matches item scope', () => {
      const r = rule({
        id: 'only-beer',
        name: 'Beer',
        scopeKind: 'ITEMS',
        targets: [{ menuItemId: 'beer', menuCategoryId: null }],
      });
      expect(pickBestTimedRule([r], 'burger', null, MON_1700, TZ)).toBeNull();
    });
  });

  describe('ruleIsActiveAt', () => {
    it('should requires ACTIVE status even inside the window', () => {
      const draft = rule({ id: 'd', name: 'Draft', status: 'DRAFT' });
      expect(ruleIsActiveAt(draft, MON_1700, TZ)).toBe(false);
    });
  });

  describe('resolveUnitPrice', () => {
    it('should never stacks VIP with timed — VIP wins seating path', () => {
      const rules = [
        rule({
          id: 'hh',
          name: 'Happy Hour',
          adjustmentKind: 'PERCENT_OFF',
          adjustmentValue: 50,
        }),
      ];

      const vip = resolveUnitPrice({
        currentPrice: 100,
        isVip: true,
        itemVipPercent: 10,
        defaultVipPercent: 10,
        rules,
        menuItemId: 'i1',
        menuCategoryId: null,
        now: MON_1700,
        timeZone: TZ,
        resolveVip: resolveVipUnitPrice,
      });
      expect(vip.unitPrice.toFixed(2)).toBe('110.00');
      expect(vip.priceRuleId).toBeNull();
      expect(vip.priceRuleName).toBeNull();
    });

    it('should applies timed rule for non-VIP and snapshots rule id/name', () => {
      const rules = [
        rule({
          id: 'hh',
          name: 'Happy Hour',
          adjustmentKind: 'AMOUNT_OFF',
          adjustmentValue: 50,
        }),
      ];

      const timed = resolveUnitPrice({
        currentPrice: 200,
        isVip: false,
        itemVipPercent: 10,
        defaultVipPercent: 10,
        rules,
        menuItemId: 'i1',
        menuCategoryId: null,
        now: MON_1700,
        timeZone: TZ,
        resolveVip: resolveVipUnitPrice,
      });
      expect(timed.unitPrice.toFixed(2)).toBe('150.00');
      expect(timed.priceRuleId).toBe('hh');
      expect(timed.priceRuleName).toBe('Happy Hour');
    });

    it('should uses base menu price when no timed rule is live (price lock mid-table case)', () => {
      const outside = new Date('2026-06-01T12:00:00.000Z'); // 15:00 Addis
      const resolved = resolveUnitPrice({
        currentPrice: 120,
        isVip: false,
        itemVipPercent: null,
        defaultVipPercent: 0,
        rules: [rule({ id: 'hh', name: 'Happy Hour' })],
        menuItemId: 'i1',
        menuCategoryId: null,
        now: outside,
        timeZone: TZ,
        resolveVip: resolveVipUnitPrice,
      });
      expect(resolved.unitPrice.toFixed(2)).toBe('120.00');
      expect(resolved.priceRuleId).toBeNull();
    });

    it('should applies peak surcharge (PERCENT_ON) for non-VIP', () => {
      const resolved = resolveUnitPrice({
        currentPrice: 100,
        isVip: false,
        itemVipPercent: null,
        defaultVipPercent: 0,
        rules: [
          rule({
            id: 'peak',
            name: 'Dinner peak',
            adjustmentKind: 'PERCENT_ON',
            adjustmentValue: 15,
          }),
        ],
        menuItemId: 'i1',
        menuCategoryId: null,
        now: MON_1700,
        timeZone: TZ,
        resolveVip: resolveVipUnitPrice,
      });
      expect(resolved.unitPrice.toFixed(2)).toBe('115.00');
      expect(resolved.priceRuleName).toBe('Dinner peak');
    });
  });
});
