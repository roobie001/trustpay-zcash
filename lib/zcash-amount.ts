export const ZATOSHI_PER_ZEC = 100_000_000;
export const ZATOSHI_PER_ZEC_BIGINT = BigInt(100_000_000);
export const STANDARD_ZIP317_FEE_ZATOSHIS = 10_000;
export const DUST_THRESHOLD_ZATOSHIS = 5_400;

export function isExactPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parses a ZEC decimal string (preferred) or finite positive number strictly into integer zatoshis
 * without IEEE-754 floating-point rounding drift. Rejects negative, zero, NaN, or >8 decimal places.
 */
export function parseZecToZatoshis(input: string | number): number {
  let normalized: string;
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) {
      throw new Error("ZEC amount must be a positive finite number.");
    }
    normalized = input.toFixed(8);
  } else if (typeof input === "string") {
    normalized = input.trim();
  } else {
    throw new Error("ZEC amount must be a string or number.");
  }

  const match = normalized.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid ZEC decimal amount: "${normalized}"`);
  }

  const wholePart = match[1];
  const fracRaw = match[2] ?? "";
  if (fracRaw.length > 8) {
    // Reject extra precision beyond 1 zatoshi unless trailing zeros only
    const extra = fracRaw.slice(8);
    if (!/^0+$/.test(extra)) {
      throw new Error(`ZEC amount has more than 8 decimal places: "${normalized}"`);
    }
  }

  const fracPadded = fracRaw.slice(0, 8).padEnd(8, "0");
  const bigZats = BigInt(wholePart) * ZATOSHI_PER_ZEC_BIGINT + BigInt(fracPadded);
  if (bigZats <= BigInt(0) || bigZats > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("ZEC amount in zatoshis is out of valid safe integer range.");
  }
  return Number(bigZats);
}

/**
 * Computes exact total order amount in zatoshis from numeric/string item amount + delivery fee.
 */
export function computeOrderTotalZatoshis(
  itemAmountZec: string | number,
  deliveryFeeZec: string | number = 0
): number {
  const itemZats = parseZecToZatoshis(itemAmountZec);
  let feeZats = 0;
  const feeNum = typeof deliveryFeeZec === "string" ? Number(deliveryFeeZec) : deliveryFeeZec;
  if (Number.isFinite(feeNum) && feeNum > 0) {
    feeZats = parseZecToZatoshis(deliveryFeeZec);
  }
  const total = itemZats + feeZats;
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new Error("Computed order total zatoshis is invalid.");
  }
  return total;
}

export function parseZatoshisStrict(input: unknown): number {
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input < 0) {
      throw new Error("Zatoshis must be a non-negative safe integer.");
    }
    return input;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid integer zatoshis string: "${trimmed}"`);
    }
    const big = BigInt(trimmed);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Zatoshis value exceeds MAX_SAFE_INTEGER.");
    }
    return Number(big);
  }
  throw new Error("Zatoshis value must be an integer number or numeric string.");
}

export function formatZatoshisToZec(
  zatoshis: number | bigint,
  { trimTrailingZeros = false }: { trimTrailingZeros?: boolean } = {}
): string {
  const big = typeof zatoshis === "bigint" ? zatoshis : BigInt(Math.round(Number(zatoshis) || 0));
  const negative = big < BigInt(0);
  const abs = negative ? -big : big;
  const whole = abs / ZATOSHI_PER_ZEC_BIGINT;
  const frac = (abs % ZATOSHI_PER_ZEC_BIGINT).toString().padStart(8, "0");
  const formattedFrac = trimTrailingZeros ? frac.replace(/0+$/, "") : frac;
  const base = formattedFrac ? `${whole}.${formattedFrac}` : `${whole}`;
  return negative ? `-${base}` : base;
}

export function zatoshisToOrderZecNumber(zatoshis: number): number {
  return Number(formatZatoshisToZec(zatoshis));
}
