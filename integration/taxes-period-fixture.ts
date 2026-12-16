// Comercio con HORA DE CORTE 5 y documentos en los BORDES de noviembre de
// 2026 (hora de Bogotá = UTC−5): lo comparten la prueba de integración
// `taxes-business-period.test.ts` y las capturas del reporte de Impuestos.
// Sólo escribe en el comercio que crea; nada sale hacia la DIAN ni Kushki.
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { db } from "../src/lib/db";
import { monthRange } from "../src/lib/erp/accounting";
import { ENGINE } from "../src/lib/erp/engineCodes";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { createPurchaseOrder, receivePurchaseOrder } from "../src/lib/erp/purchasing";
import { issueSimpleInvoice } from "../src/lib/simpleInvoice";

/** Instante a partir de una hora de BOGOTÁ («2026-11-30T23:30»). */
export const bogota = (local: string) => new Date(`${local}:00.000-05:00`);

/**
 * Ventas (INC 8 % embebido) con el mes en que las asienta el motor (día de
 * negocio de 05:00 a 05:00) y el mes UTC que usaba Impuestos antes.
 */
export const SALES = [
  { label: "31-oct 23:30", at: bogota("2026-10-31T23:30"), priceCents: 108_000_00, month: "2026-10", utcMonth: "2026-11" },
  { label: "1-nov 00:30", at: bogota("2026-11-01T00:30"), priceCents: 54_000_00, month: "2026-10", utcMonth: "2026-11" },
  { label: "1-nov 04:59", at: bogota("2026-11-01T04:59"), priceCents: 27_000_00, month: "2026-10", utcMonth: "2026-11" },
  { label: "1-nov 05:00", at: bogota("2026-11-01T05:00"), priceCents: 21_600_00, month: "2026-11", utcMonth: "2026-11" },
  { label: "15-nov 13:00", at: bogota("2026-11-15T13:00"), priceCents: 216_000_00, month: "2026-11", utcMonth: "2026-11" },
  { label: "30-nov 19:30", at: bogota("2026-11-30T19:30"), priceCents: 86_400_00, month: "2026-11", utcMonth: "2026-12" },
  { label: "30-nov 23:30", at: bogota("2026-11-30T23:30"), priceCents: 43_200_00, month: "2026-11", utcMonth: "2026-12" },
  { label: "1-dic 00:30", at: bogota("2026-12-01T00:30"), priceCents: 32_400_00, month: "2026-11", utcMonth: "2026-12" },
  { label: "1-dic 04:59", at: bogota("2026-12-01T04:59"), priceCents: 10_800_00, month: "2026-11", utcMonth: "2026-12" },
  { label: "1-dic 05:00", at: bogota("2026-12-01T05:00"), priceCents: 64_800_00, month: "2026-12", utcMonth: "2026-12" },
] as const;

/** Compras con IVA 19 % descontable (y retefuente en la del borde final). */
export const PURCHASES = [
  { label: "1-nov 00:30", at: bogota("2026-11-01T00:30"), costCents: 400_000_00, retefuenteCents: 0, month: "2026-10", utcMonth: "2026-11" },
  { label: "10-nov 10:00", at: bogota("2026-11-10T10:00"), costCents: 250_000_00, retefuenteCents: 0, month: "2026-11", utcMonth: "2026-11" },
  { label: "30-nov 21:00", at: bogota("2026-11-30T21:00"), costCents: 600_000_00, retefuenteCents: 15_000_00, month: "2026-11", utcMonth: "2026-12" },
] as const;

export const MONTHS = ["2026-10", "2026-11", "2026-12"] as const;

export type BordersFixture = {
  restaurantId: string;
  email: string;
  password: string;
  invoiceIdBySale: Map<string, string>;
  purchaseIdByLabel: Map<string, string>;
};

