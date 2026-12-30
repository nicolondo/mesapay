import { centsToNumber } from "./ledgerCents";

/** Mantener el cálculo histórico para documentos que ya admitía Gastos. */
export const LEGACY_EXPENSE_MAX_CENTS = 2_000_000_000;

/** Enteros no negativos, mitad hacia arriba. El producto puede superar 2^53. */
export function roundedProduct(a: number, b: number, divisor: number): number {
  const d = BigInt(divisor);
  return centsToNumber((BigInt(a) * BigInt(b) + d / BigInt(2)) / d);
}

/** Resto mayor sin comparar fracciones redondeadas. En descuentos desempata
 * la base mayor y después la posición. En el soporte, sólo la posición. */
export function splitLargeAmount(amount: number, weights: readonly number[], largerFirst: boolean): number[] {
  const total = weights.reduce((s, w) => s + BigInt(w), BigInt(0));
  if (!total) return weights.map(() => 0);
  const products = weights.map((w) => BigInt(w) * BigInt(amount));
  const parts = products.map((p) => centsToNumber(p / total));
  const left = amount - parts.reduce((s, p) => s + p, 0);
  const order = products.map((p, i) => ({ i, remainder: p % total })).sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return (largerFirst && weights[b.i] - weights[a.i]) || a.i - b.i;
  });
  for (let n = 0; n < left; n++) parts[order[n].i]++;
  return parts;
}

/** rateBps admite dos decimales (ppm enteros), también en la reteICA. */
export function retentionCents(base: number, rateBps: number, source: "purchase" | "expense" = "expense"): number {
  if (source === "purchase" || base <= LEGACY_EXPENSE_MAX_CENTS) return Math.round((base * rateBps) / 10_000);
  return roundedProduct(base, Math.round(rateBps * 100), 1_000_000);
}
