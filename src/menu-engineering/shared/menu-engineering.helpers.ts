export function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function money(value: number): number {
  return round(value, 2);
}

export function percent(value: number): number {
  return round(value, 1);
}

export function num(value: unknown): number {
  if (value == null) return 0;
  return Number(value);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
