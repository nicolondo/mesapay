import type { PaymentMethod } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  buildGuestGroups,
  isPaymentFromPhone,
  paymentWho,
  serializeRecentPaidOrderDetail,
} from "./recentPaidOrderDetail";

describe("isPaymentFromPhone", () => {
  it("pasarela sin collectedBy es desde el celular", () => {
    expect(isPaymentFromPhone({ method: "kushki_card", collectedByUserId: null })).toBe(true);
  });
  it("efectivo o staff no cuenta como celular", () => {
    expect(isPaymentFromPhone({ method: "cash", collectedByUserId: null })).toBe(false);
    expect(isPaymentFromPhone({ method: "kushki_card", collectedByUserId: "u1" })).toBe(false);
  });
});

describe("buildGuestGroups", () => {
  it("agrupa por comensal, el de mayor consumo primero", () => {
    const groups = buildGuestGroups(
      [
        { id: "1", nameSnapshot: "Pasta", qty: 1, priceCentsSnapshot: 1000, guestName: "Ana" },
        { id: "2", nameSnapshot: "Carne", qty: 1, priceCentsSnapshot: 2000, guestName: "Luis" },
      ],
      "Sin nombre",
    );
    expect(groups.map((g) => g.name)).toEqual(["Luis", "Ana"]);
  });
});

const pay = (over: Partial<Parameters<typeof paymentWho>[0]> = {}) => ({
  id: "p",
  method: "kushki_card" as PaymentMethod,
  status: "approved",
  amountCents: 10_000,
  tipCents: 0,
  refundedCents: 0,
  settledAt: new Date("2026-12-15T12:00:00Z"),
  createdAt: new Date("2026-12-15T11:59:00Z"),
  splitOfCount: null,
  collectedByUserId: null,
  collectedBy: null,
  kushkiTransactions: [] as { cardHolderName: string | null }[],
  ...over,
});

describe("paymentWho (I3: quién cobró no «pagó»)", () => {
  it("un cobro del equipo dice «Cobró» con el nombre del mesero, aunque haya titular", () => {
    expect(
      paymentWho(
        pay({ method: "cash", collectedByUserId: "u1", collectedBy: { name: "Carlos Mesero" } }),
        "Comensal",
      ),
    ).toEqual({ kind: "collector", name: "Carlos Mesero" });
    expect(
      paymentWho(
        pay({ collectedByUserId: "u1", collectedBy: { name: "Carlos" }, kushkiTransactions: [{ cardHolderName: "ANA" }] }),
        "Comensal",
      ),
    ).toEqual({ kind: "collector", name: "Carlos" });
  });
  it("el pago del comensal desde el celular dice «Pagó» con el titular, o «Comensal»", () => {
    expect(paymentWho(pay({ kushkiTransactions: [{ cardHolderName: "  Ana Ruiz " }] }), "Comensal")).toEqual({
      kind: "payer",
      name: "Ana Ruiz",
    });
    expect(paymentWho(pay(), "Comensal")).toEqual({ kind: "payer", name: "Comensal" });
  });
  it("sin equipo ni celular (efectivo sin registro de quién) no inventa nombre", () => {
    expect(paymentWho(pay({ method: "cash" }), "Comensal")).toBeNull();
  });
});

describe("serializeRecentPaidOrderDetail", () => {
  const order = {
    shortCode: "ABC123",
    subtotalCents: 30_000,
    discountCents: 3_000,
    taxCents: 0,
    tipCents: 3_000,
    totalCents: 30_000,
    currency: "MXN",
    invoiceNumber: "FE12",
    items: [
      { id: "i1", nameSnapshot: "Pasta", qty: 1, priceCentsSnapshot: 10_000, guestName: "Ana" },
      { id: "i2", nameSnapshot: "Carne", qty: 1, priceCentsSnapshot: 20_000, guestName: "Luis" },
    ],
    payments: [
      pay({ id: "staff", method: "cash", collectedByUserId: "u1", collectedBy: { name: "Carlos" }, amountCents: 15_000 }),
      pay({ id: "phone", splitOfCount: 2, refundedCents: 2_000, kushkiTransactions: [{ cardHolderName: "Ana" }] }),
      pay({ id: "declined", status: "declined" }),
    ],
  };

  it("cuenta dividida: cada pago con su quién, devoluciones y moneda del comercio", () => {
    const d = serializeRecentPaidOrderDetail(order, { guestPayer: "Comensal", anonGuest: "Sin nombre", includePayer: true });
    expect(d.currency).toBe("MXN");
    expect(d.invoiceNumber).toBe("FE12");
    expect(d.payments.map((p) => [p.id, p.who, p.fromPhone, p.refundedCents])).toEqual([
      ["staff", { kind: "collector", name: "Carlos" }, false, 0],
      ["phone", { kind: "payer", name: "Ana" }, true, 2_000],
    ]);
    // Agrupado por comensal: la lista plana no viaja.
    expect(d.guestGroups).toHaveLength(2);
    expect(d.lines).toEqual([]);
  });

  it("mesero y terminal no reciben nombres; el JSON sólo lleva lo que se pinta", () => {
    const d = serializeRecentPaidOrderDetail(order, { guestPayer: "Comensal", anonGuest: "Sin nombre", includePayer: false });
    expect(d.payments.every((p) => p.who === null)).toBe(true);
    expect(Object.keys(d).sort()).toEqual([
      "currency", "discountCents", "grossSubtotalCents", "guestGroups", "invoiceNumber",
      "lines", "payments", "shortCode", "taxCents", "tipCents", "totalCents",
    ]);
    expect(Object.keys(d.payments[0]).sort()).toEqual([
      "amountCents", "at", "fromPhone", "id", "method", "refundedCents", "splitOfCount", "tipCents", "who",
    ]);
    expect(Object.keys(d.guestGroups[0].items[0]).sort()).toEqual(["id", "name", "priceCents", "qty"]);
  });

  it("un solo comensal: lista plana", () => {
    const d = serializeRecentPaidOrderDetail(
      { ...order, items: order.items.map((i) => ({ ...i, guestName: null })) },
      { guestPayer: "Comensal", anonGuest: "Sin nombre", includePayer: true },
    );
    expect(d.guestGroups).toEqual([]);
    expect(d.lines.map((l) => l.name)).toEqual(["Pasta", "Carne"]);
  });
});
