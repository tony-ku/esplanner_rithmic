export const DEFAULT_TICK_SIZE = 0.25;

/** Number of decimal places needed to represent a tick size exactly. */
export function decimalsForTickSize(tickSize: number): number {
  if (!Number.isFinite(tickSize) || tickSize <= 0) return 2;
  const normalized = tickSize.toExponential().replace(/e\+?/i, 'e');
  const [mantissa, exponentRaw] = normalized.split('e');
  const exponent = exponentRaw ? Number.parseInt(exponentRaw, 10) : 0;
  if (!Number.isFinite(exponent)) return 2;
  const decimals = mantissa.includes('.') ? mantissa.split('.')[1].replace(/0+$/, '').length : 0;
  return Math.max(0, Math.min(12, decimals - exponent));
}

export function validateTickSize(tickSize: number): number {
  if (!Number.isFinite(tickSize) || tickSize <= 0) {
    throw new Error(`Invalid tick size: ${tickSize}`);
  }
  return tickSize;
}

export function priceToTicks(price: number, tickSize: number): number {
  validateTickSize(tickSize);
  if (!Number.isFinite(price)) throw new Error(`Invalid price: ${price}`);
  return Math.round(price / tickSize);
}

export function ticksToPrice(ticks: number, tickSize: number, precision = decimalsForTickSize(tickSize)): number {
  return Number((ticks * tickSize).toFixed(precision));
}

export function normalizePrice(price: number, tickSize: number): number {
  return ticksToPrice(priceToTicks(price, tickSize), tickSize, decimalsForTickSize(tickSize));
}

/** How far a raw price is from the nearest valid tick, measured in ticks. */
export function tickGridDistance(price: number, tickSize: number): number {
  validateTickSize(tickSize);
  if (!Number.isFinite(price)) return Number.POSITIVE_INFINITY;
  const rawTicks = price / tickSize;
  return Math.abs(rawTicks - Math.round(rawTicks));
}

export function formatPrice(price: number | undefined | null, precision: number): string {
  if (price === undefined || price === null || !Number.isFinite(price)) return '—';
  return price.toFixed(Math.max(0, Math.min(12, precision)));
}
