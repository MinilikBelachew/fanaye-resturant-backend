import { BadRequestException } from '@nestjs/common';

export function mergeTransferLines(
  lines: { ingredientId: string; quantity: number }[],
) {
  const map = new Map<string, number>();
  for (const line of lines) {
    const qty = Number(line.quantity);
    if (!(qty > 0)) {
      throw new BadRequestException('Each transfer line needs quantity > 0.');
    }
    map.set(line.ingredientId, (map.get(line.ingredientId) ?? 0) + qty);
  }
  return [...map.entries()].map(([ingredientId, quantity]) => ({
    ingredientId,
    quantity,
  }));
}
