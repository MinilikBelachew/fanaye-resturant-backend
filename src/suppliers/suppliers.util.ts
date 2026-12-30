import { BadRequestException } from '@nestjs/common';

export function slugifySupplier(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || `supplier-${Date.now().toString(36)}`;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface ComputedOfferPricing {
  price: number;
  discountPercent: number | null;
  discountPrice: number | null;
  effectivePrice: number;
  savingsAmount: number;
  hasDiscount: boolean;
  isQuoteOnly: boolean;
}

/**
 * Resolve effective price & savings consistently from base price and optional
 * percentage or explicit promo price. `price === 0` indicates "Quote on Request".
 */
export function computeOfferPricing(input: {
  price: number;
  discountPercent?: number | null;
  discountPrice?: number | null;
}): ComputedOfferPricing {
  const price = round2(Number(input.price));
  if (!Number.isFinite(price) || price < 0) {
    throw new BadRequestException('Product price cannot be negative.');
  }
  if (price === 0) {
    return {
      price: 0,
      discountPercent: null,
      discountPrice: null,
      effectivePrice: 0,
      savingsAmount: 0,
      hasDiscount: false,
      isQuoteOnly: true,
    };
  }

  const rawDiscountPrice =
    input.discountPrice !== undefined && input.discountPrice !== null
      ? round2(Number(input.discountPrice))
      : null;
  const rawDiscountPct =
    input.discountPercent !== undefined && input.discountPercent !== null
      ? Number(input.discountPercent)
      : null;

  if (rawDiscountPrice !== null) {
    if (!Number.isFinite(rawDiscountPrice) || rawDiscountPrice < 0) {
      throw new BadRequestException('Discount price cannot be negative.');
    }
    if (rawDiscountPrice >= price) {
      throw new BadRequestException(
        'Discount price must be lower than regular price.',
      );
    }
    const pct = round2(((price - rawDiscountPrice) / price) * 100);
    return {
      price,
      discountPercent: pct,
      discountPrice: rawDiscountPrice,
      effectivePrice: rawDiscountPrice,
      savingsAmount: round2(price - rawDiscountPrice),
      hasDiscount: true,
      isQuoteOnly: false,
    };
  }

  if (rawDiscountPct !== null && rawDiscountPct > 0) {
    if (!Number.isFinite(rawDiscountPct) || rawDiscountPct >= 100) {
      throw new BadRequestException(
        'Discount percent must be between 0 and 100.',
      );
    }
    const pct = round2(rawDiscountPct);
    const effective = round2(price * (1 - pct / 100));
    return {
      price,
      discountPercent: pct,
      discountPrice: effective,
      effectivePrice: effective,
      savingsAmount: round2(price - effective),
      hasDiscount: effective < price,
      isQuoteOnly: false,
    };
  }

  return {
    price,
    discountPercent: null,
    discountPrice: null,
    effectivePrice: price,
    savingsAmount: 0,
    hasDiscount: false,
    isQuoteOnly: false,
  };
}

export function computeEffectiveSupplierRating(input: {
  ratings: number[];
  adminRating?: number | null;
}): { averageRating: number; ratingCount: number } {
  const count = input.ratings.length;
  if (count > 0) {
    const sum = input.ratings.reduce((acc, r) => acc + Number(r), 0);
    return {
      averageRating: round2(sum / count),
      ratingCount: count,
    };
  }
  const editorial =
    input.adminRating != null && Number.isFinite(Number(input.adminRating))
      ? round2(Math.max(0, Math.min(5, Number(input.adminRating))))
      : 0;
  return {
    averageRating: editorial,
    ratingCount: 0,
  };
}

export function marketAveragePrice(
  prices: Array<{ price: unknown; marketplace?: { isActive: boolean } }>,
): number | null {
  const vals = prices
    .filter((p) => (p.marketplace ? p.marketplace.isActive : true))
    .map((p) => Number(p.price))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (vals.length === 0) return null;
  return round2(vals.reduce((s, n) => s + n, 0) / vals.length);
}
