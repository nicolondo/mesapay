import { z } from "zod";
import type { CardMeta } from "@/lib/payments/subscription";

// Display only. Older clients send just the token.
export const cardDisplaySchema = z.object({
  last4: z.string().regex(/^\d{4}$/),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2000).max(2099),
}).strict();

export type CardDisplay = z.infer<typeof cardDisplaySchema>;

function integerInRange(value: number | null, min: number, max: number) {
  return value !== null && Number.isInteger(value) && value >= min && value <= max;
}

function expiryYear(value: number | null) {
  if (value === null) return null;
  if (integerInRange(value, 1, 99)) return 2000 + value;
  return integerInRange(value, 2001, 2099) ? value : null;
}

export function resolveCardDisplay(card: CardMeta, submitted?: CardDisplay): CardMeta {
  const last4 = typeof card.last4 === "string" && /^\d{4}$/.test(card.last4) ? card.last4 : null;
  const fallback = last4 && last4 !== submitted?.last4 ? undefined : submitted;
  return {
    brand: typeof card.brand === "string" && /^[a-z][a-z ._-]{0,39}$/i.test(card.brand) ? card.brand : null,
    last4: last4 ?? fallback?.last4 ?? null,
    expMonth: integerInRange(card.expMonth, 1, 12)
      ? card.expMonth : fallback?.expMonth ?? null,
    expYear: expiryYear(card.expYear) ?? expiryYear(fallback?.expYear ?? null),
  };
}