/** Crea el comercio, sus documentos y los asientos del motor de oct–dic. */
export async function seedBordersTenant(opts: { name?: string; cutoffHour?: number } = {}): Promise<BordersFixture> {
  const token = randomUUID();
  const r = await db.restaurant.create({
    data: {
      name: opts.name ?? "Bordes de Mes",
      legalName: "Bordes de Mes S.A.S.",
      taxId: "900.555.123-4",
      slug: `bordes-${token}`,
      country: "CO",
      salesTaxKind: "inc",
      salesTaxPct: 8,
      businessDayCutoffHour: opts.cutoffHour ?? 5,
      purchaseIvaDeductible: true,
      enabledModules: ["accounting", "purchasing", "inventory"],
      kitchenPrintEnabled: false,
      barPrintEnabled: false,
      invoiceAutoPrint: false,
    },
  });
  const restaurantId = r.id;
  const password = `Bordes-${token}`;
  const email = `bordes-${token}@example.test`;
  await db.user.create({
    data: { restaurantId, role: "operator", name: "Contadora Bordes", email, passwordHash: await bcrypt.hash(password, 4) },
  });
  const table = await db.table.create({ data: { restaurantId, number: 1, qrToken: randomUUID() } });
  const category = await db.category.create({ data: { restaurantId, slug: "platos", label: "Platos" } });
  const menuItem = await db.menuItem.create({
    data: { restaurantId, categoryId: category.id, name: "Bandeja de la casa", priceCents: 10_000_00 },
  });

  // ── Ventas facturadas, pagadas en efectivo ──────────────────────────────
  const invoiceIdBySale = new Map<string, string>();
  for (const s of SALES) {
    const order = await db.order.create({
      data: {
        restaurantId,
        tableId: table.id,
        shortCode: randomUUID().slice(0, 8),
        status: "paid",
        subtotalCents: s.priceCents,
        totalCents: s.priceCents,
        paidAt: s.at,
        items: {
          create: [{ menuItemId: menuItem.id, qty: 1, nameSnapshot: "Bandeja de la casa", priceCentsSnapshot: s.priceCents }],
        },
        payments: { create: [{ method: "cash", status: "approved", amountCents: s.priceCents, settledAt: s.at }] },
      },
    });
    const issued = await issueSimpleInvoice({ tenantId: restaurantId, orderId: order.id });
    if (!issued.ok) throw new Error(`factura no emitida: ${s.label}`);
    const invoice = await db.simpleInvoice.findUniqueOrThrow({ where: { orderId: order.id }, select: { id: true } });
    // La factura se emitió con el reloj real: se fecha con el cobro.
    await db.simpleInvoice.update({ where: { id: invoice.id }, data: { createdAt: s.at } });
    invoiceIdBySale.set(s.label, invoice.id);
  }

  // ── Compras recibidas ───────────────────────────────────────────────────
  const supplier = await db.supplier.create({ data: { restaurantId, name: "Distribuidora Andina", taxId: "901.234.567-8" } });
  const purchaseIdByLabel = new Map<string, string>();
  for (const [i, p] of PURCHASES.entries()) {
    const ingredient = await db.ingredient.create({ data: { restaurantId, name: `Insumo ${i + 1}`, measureKind: "mass" } });
    const po = await db.$transaction((tx) =>
      createPurchaseOrder(tx, {
        restaurantId,
        supplierId: supplier.id,
        lines: [{ ingredientId: ingredient.id, qtyBase: 1_000, expectedCostCents: p.costCents, taxPct: 19 }],
      }),
    );
    await db.$transaction((tx) =>
      receivePurchaseOrder(tx, {
        restaurantId,
        purchaseOrderId: po.id,
        ivaDeductible: true,
        lines: [{ itemId: po.items[0]!.id, qtyBase: 1_000, costCents: p.costCents }],
      }),
    );
    // La recepción usa el reloj real: se fija en el borde de la prueba.
    await db.purchaseOrder.update({
      where: { id: po.id },
      data: { receivedAt: p.at, supplierInvoiceNumber: `FV-${700 + i}`, retefuenteCents: p.retefuenteCents },
    });
    purchaseIdByLabel.set(p.label, po.id);
  }

  // ── Gasto del último día (FECHA contable: mediodía de Bogotá) ────────────
  await db.expense.create({
    data: {
      restaurantId,
      category: "Mantenimiento",
      amountCents: 100_000_00,
      baseCents: 100_000_00,
      ivaPct: 19,
      ivaCents: 19_000_00,
      ivaDeductible: true,
      retefuenteCents: 4_000_00,
      date: new Date("2026-11-30T17:00:00.000Z"),
      supplierId: supplier.id,
      retentions: {
        create: [{ kind: "retefuente", name: "Servicios 4 %", rateBps: 400, accountCode: ENGINE.RETEFUENTE, baseCents: 100_000_00, amountCents: 4_000_00 }],
      },
    },
  });

  // ── Nota crédito de proveedor (fecha 20-nov) ANULADA el 1-dic a la 01:00 ─
  await db.supplierCreditNote.create({
    data: {
      restaurantId,
      supplierId: supplier.id,
      number: "NC-PROV-9",
      kind: "discount",
      date: new Date("2026-11-20T17:00:00.000Z"),
      totalCents: 119_000_00,
      ivaPct: 19,
      ivaCents: 19_000_00,
      ivaDeductible: true,
      status: "voided",
      voidedAt: bogota("2026-12-01T01:00"),
    },
  });

  // ── Reembolso de la pasarela sin nota, el 1-dic a las 02:00 ──────────────
  await db.kushkiTransaction.create({
    data: {
      restaurantId,
      kushkiTxId: `refund-${token}`,
      kind: "refund",
      status: "approved",
      amountCents: 10_800_00,
      raw: {},
      createdAt: bogota("2026-12-01T02:00"),
    },
  });

  const now = new Date("2027-01-15T15:00:00Z");
  for (const month of MONTHS) await generateJournalForMonth(restaurantId, month, monthRange(month)!, { now });
  return { restaurantId, email, password, invoiceIdBySale, purchaseIdByLabel };
}

/** Borra todo lo del comercio del fixture. */
export async function deleteBordersTenant(restaurantId: string) {
  await db.journalLine.deleteMany({ where: { entry: { restaurantId } } });
  await db.journalEntry.deleteMany({ where: { restaurantId } });
  await db.stockMovement.deleteMany({ where: { restaurantId } });
  await db.kushkiTransaction.deleteMany({ where: { restaurantId } });
  await db.supplierCreditNote.deleteMany({ where: { restaurantId } });
  await db.expense.deleteMany({ where: { restaurantId } });
  await db.purchaseOrder.deleteMany({ where: { restaurantId } });
  await db.payment.deleteMany({ where: { order: { restaurantId } } });
  await db.restaurant.deleteMany({ where: { id: restaurantId } });
}
