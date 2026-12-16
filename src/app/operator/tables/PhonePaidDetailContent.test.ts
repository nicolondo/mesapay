import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import es from "../../../../messages/es.json";
import type { RecentPaidOrderDetail } from "@/lib/tables/recentPaidOrderDetail";

/**
 * El cuerpo de «Detalle del pago» con el detalle ya cargado: moneda del
 * comercio (I4) y «Cobró» / «Pagó» según quién hizo el pago (I3).
 */
vi.mock("next-intl", () => ({
  useTranslations: (ns: "opTables" | "opOrders") => (key: string, params?: Record<string, string | number>) => {
    let s = String((es[ns] as Record<string, unknown>)[key] ?? key);
    for (const [k, v] of Object.entries(params ?? {})) s = s.replace(new RegExp(`\\{${k}[^}]*\\}`), String(v));
    return s;
  },
  useLocale: () => "pt",
}));

import { PhonePaidDetailContent } from "./PhonePaidDetailSheet";

const detail: RecentPaidOrderDetail = {
  shortCode: "ABC123",
  currency: "BRL",
  grossSubtotalCents: 10_000,
  discountCents: 1_000,
  taxCents: 0,
  tipCents: 0,
  totalCents: 9_000,
  lines: [{ id: "l1", name: "Feijoada", qty: 1, priceCents: 10_000 }],
  guestGroups: [],
  payments: [
    { id: "a", method: "cash", amountCents: 4_000, tipCents: 0, refundedCents: 0, at: "2026-12-15T12:00:00Z", splitOfCount: 2, fromPhone: false, who: { kind: "collector", name: "Carlos" } },
    { id: "b", method: "kushki_card", amountCents: 5_000, tipCents: 0, refundedCents: 1_500, at: "2026-12-15T12:05:00Z", splitOfCount: 2, fromPhone: true, who: { kind: "payer", name: "Ana" } },
  ],
  invoiceNumber: "FE7",
};

const html = () => renderToStaticMarkup(createElement(PhonePaidDetailContent, { detail, locale: "pt" }));

describe("PhonePaidDetailContent", () => {
  it("formatea con la moneda del comercio, no en pesos (I4)", () => {
    const out = html();
    expect(out).toContain("R$");
    expect(out).not.toMatch(/(^|[^R])\$\s?\d/);
  });

  it("«Cobró» el del equipo, «Pagó» el comensal, y refleja la devolución (I3, M3)", () => {
    const out = html();
    expect(out).toContain(es.opTables.phonePaidDetailCollectedBy.replace("{name}", "Carlos"));
    expect(out).toContain(es.opTables.phonePaidDetailPaidBy.replace("{name}", "Ana"));
    expect(out).not.toContain(es.opTables.phonePaidDetailPaidBy.replace("{name}", "Carlos"));
    expect(out).toContain("devuelto");
  });

  it("con descuento pinta el subtotal y sin colores fijos (M4)", () => {
    const out = html();
    expect(out).toContain(es.opTables.phonePaidDetailSubtotal);
    expect(out).not.toMatch(/#[0-9A-Fa-f]{6}/);
  });
});
