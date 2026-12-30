import { db } from "../src/lib/db";
import { monthRange } from "../src/lib/erp/accounting";
import { ENGINE } from "../src/lib/erp/engineCodes";
import { createManualEntry, reverseEntry } from "../src/lib/erp/journalManual";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { createPurchaseOrder, receivePurchaseOrder } from "../src/lib/erp/purchasing";
import { bogota, seedBordersTenant } from "./taxes-period-fixture";

export const november = { desde: "2026-11-01", hasta: "2026-11-30" };
export const supplierName = "Álamo Soluciones Integrales de Refrigeración y Mantenimiento Gastronómico S.A.S.";

export async function seedPracticed() {
  const url = new URL(process.env.DATABASE_URL!);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
    throw new Error("Local validation database required");
  }
  const f = await seedBordersTenant({ name: "Cocina del Roble" });
  const { restaurantId } = f;
  const supplier = await db.supplier.create({ data: { restaurantId, name: supplierName, taxId: "001.802.345-6" } });
  const date = bogota("2026-11-06T12:00");
  const retention = { kind: "retefuente", name: "Servicios", rateBps: 400, accountCode: ENGINE.RETEFUENTE };
  await db.expense.create({ data: {
    restaurantId, number: 24, category: "Refrigeración", date, supplierId: supplier.id,
    documentType: "e_invoice", documentNumber: "FAC-00452",
    baseCents: 124000000, amountCents: 124000000, ivaCents: 23560000, ivaPct: 19, ivaDeductible: true,
    retefuenteCents: 7600000, reteIvaCents: 3534000, reteIcaCents: 513360,
    lines: { create: [80000000, 44000000].map((baseCents, position) => ({
      position, subtotalCents: baseCents, baseCents, ivaPct: 19, ivaCents: baseCents * 19 / 100, costCents: baseCents,
    })) },
    retentions: { create: [
      { ...retention, baseCents: 80000000, amountCents: 3200000 },
      { ...retention, name: "Honorarios", rateBps: 1000, baseCents: 44000000, amountCents: 4400000 },
      { kind: "reteiva", name: "IVA retenido", rateBps: 1500, accountCode: ENGINE.RETEIVA, base: "tax", baseCents: 23560000, amountCents: 3534000 },
      { kind: "reteica", name: "Servicios Bogotá", rateBps: 41, ratePpm: 4140, accountCode: ENGINE.RETEICA, baseCents: 124000000, amountCents: 513360 },
    ] },
  } });
  await db.expense.create({ data: {
    restaurantId, number: 25, category: "Reparaciones", date, amountCents: 30000000, baseCents: 30000000,
    retefuenteCents: 1200000, retentions: { create: [{ ...retention, baseCents: 30000000, amountCents: 1200000 }] },
  } });

  const other = await db.supplier.create({ data: { restaurantId, name: "Molino del Sur" } });
  const ingredient = await db.ingredient.findFirstOrThrow({ where: { restaurantId } });
  const po = await db.$transaction((tx) => createPurchaseOrder(tx, {
    restaurantId, supplierId: other.id, lines: [{ ingredientId: ingredient.id, qtyBase: 2000, expectedCostCents: 200000000, taxPct: 19 }],
  }));
  for (let i = 0; i < 2; i++) {
    await db.$transaction((tx) => receivePurchaseOrder(tx, {
      restaurantId, purchaseOrderId: po.id, ivaDeductible: true,
      lines: [{ itemId: po.items[0]!.id, qtyBase: 1000, costCents: 100000000 }],
      retentions: { retefuenteCents: 2500000, reteIvaCents: 2850000, reteIcaCents: 0 },
    }));
  }
  await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: bogota("2026-12-01T04:59") } });
  // Ambas órdenes terminan en la misma línea del 30 de noviembre.
  await generateJournalForMonth(restaurantId, "2026-11", monthRange("2026-11")!, { now: new Date("2027-01-15T15:00:00Z") });
  const manual = async (creditCents: number) => {
    const result = await createManualEntry({ restaurantId, actorId: null, input: {
      date: "2026-11-22", memo: "Ajuste de retención", thirdPartyName: "Taller El Cedro", thirdPartyTaxId: "800400221-0",
      lines: [{ accountCode: ENGINE.PROVEEDORES, debitCents: creditCents }, { accountCode: ENGINE.RETEFUENTE, creditCents }],
    } });
    if (!result.ok) throw new Error(result.error);
    return result.entry.id;
  };
  const id = await manual(1500000);
  const reverse = await reverseEntry({ restaurantId, actorId: null, entryId: id });
  if (!reverse.ok) throw new Error(reverse.error);
  await manual(1250050);
  const entries = await db.journalEntry.findMany({ where: { restaurantId }, orderBy: [{ date: "asc" }, { source: "asc" }] });
  for (const [i, e] of entries.entries()) await db.journalEntry.update({ where: { id: e.id }, data: { voucherNumber: 100 + i } });
  return f;
}
