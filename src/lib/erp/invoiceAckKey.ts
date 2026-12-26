// Clave de la casilla «Revisé las diferencias contra la factura»: la marca
// vale para ESTAS diferencias y ESTOS importes. Incluye todo lo monetario que
// viaja al confirmar (por línea: lista, descuento, neto, IVA y consumo; las
// retenciones, el consumo del pie, el ajuste y el descuento del total):
// cualquier cambio en lo enviado vuelve a pedirla.
import type { ResolvedReviewLine } from "./invoiceReviewLine";

type MoneyLine = Pick<ResolvedReviewLine, "listCents" | "discountPct" | "discountCents" | "netCents" | "taxCents" | "incCents">;

export function invoiceAckKey(input: {
  rows: { key: string; diffCents: number | null }[];
  reasons: string[];
  extras: { incCents: number; retefuenteCents: number; reteIvaCents: number; reteIcaCents: number };
  adjustmentCents: number;
  lines: (MoneyLine | null | undefined)[];
  orderDiscount: { pct: number | null; cents: number | null };
}): string {
  return JSON.stringify([
    input.rows.map((row) => [row.key, row.diffCents]),
    input.reasons,
    [input.extras.incCents, input.extras.retefuenteCents, input.extras.reteIvaCents, input.extras.reteIcaCents, input.adjustmentCents],
    input.lines.map((l) => (l ? [l.listCents, l.discountPct, l.discountCents, l.netCents, l.taxCents, l.incCents] : null)),
    [input.orderDiscount.pct, input.orderDiscount.cents],
  ]);
}
