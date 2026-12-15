import type { PaymentMethod } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  buildGuestGroups,
  isPaymentFromPhone,
  serializeRecentPaidOrderDetail,
} from "./recentPaidOrderDetail";

describe("isPaymentFromPhone", () => {
  it("pasarela sin collectedBy es desde el celular", () => {
    expect(
      isPaymentFromPhone({ method: "kushki_card", collectedByUserId: null }),
    ).toBe(true);
  });
  it("efectivo o staff no cuenta como celular", () => {
    expect(
      isPaymentFromPhone({ method: "cash", collectedByUserId: null }),
    ).toBe(false);
    expect(
      isPaymentFromPhone({ method: "kushki_card", collectedByUserId: "u1" }),
    ).toBe(false);
  });
});

describe("buildGuestGroups", () => {
  it("agrupa por comensal cuando hay más de uno", () => {
    const groups = buildGuestGroups(
      [
        {
          id: "1",
          nameSnapshot: "Pasta",
          qty: 1,
          priceCentsSnapshot: 1000,
          guestName: "Ana",
        },
        {
          id: "2",
          nameSnapshot: "Carne",
          qty: 1,
          priceCentsSnapshot: 2000,
          guestName: "Luis",
        },
      ],
      "Sin nombre",
    );
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.name).sort()).toEqual(["Ana", "Luis"]);
  });
});

describe("serializeRecentPaidOrderDetail", () => {
  const baseOrder = {
    id: "o1",
    shortCode: "ABC123",
    subtotalCents: 30_000,
    discountCents: 0,
    taxCents: 0,
    tipCents: 3000,
    totalCents: 33_000,
    items: [
      {
        id: "i1",
        nameSnapshot: "Plato",
        qty: 1,
        priceCentsSnapshot: 30_000,
        guestName: null,
      },
    ],
    payments: [
      {
        id: "p1",
        method: "kushki_card" as PaymentMethod,
        status: "approved",
        amountCents: 20_000,
        tipCents: 2000,
        settledAt: new Date("2026-01-01T12:00:00Z"),
        createdAt: new Date("2026-01-01T11:59:00Z"),
        splitOfCount: 2,
        collectedByUserId: null,
        collectedBy: null,
        kushkiTransactions: [{ cardHolderName: "María" }],
      },
      {
        id: "p2",
        method: "cash" as PaymentMethod,
        status: "approved",
        amountCents: 13_000,
        tipCents: 1000,
        settledAt: new Date("2026-01-01T12:01:00Z"),
        createdAt: new Date("2026-01-01T12:01:00Z"),
        splitOfCount: null,
        collectedByUserId: "staff1",
        collectedBy: { name: "Cajero" },
        kushkiTransactions: [],
      },
    ],
    simpleInvoice: { invoiceNumber: 42 },
    restaurant: { currency: "COP", invoicePrefix: "POS-" },
  };

  it("expone pagos divididos y marca los del celular", () => {
    const d = serializeRecentPaidOrderDetail(baseOrder, {
      guestPayer: "Comensal",
      anonGuest: "Sin nombre",
      includePayer: true,
    });
    expect(d.payments).toHaveLength(2);
    expect(d.payments[0]?.fromPhone).toBe(true);
    expect(d.payments[0]?.splitOfCount).toBe(2);
    expect(d.payments[0]?.paidByLabel).toBe("María");
    expect(d.payments[1]?.fromPhone).toBe(false);
    expect(d.payments[1]?.paidByLabel).toBe("Cajero");
    expect(d.invoiceNumber).toBe("POS-42");
  });

  it("sin includePayer no incluye quién pagó", () => {
    const d = serializeRecentPaidOrderDetail(baseOrder, {
      guestPayer: "Comensal",
      anonGuest: "Sin nombre",
      includePayer: false,
    });
    expect(d.payments.every((p) => p.paidByLabel == null)).toBe(true);
  });
});