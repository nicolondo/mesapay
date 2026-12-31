import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db, type Prisma } from "../src/lib/db";
import { receivePurchaseOrder, savePurchaseRetentions } from "../src/lib/erp/purchasing";
import { loadTaxesDetailReport } from "../src/lib/erp/reports/taxesReport";
import { monthRange } from "../src/lib/erp/accounting";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { loadPurchasesBook } from "../src/lib/erp/accountingData";
import { purchaseOrderTotals } from "../src/lib/erp/purchaseTax";
import { purchaseRetentionTotals, suggestPurchaseRetentions } from "../src/lib/erp/purchaseRetentions";
import { POST as previewRetentions } from "../src/app/api/operator/accounting/retenciones/route";
import { POST as confirmInvoice } from "../src/app/api/operator/purchase-invoices/[id]/confirm/route";
import { POST as createOrder } from "../src/app/api/operator/purchase-orders/route";
import { POST as receiveOrder } from "../src/app/api/operator/purchase-orders/[id]/receive/route";
import { POST as payOrder } from "../src/app/api/operator/purchase-orders/[id]/payments/route";
import { GET as taxContext } from "../src/app/api/operator/purchase-orders/tax-context/route";

/**
 * Compras MANUALES con impuesto al consumo por línea y retenciones, contra
 * PostgreSQL real: «Nueva orden» con «Ya recibí esta mercancía» y una orden
 * recibida por partes. Lo que se guarda (líneas, cabecera, kardex), la cuenta
 * por pagar, los abonos y el asiento «Compras del día» (cuadra, regenerable).
 */
const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/activeRestaurant", () => ({ getActiveRestaurantId: async () => scope.restaurantId }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const MONTH = "2026-10";
const RANGE = monthRange(MONTH)!;
/** 13:00 en Bogotá del 15-oct: la compra se asienta ese día de negocio. */
const RECEIVED_AT = new Date("2026-10-15T18:00:00Z");
const tenants: string[] = [];
let supplierId = "";
let beerId = "";
let oilId = "";

beforeEach(async () => {
  const r = await db.restaurant.create({
    data: {
      name: "Retenciones manuales",
      slug: `manual-ret-${randomUUID()}`,
      businessDayCutoffHour: 5,
      purchaseIvaDeductible: true,
      enabledModules: ["accounting", "purchasing", "inventory"],
    },
  });
  tenants.push(r.id);
  scope.restaurantId = r.id;
  supplierId = (await db.supplier.create({ data: { restaurantId: r.id, name: "Distribuidora", paymentTermsDays: 30 } })).id;
  beerId = (await db.ingredient.create({ data: { restaurantId: r.id, name: "Cerveza", measureKind: "count" } })).id;
  oilId = (await db.ingredient.create({ data: { restaurantId: r.id, name: "Aceite", measureKind: "volume" } })).id;
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  if (tenants.length) {
    await db.journalEntry.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.stockMovement.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  }
  await db.$disconnect();
});

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const create = (body: Record<string, unknown>) =>
  createOrder(new Request("http://localhost/api/operator/purchase-orders", json({ supplierId, ...body })));
const receive = (id: string, body: Record<string, unknown>) =>
  receiveOrder(new Request(`http://localhost/api/operator/purchase-orders/${id}/receive`, json(body)), { params: Promise.resolve({ id }) });
const pay = (id: string, amountCents: number) =>
  payOrder(new Request(`http://localhost/api/operator/purchase-orders/${id}/payments`, json({ amountCents, accountCode: "111005" })), {
    params: Promise.resolve({ id }),
  });

async function load(id: string) {
  return db.purchaseOrder.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: { expectedCostCents: "desc" } }, movements: { orderBy: { createdAt: "asc" } } },
  });
}

/** Asiento «Compras del día» del mes: líneas netas por cuenta (débito − crédito). */
async function purchaseEntry(restaurantId: string) {
  await generateJournalForMonth(restaurantId, MONTH, RANGE);
  const entries = await db.journalEntry.findMany({
    where: { restaurantId, source: "purchase" },
    include: { lines: true },
  });
  expect(entries).toHaveLength(1);
  const lines = entries[0]!.lines.map((l) => ({ code: l.accountCode, debit: Number(l.debitCents), credit: Number(l.creditCents) }));
  expect(lines.reduce((s, l) => s + l.debit - l.credit, 0)).toBe(0);
  const byAccount = new Map<string, number>();
  for (const l of lines) byAccount.set(l.code, (byAccount.get(l.code) ?? 0) + l.debit - l.credit);
  return byAccount;
}

async function activateConcepts(restaurantId: string) {
  // Activa compras + reteIVA + reteICA además del 1 % manual.
  await taxContext(new Request("http://localhost/api/operator/purchase-orders/tax-context"));
  await db.retentionConcept.updateMany({
    where: { restaurantId, OR: [{ name: { startsWith: "Compras" } }, { kind: { in: ["reteiva", "reteica"] } }] },
    data: { active: true },
  });
}

describe("«Ya recibí esta mercancía»: compra manual recibida con consumo, IVA y retenciones", () => {
  it("guarda el consumo como costo, practica las retenciones y el asiento cuadra", async () => {
    await activateConcepts(scope.restaurantId);
    const ctx = await (await taxContext(new Request("http://localhost/api/operator/purchase-orders/tax-context"))).json();
    expect(ctx.concepts.map((c: { kind: string }) => c.kind).sort()).toEqual(["retefuente", "retefuente", "reteica", "reteiva"]);
    expect(ctx.uvtCents).toBe(5_237_400);
    // Lo que la pantalla sugiere con los conceptos sembrados (la base es la
    // neta: el consumo no la sube) es lo que se manda abajo.
    const suggested = purchaseRetentionTotals(
      suggestPurchaseRetentions(ctx.concepts, { baseCents: 160_000_000, ivaCents: 11_400_000 }, ctx.uvtCents),
    );
    expect(suggested).toEqual({ retefuenteCents: 4_000_000, reteIvaCents: 1_710_000, reteIcaCents: 1_120_000 });

    // Cerveza $1.000.000 + consumo 8 % ($80.000); aceite $600.000 + IVA 19 %.
    // Base $1.600.000 (≥ 27 UVT): retefuente 2,5 % $40.000, reteIVA 15 % de
    // $114.000 = $17.100, reteICA 7×1.000 = $11.200.
    const res = await create({
      lines: [
        { ingredientId: beerId, qtyBase: 24, expectedCostCents: 100_000_000, taxPct: 0, expectedIncCents: 8_000_000 },
        { ingredientId: oilId, qtyBase: 20_000, expectedCostCents: 60_000_000, taxPct: 19 },
      ],
      receive: {
        supplierInvoiceNumber: "FE-901",
        retentionLines: suggestPurchaseRetentions(ctx.concepts, { baseCents: 160_000_000, ivaCents: 11_400_000 }, ctx.uvtCents),
        retefuenteCents: 4_000_000,
        reteIvaCents: 1_710_000,
        reteIcaCents: 1_120_000,
      },
    });
    expect(res.status).toBe(201);
    const { order } = await res.json();
    const po = await load(order.id);
    expect(po).toMatchObject({
      status: "received",
      supplierInvoiceNumber: "FE-901",
      incCents: 8_000_000,
      retefuenteCents: 4_000_000,
      reteIvaCents: 1_710_000,
      reteIcaCents: 1_120_000,
      receptionRetentionCents: 6_830_000,
    });
    const photos = await db.purchaseOrderRetention.findMany({ where: { purchaseOrderId: po.id } });
    expect(photos).toHaveLength(3);
    expect(photos).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "retefuente", baseCents: BigInt(160000000), amountCents: BigInt(4000000), rateBps: 250 }),
      expect.objectContaining({ kind: "reteiva", base: "tax", baseCents: BigInt(11400000), amountCents: BigInt(1710000) }),
      expect.objectContaining({ kind: "reteica", baseCents: BigInt(160000000), amountCents: BigInt(1120000), accountCode: "236805" }),
    ]));
    expect(po.invoiceDueAt).not.toBeNull(); // recepción + 30 días del proveedor
    expect(po.items[0]).toMatchObject({ taxPct: 0, expectedIncCents: 8_000_000, receivedCostCents: 100_000_000, receivedQtyBase: 24 });
    // Kardex: el consumo entra al costo; el IVA (descontable) no.
    expect(po.movements.map((m) => m.valueCents).sort((a, b) => b - a)).toEqual([108_000_000, 60_000_000]);

    // Cuenta por pagar = base + IVA + consumo − retenciones.
    expect(purchaseOrderTotals(po, "received")).toMatchObject({
      subtotalCents: 160_000_000,
      taxCents: 11_400_000,
      incCents: 8_000_000,
      retentionsCents: 6_830_000,
      totalCents: 172_570_000,
    });
    const over = await pay(po.id, 172_570_001);
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({ error: "exceeds_balance" });
    expect((await pay(po.id, 172_570_000)).status).toBe(201);

    await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: RECEIVED_AT } });
    const book = await loadPurchasesBook(scope.restaurantId, RANGE);
    expect(book.totals).toMatchObject({ receivedCents: 160_000_000, incCents: 8_000_000, ivaCents: 11_400_000, retefuenteCents: 4_000_000, reteIvaCents: 1_710_000, reteIcaCents: 1_120_000 });

    const byAccount = await purchaseEntry(scope.restaurantId);
    expect(Object.fromEntries(byAccount)).toEqual({
      "143505": 168_000_000, // inventario: neto + consumo
      "24081001": 11_400_000, // IVA descontable
      "236505": -4_000_000,
      "236705": -1_710_000,
      "236805": -1_120_000,
      "220505": -172_570_000, // proveedores: lo que se le paga
    });
    // Regenerar no cambia nada.
    const again = await purchaseEntry(scope.restaurantId);
    expect(again).toEqual(byAccount);
  });

  it("una retención mayor que su base no deja nada guardado", async () => {
    const before = await db.purchaseOrder.count({ where: { restaurantId: scope.restaurantId } });
    const res = await create({
      lines: [{ ingredientId: oilId, qtyBase: 1_000, expectedCostCents: 1_000_000, taxPct: 19 }],
      receive: { reteIvaCents: 190_001 },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "retention_exceeds_base" });
    expect(await db.purchaseOrder.count({ where: { restaurantId: scope.restaurantId } })).toBe(before);
    expect(await db.stockMovement.count({ where: { restaurantId: scope.restaurantId } })).toBe(0);
  });
});

describe("orden recibida por partes: impuesto de la factura y retenciones por entrega", () => {
  it("la primera entrega cambia IVA por consumo; cada entrega practica las suyas", async () => {
    // La orden se pidió con IVA 19 %; la factura trae impuesto al consumo.
    const created = await create({ lines: [{ ingredientId: beerId, qtyBase: 24, expectedCostCents: 24_000_000, taxPct: 19 }] });
    expect(created.status).toBe(201);
    const { order } = await created.json();
    const [item] = (await load(order.id)).items;

    // 1.ª entrega: 10 de 24, consumo 8 % = $8.000, reteICA $700.
    const first = await receive(order.id, {
      lines: [{ itemId: item!.id, qtyBase: 10, costCents: 10_000_000, taxPct: 0, incCents: 800_000 }],
      reteIcaCents: 70_000,
    });
    expect(first.status).toBe(200);
    let po = await load(order.id);
    expect(po).toMatchObject({ status: "partially_received", incCents: 1_920_000, reteIcaCents: 70_000, receptionRetentionCents: 70_000 });
    expect(po.items[0]).toMatchObject({ taxPct: 0, expectedTaxCents: null, expectedIncCents: 1_920_000 });
    expect(po.movements.map((m) => m.valueCents)).toEqual([10_800_000]);
    // Lo practicado en la entrega cuenta entero en la cuenta por pagar.
    expect(purchaseOrderTotals(po, "received")).toMatchObject({ taxCents: 0, incCents: 800_000, retentionsCents: 70_000, totalCents: 10_730_000 });

    // Con una entrega previa el impuesto ya no cambia: nada se guarda.
    const locked = await receive(order.id, {
      lines: [{ itemId: item!.id, qtyBase: 14, costCents: 14_000_000, taxPct: 19, incCents: 0 }],
    });
    expect(locked.status).toBe(400);
    expect(await locked.json()).toEqual({ error: "line_tax_locked" });
    po = await load(order.id);
    expect(po.movements).toHaveLength(1);
    expect(po.items[0]).toMatchObject({ receivedQtyBase: 10, expectedIncCents: 1_920_000 });

    // Retención mayor que la base de ESTA entrega: rechazada.
    const tooMuch = await receive(order.id, {
      lines: [{ itemId: item!.id, qtyBase: 14, costCents: 14_000_000 }],
      retefuenteCents: 14_000_001,
    });
    expect(tooMuch.status).toBe(400);
    expect(await tooMuch.json()).toEqual({ error: "retention_exceeds_base" });

    // 2.ª entrega: el resto, con su reteICA.
    const second = await receive(order.id, {
      lines: [{ itemId: item!.id, qtyBase: 14, costCents: 14_000_000 }],
      reteIcaCents: 98_000,
    });
    expect(second.status).toBe(200);
    po = await load(order.id);
    expect(po).toMatchObject({ status: "received", incCents: 1_920_000, reteIcaCents: 168_000, receptionRetentionCents: 168_000 });
    expect(po.movements.map((m) => m.valueCents)).toEqual([10_800_000, 15_120_000]);
    expect(purchaseOrderTotals(po, "received")).toMatchObject({
      subtotalCents: 24_000_000,
      taxCents: 0,
      incCents: 1_920_000,
      retentionsCents: 168_000,
      totalCents: 25_752_000,
    });

    await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: RECEIVED_AT } });
    const byAccount = await purchaseEntry(scope.restaurantId);
    expect(Object.fromEntries(byAccount)).toEqual({
      "143505": 25_920_000,
      "236805": -168_000,
      "220505": -25_752_000,
    });
  });

  it("IVA no descontable + consumo: los dos son costo y el kardex los lleva", async () => {
    await db.restaurant.update({ where: { id: scope.restaurantId }, data: { purchaseIvaDeductible: false } });
    const created = await create({
      lines: [{ ingredientId: beerId, qtyBase: 10, expectedCostCents: 1_000_000, taxPct: 19, expectedIncCents: 50_000 }],
    });
    const { order } = await created.json();
    const [item] = (await load(order.id)).items;
    const res = await receive(order.id, { lines: [{ itemId: item!.id, qtyBase: 10, costCents: 1_000_000 }] });
    expect(res.status).toBe(200);
    const po = await load(order.id);
    expect(po.movements.map((m) => m.valueCents)).toEqual([1_000_000 + 190_000 + 50_000]);
    await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: RECEIVED_AT } });
    const byAccount = await purchaseEntry(scope.restaurantId);
    expect(Object.fromEntries(byAccount)).toEqual({ "143505": 1_240_000, "220505": -1_240_000 });
  });
});

describe("foto de retenciones de compra", () => {
  const month = { desde: "2026-10-01", hasta: "2026-10-31" };
  const photos = (purchaseOrderId: string) => db.purchaseOrderRetention.findMany({ where: { purchaseOrderId } });
  async function draft() {
    const res = await create({ lines: [{ ingredientId: beerId, qtyBase: 20, expectedCostCents: 200000000, taxPct: 0 }] });
    const { order } = await res.json();
    return load(order.id);
  }
  const manual = { conceptId: null, kind: "retefuente", base: "subtotal", name: null, rateBps: null,
    baseCents: 100000000, amountCents: 2300000 };
  const delivery = (itemId: string) => ({
    lines: [{ itemId, qtyBase: 10, costCents: 100000000 }], retefuenteCents: manual.amountCents, retentionLines: [manual],
  });
  const concept = (name: string, rateBps: number, restaurantId = scope.restaurantId) => db.retentionConcept.create({
    data: { restaurantId, name, kind: "retefuente", rateBps, accountCode: "236540", active: true, base: "subtotal", thresholdUvt: 0 },
  });

  describe.each(["crear y recibir", "recibir", "confirmar factura"])("atribución · %s", route => {
    const iva = (name: string) => db.retentionConcept.create({ data: {
      restaurantId: scope.restaurantId, name, kind: "reteiva", rateBps: 1500, accountCode: "236705",
      active: true, base: "tax", thresholdUvt: 0,
    } });
    async function submit(taxes: Record<string, unknown>) {
      const lines = [{ ingredientId: beerId, qtyBase: 10, expectedCostCents: 100000000, taxPct: 19 }];
      let res: Response;
      if (route === "confirmar factura") {
        const upload = await db.purchaseInvoiceUpload.create({ data: {
          restaurantId: scope.restaurantId, fileUrl: "/uploads/prueba.pdf", status: "pending", extraction: {},
        } });
        res = await confirmInvoice(new Request("http://localhost", json({ supplierId, lines, mode: "receive", ...taxes })),
          { params: Promise.resolve({ id: upload.id }) });
      } else {
        res = await create({ lines, ...(route === "crear y recibir" && { receive: taxes }) });
      }
      expect(res.status).toBe(201);
      const { order } = await res.json();
      if (route === "recibir") {
        const po = await load(order.id);
        expect((await receive(order.id, {
          lines: [{ itemId: po.items[0]!.id, qtyBase: 10, costCents: 100000000 }], ...taxes,
        })).status).toBe(200);
      }
      return photos(order.id);
    }

    it.each(["compras, arriendo y hoteles", "arriendo y hoteles", "dos reteIVA", "manual y carga",
      "arriendo renombrado", "base distinta", "otro id aunque sólo quede una coincidencia"])(
      "no atribuye por importe · %s", async scenario => {
        const vat = scenario === "dos reteIVA";
        const freight = scenario === "manual y carga";
        const amountCents = vat ? 2850000 : freight ? 1000000 : 3500000;
        const taxes: Record<string, unknown> = vat ? { reteIvaCents: amountCents } : { retefuenteCents: amountCents };
        if (vat) {
          await iva("ReteIVA compras");
          await iva("ReteIVA servicios");
        } else if (freight) {
          // La provisión a través de la ruta identifica el 1 % como manual.
          await taxContext(new Request("http://localhost/api/operator/purchase-orders/tax-context"));
          await concept("Transporte de carga", 100);
        } else {
          if (scenario !== "arriendo y hoteles") await concept("Compras (no declarante)", 350);
          const rent = await concept("Arrendamiento de inmuebles", 350);
          if (scenario.endsWith("hoteles")) {
            await concept("Hoteles y restaurantes", 350);
          } else {
            const sent = { ...manual, conceptId: rent.id, name: rent.name, rateBps: rent.rateBps, amountCents };
            if (scenario === "base distinta") sent.baseCents--;
            else await db.retentionConcept.update({ where: { id: rent.id }, data: {
              name: "Arriendo actualizado", active: scenario === "arriendo renombrado",
            } });
            taxes.retentionLines = [sent];
          }
        }
        expect(await submit(taxes)).toMatchObject([{
          kind: vat ? "reteiva" : "retefuente", base: vat ? "tax" : "subtotal",
          baseCents: BigInt(vat ? 19000000 : 100000000), amountCents: BigInt(amountCents),
          conceptId: null, name: null, rateBps: null, ratePpm: null,
        }]);
      },
    );

    it("respeta la elección expresa entre dos conceptos de igual importe", async () => {
      await concept("Compras (no declarante)", 350);
      const rent = await concept("Arrendamiento de inmuebles", 350);
      const sent = { ...manual, conceptId: rent.id, name: rent.name, rateBps: 350, amountCents: 3500000 };
      expect(await submit({ retefuenteCents: sent.amountCents, retentionLines: [sent] }))
        .toMatchObject([{ conceptId: rent.id, name: rent.name, rateBps: 350, amountCents: BigInt(3500000) }]);
    });

    it("atribuye compras y reteIVA únicas y descarta competidores inactivos o bajo umbral", async () => {
      const purchase = await concept("Compras", 250);
      const below = await concept("Otra actividad", 250);
      await db.retentionConcept.update({ where: { id: below.id }, data: { thresholdUvt: 100 } });
      const vat = await iva("ReteIVA compras");
      const inactive = await iva("ReteIVA servicios");
      await db.retentionConcept.update({ where: { id: inactive.id }, data: { active: false } });
      const saved = await submit({ retefuenteCents: 2500000, reteIvaCents: 2850000 });
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(expect.arrayContaining([
        expect.objectContaining({ conceptId: purchase.id, rateBps: 250, baseCents: BigInt(100000000) }),
        expect.objectContaining({ conceptId: vat.id, rateBps: 1500, baseCents: BigInt(19000000) }),
      ]));
    });
  });

  it("aplica la UVT del año de Bogotá al umbral de cada entrega, no a la orden completa", async () => {
    const c = await concept("Compras", 250);
    await db.retentionConcept.update({ where: { id: c.id }, data: { thresholdUvt: 20 } });
    const po = await draft();
    const body = { ...delivery(po.items[0]!.id), retentionLines: undefined, retefuenteCents: 2500000 };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // $1.000.000 supera 20 UVT de 2025, pero no las de 2026.
      vi.setSystemTime(new Date("2026-01-01T04:59:00Z"));
      expect((await receive(po.id, body)).status).toBe(200);
      expect(await photos(po.id)).toMatchObject([{ conceptId: c.id, rateBps: 250 }]);
      vi.setSystemTime(new Date("2026-01-01T05:00:00Z"));
      expect((await receive(po.id, body)).status).toBe(200);
    } finally { vi.useRealTimers(); }
    const saved = await photos(po.id);
    expect(saved).toHaveLength(2);
    expect(saved.filter(r => r.conceptId === null)).toMatchObject([{
      rateBps: null, baseCents: BigInt(100000000), amountCents: BigInt(2500000),
    }]);
    expect((await load(po.id)).retefuenteCents).toBe(5000000);
  });

  it("una edición concurrente sin cambio de clave permite guardar la versión confirmada del concepto", async () => {
    const c = await concept("Compras", 230);
    const po = await draft();
    await db.$transaction(async other => {
      await other.retentionConcept.update({ where: { id: c.id }, data: { name: "Edición en curso" } });
      const res = await receive(po.id, { ...delivery(po.items[0]!.id), retentionLines: undefined });
      expect(res.status).toBe(200);
    });
    expect(await photos(po.id)).toMatchObject([{ conceptId: c.id, name: "Compras", rateBps: 230 }]);
  });

  it("Sugerir en factura → confirmar después de otra recepción: conserva cada concepto y deja intacta la OC anterior", async () => {
    const restaurantId = scope.restaurantId;
    await activateConcepts(restaurantId);
    const first = await draft();
    const body = delivery(first.items[0]!.id);
    expect((await receive(first.id, { ...body, lines: [{ ...body.lines[0]!, qtyBase: 20 }] })).status).toBe(200);
    const before = await photos(first.id);
    const services = await concept("Servicios complementarios", 400);
    const result = await previewRetentions(new Request("http://localhost", json({ subtotalCents: 100000000, taxCents: 19000000 })));
    expect(result.status).toBe(200);
    const { retentionLines, retefuenteCents, reteIvaCents, reteIcaCents } = await result.json();
    expect(retentionLines).toHaveLength(4);
    expect(retefuenteCents).toBe(6500000);
    const upload = await db.purchaseInvoiceUpload.create({ data: {
      restaurantId, fileUrl: "/uploads/sintetica.pdf", status: "pending", extraction: {},
    } });
    const res = await confirmInvoice(new Request("http://localhost", json({
      supplierId, supplierInvoiceNumber: "SV-981", mode: "receive",
      lines: [{ ingredientId: oilId, qtyBase: 20000, expectedCostCents: 100000000, taxPct: 19 }],
      retentionLines, retefuenteCents, reteIvaCents, reteIcaCents,
    })), { params: Promise.resolve({ id: upload.id }) });
    expect(res.status).toBe(201);
    const { order } = await res.json();
    expect(order.id).not.toBe(first.id);
    expect(await photos(first.id)).toEqual(before);
    const saved = await photos(order.id);
    expect(saved).toHaveLength(4);
    expect(saved).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: services.name, accountCode: "236540", amountCents: BigInt(4000000) }),
      expect.objectContaining({ kind: "reteiva", baseCents: BigInt(19000000), amountCents: BigInt(2850000) }),
    ]));
    await db.purchaseOrder.update({ where: { id: order.id }, data: { receivedAt: RECEIVED_AT } });
    await purchaseEntry(restaurantId);
    const { practiced } = await loadTaxesDetailReport(restaurantId, month, true);
    const rows = practiced.retefuente.rows.filter(r => r.document === "SV-981");
    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.valorCents).sort()).toEqual([2500000, 4000000]);
    expect(rows.every(r => r.accountCode === "236505" && !r.calculated)).toBe(true);
  });

  it("una línea por entrega y concepto, aun al cambiar de mes, editar el valor o borrar el concepto", async () => {
    const po = await draft();
    const itemId = po.items[0]!.id;
    const a = await concept("Compras de alimentos", 250);
    const b = await concept("Otra compra", 350);
    const first = { ...manual, conceptId: a.id, name: a.name, rateBps: a.rateBps };
    const second = { ...manual, conceptId: b.id, name: b.name, rateBps: b.rateBps, amountCents: 3500000 };
    const post = (row: typeof first) => receive(po.id, { ...delivery(itemId), retentionLines: [row], retefuenteCents: row.amountCents });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-30T18:00:00Z"));
      expect((await post(first)).status).toBe(200);
      expect((await load(po.id)).receivedAt).toBeNull();
      expect((await photos(po.id))).toMatchObject([{ name: a.name, amountCents: BigInt(2300000), rateBps: 250 }]);
      vi.setSystemTime(RECEIVED_AT);
      expect((await post(second)).status).toBe(200);
    } finally { vi.useRealTimers(); }
    await db.retentionConcept.update({ where: { id: a.id }, data: { name: "Nuevo", rateBps: 100 } });
    await db.retentionConcept.delete({ where: { id: b.id } });
    expect(await photos(po.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: b.name, conceptId: null, amountCents: BigInt(3500000) }),
    ]));
    expect(await load(po.id)).toMatchObject({ retefuenteCents: 5800000, receptionRetentionCents: 5800000 });
    await purchaseEntry(scope.restaurantId);
    const report = () => loadTaxesDetailReport(scope.restaurantId, month, true);
    const section = (await report()).practiced.retefuente;
    expect(section.rows).toHaveLength(2);
    expect(section.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ conceptName: a.name, rate: 0.025, calculated: false, adjusted: true, valorCents: 2300000 }),
      expect.objectContaining({ conceptName: b.name, rate: 0.035, calculated: false, valorCents: 3500000 }),
    ]));
    expect(section.docCents).toBe(section.bookCents);
    expect((await loadTaxesDetailReport(scope.restaurantId, { desde: "2026-09-01", hasta: "2026-09-30" }, true))
      .practiced.retefuente.rows).toHaveLength(0);
    await db.purchaseOrderRetention.updateMany({ where: { purchaseOrderId: po.id }, data: { amountCents: { increment: 1 } } });
    expect((await report()).practiced.retefuente.rows).toMatchObject([
      { calculated: true, conceptName: null, baseCents: 200000000, valorCents: 5800000 },
    ]);
  });

  it("no duplica la última recepción aunque dos operadores la envíen a la vez", async () => {
    const po = await draft();
    const body = delivery(po.items[0]!.id);
    expect((await receive(po.id, body)).status).toBe(200);
    const results = await Promise.all([receive(po.id, body), receive(po.id, body)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await load(po.id)).retefuenteCents).toBe(4600000);
    expect(await photos(po.id)).toMatchObject([{ name: null, rateBps: null }, { name: null, rateBps: null }]);
  });

  it.each(["sin líneas", "suma distinta", "base distinta", "entrega anterior sin detalle"])(
    "conserva sólo entregas completas y no reconstruye el pasado · %s", async (reason) => {
      const po = await draft();
      const body = delivery(po.items[0]!.id);
      const legacy = { ...body, retentionLines: undefined };
      const old = reason === "entrega anterior sin detalle";
      expect((await receive(po.id, old ? legacy : body)).status).toBe(200);
      if (old) await db.purchaseOrderRetention.deleteMany({ where: { purchaseOrderId: po.id } });
      const next = reason === "sin líneas" ? legacy : reason === "suma distinta" ? { ...body, retefuenteCents: 2300001 }
        : reason === "base distinta" ? { ...body, retentionLines: [{ ...manual, baseCents: 99000000 }] } : body;
      expect((await receive(po.id, next)).status).toBe(200);
      const saved = await photos(po.id);
      expect(saved).toHaveLength(old ? 0 : 2);
      expect(saved.every(r => !r.conceptId && r.baseCents === BigInt(manual.baseCents))).toBe(true);
      expect(saved.reduce((sum, r) => sum + Number(r.amountCents), 0)).toBe(old ? 0 : 2300000 + next.retefuenteCents);
      expect((await load(po.id)).retefuenteCents).toBe(2300000 + next.retefuenteCents);
    },
  );

  it("sustituye toda la foto al reemplazar la cabecera y la retira si se quitan las retenciones", async () => {
    // Ningún PATCH actual edita las retenciones. Ejercitar el modo de
    // reemplazo que usa la confirmación, con una cabecera ya existente.
    const po = await draft();
    const replace = async (amountCents: number) => db.$transaction(async tx => {
      const totals = { retefuenteCents: amountCents, reteIcaCents: 0, reteIvaCents: 0 };
      await tx.purchaseOrder.update({ where: { id: po.id }, data: totals });
      await savePurchaseRetentions(tx, {
        restaurantId: scope.restaurantId, purchaseOrderId: po.id, totals, doc: { baseCents: 200000000, ivaCents: 0 },
        lines: amountCents ? [{ ...manual, kind: "retefuente", base: "subtotal", baseCents: 200000000, amountCents }] : [],
      });
    });
    await replace(5000000);
    await replace(4500000);
    expect(await photos(po.id)).toMatchObject([{ amountCents: BigInt(4500000) }]);
    await replace(0);
    expect(await photos(po.id)).toEqual([]);
  });

  it("recibe sin foto si el concepto pertenece a otro comercio", async () => {
    const po = await draft();
    const other = await db.restaurant.create({ data: { name: "Otro", slug: randomUUID() } });
    tenants.push(other.id);
    const foreign = await concept("Compras", 230, other.id);
    const res = await receive(po.id, { ...delivery(po.items[0]!.id), retentionLines: [
      { ...manual, name: foreign.name, rateBps: 230, conceptId: foreign.id },
    ] });
    expect(res.status).toBe(200);
    expect(await load(po.id)).toMatchObject({ status: "partially_received", movements: [{ qtyBase: 10 }], retefuenteCents: 2300000 });
    expect(await photos(po.id)).toHaveLength(0);
  });

  it("crear y recibir sigue funcionando si el concepto desapareció con la pantalla abierta", async () => {
    const c = await concept("Compras", 230);
    await db.retentionConcept.delete({ where: { id: c.id } });
    const warn = vi.spyOn(console, "warn");
    const res = await create({
      lines: [{ ingredientId: beerId, qtyBase: 10, expectedCostCents: manual.baseCents, taxPct: 0 }],
      receive: { retefuenteCents: manual.amountCents, retentionLines: [
        { ...manual, conceptId: c.id, name: c.name, rateBps: c.rateBps },
      ] },
    });
    expect(res.status).toBe(201);
    const { order } = await res.json();
    expect(await photos(order.id)).toEqual([]);
    expect(await load(order.id)).toMatchObject({ status: "received", retefuenteCents: manual.amountCents });
    expect(warn).toHaveBeenCalledWith("purchase_snapshot_skipped", {
      restaurantId: scope.restaurantId, purchaseOrderId: order.id, reason: "concept_unavailable",
    });
  });

  it("la baja concurrente espera al guardado y sólo desvincula el concepto al terminar", async () => {
    const po = await draft();
    const c = await concept("Compras", 230);
    // Iniciar DELETE en otra conexión justo entre la lectura y el INSERT.
    // Sin FOR KEY SHARE el borrado termina y createMany falla con P2003.
    let deletion: Promise<unknown> | undefined;
    let blocked = false;
    const client = db.$extends({ query: { purchaseOrderRetention: {
      async createMany({ args, query }) {
        let finished = false;
        let pid = 0;
        deletion = db.$transaction(async other => {
          const [session] = await other.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          pid = session!.pid;
          await other.retentionConcept.delete({ where: { id: c.id } });
        }).finally(() => { finished = true; });
        const until = Date.now() + 2500;
        while (!finished && Date.now() < until) {
          if (pid) {
            const [wait] = await db.$queryRaw<{ blocked: boolean }[]>
              `SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked`;
            if (wait?.blocked) { blocked = true; break; }
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return query(args);
      },
    } } });
    try {
      // La extensión sólo intercepta createMany, no cambia el contrato de la transacción.
      const result = await client.$transaction(tx => receivePurchaseOrder(tx as unknown as Prisma.TransactionClient, {
        restaurantId: scope.restaurantId, purchaseOrderId: po.id,
        lines: [{ itemId: po.items[0]!.id, qtyBase: 20, costCents: manual.baseCents }],
        retentions: { retefuenteCents: manual.amountCents, reteIvaCents: 0, reteIcaCents: 0 },
        retentionLines: [{ ...manual, kind: "retefuente", base: "subtotal", conceptId: c.id, name: c.name, rateBps: c.rateBps }],
      }));
      expect(result.complete).toBe(true);
    } finally { await deletion; }
    expect(blocked).toBe(true);
    expect(await photos(po.id)).toMatchObject([{ name: c.name, conceptId: null, rateBps: 230 }]);
  });

  it("si la baja posee el bloqueo primero, completa la última entrega sin foto parcial", async () => {
    const po = await draft();
    const c = await concept("Compras", 230);
    const body = delivery(po.items[0]!.id);
    expect((await receive(po.id, body)).status).toBe(200);
    expect(await photos(po.id)).toHaveLength(1);
    const warn = vi.spyOn(console, "warn");
    await db.$transaction(async other => {
      await other.retentionConcept.delete({ where: { id: c.id } });
      const res = await receive(po.id, { ...body, retentionLines: [
        { ...manual, conceptId: c.id, name: c.name, rateBps: 230 },
      ] });
      expect(res.status).toBe(200);
    });
    expect(await load(po.id)).toMatchObject({ status: "received", retefuenteCents: 4600000 });
    expect(await photos(po.id)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith("purchase_snapshot_skipped", {
      restaurantId: scope.restaurantId, purchaseOrderId: po.id, reason: "55P03",
    });
  });

  it("la baja que está desvinculando la foto anterior tampoco bloquea el inventario", async () => {
    const po = await draft();
    const c = await concept("Compras", 230);
    const body = { ...delivery(po.items[0]!.id), retentionLines: [
      { ...manual, conceptId: c.id, name: c.name, rateBps: c.rateBps },
    ] };
    expect((await receive(po.id, body)).status).toBe(200);
    await db.$transaction(async other => {
      await other.retentionConcept.delete({ where: { id: c.id } });
      expect((await receive(po.id, body)).status).toBe(200);
    });
    expect(await load(po.id)).toMatchObject({ status: "received", retefuenteCents: 4600000 });
    await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: RECEIVED_AT } });
    await purchaseEntry(scope.restaurantId);
    const report = await loadTaxesDetailReport(scope.restaurantId, month, true);
    expect(report.practiced.retefuente.rows).toMatchObject([{
      conceptName: null, calculated: true, valorCents: 4600000, baseCents: 200000000,
    }]);
  });

  it.each([undefined, null, [null], [{ ...manual, amountCents: -1 }], [{ ...manual, amountCents: 0.5 }]])(
    "cliente anterior o detalle ilegible %j: no bloquea y calcula con el catálogo propio", async retentionLines => {
      const c = await concept("Compras", 230);
      const po = await draft();
      expect((await receive(po.id, { ...delivery(po.items[0]!.id), retentionLines })).status).toBe(200);
      expect(await photos(po.id)).toMatchObject([{ conceptId: c.id, rateBps: 230, amountCents: BigInt(2300000) }]);
    },
  );

  it.each([
    { name: "Nombre ajeno" }, { rateBps: 333 }, { kind: "reteica" }, { base: "tax", baseCents: 0 },
  ])("descarta la identidad manipulada %j y conserva el importe de la cabecera", async change => {
    const c = await concept("Compras", 250);
    const po = await draft();
    const kind = "kind" in change ? "reteica" : "retefuente";
    const res = await receive(po.id, {
      ...delivery(po.items[0]!.id),
      ...(kind === "reteica" && { retefuenteCents: 0, reteIcaCents: manual.amountCents }),
      retentionLines: [{ ...manual, conceptId: c.id, name: c.name, rateBps: c.rateBps, ...change }],
    });
    expect(res.status).toBe(200);
    expect(await photos(po.id)).toMatchObject([{
      kind, name: null, rateBps: null, conceptId: null, base: "subtotal", baseCents: BigInt(manual.baseCents),
      amountCents: BigInt(manual.amountCents),
    }]);
  });

  it.each([{ name: "Inventado" }, { rateBps: 999 }])("una línea libre con identidad %j no sustituye la sugerencia exacta", async change => {
    const c = await concept("Compras", 230);
    const po = await draft();
    expect((await receive(po.id, { ...delivery(po.items[0]!.id), retentionLines: [{ ...manual, ...change }] })).status).toBe(200);
    expect(await photos(po.id)).toMatchObject([{ conceptId: c.id, rateBps: c.rateBps, name: c.name }]);
  });

  it("crear y recibir sin líneas respeta umbral, manual y desactivados", async () => {
    await activateConcepts(scope.restaurantId);
    const send = async (base: number, retefuenteCents: number) => {
      const res = await create({
        lines: [{ ingredientId: beerId, qtyBase: 10, expectedCostCents: base, taxPct: 0 }],
        receive: { retefuenteCents },
      });
      expect(res.status).toBe(201);
      return photos((await res.json()).order.id);
    };
    expect(await send(1000000, 25000)).toMatchObject([{ conceptId: null }]);
    expect(await send(200000000, 5000000)).toMatchObject([{ rateBps: 250 }]);
    await db.retentionConcept.updateMany({ where: { restaurantId: scope.restaurantId, rateBps: 250 }, data: { active: false } });
    expect(await send(200000000, 5000000)).toMatchObject([{ conceptId: null }]);
    expect(await send(200000000, 2000000)).toMatchObject([{ conceptId: null }]);
  });

  it("conserva 4,14 por mil y una base mayor a INT4 en el detalle", async () => {
    const c = await db.retentionConcept.create({ data: { restaurantId: scope.restaurantId, name: "Bogotá 4,14",
      kind: "reteica", rateBps: 41, ratePpm: 4140, base: "subtotal", thresholdUvt: 0, accountCode: "236805", active: true } });
    const res = await create({
      lines: [beerId, oilId].map(ingredientId => ({ ingredientId, qtyBase: 20000, expectedCostCents: 1500000000, taxPct: 0 })),
      receive: { reteIcaCents: 12420000, retentionLines: [
        { ...manual, name: c.name, conceptId: c.id, kind: c.kind, baseCents: 3000000000, rateBps: 41.4, amountCents: 12420000 },
      ] },
    });
    expect(res.status).toBe(201);
    const { order } = await res.json();
    expect(await photos(order.id)).toMatchObject([{ ratePpm: 4140, rateBps: 41, baseCents: BigInt(3000000000) }]);
    await db.purchaseOrder.update({ where: { id: order.id }, data: { receivedAt: RECEIVED_AT } });
    await purchaseEntry(scope.restaurantId);
    const { practiced } = await loadTaxesDetailReport(scope.restaurantId, month, true);
    expect(practiced.reteica.rows).toMatchObject([{ baseCents: 3000000000, valorCents: 12420000, calculated: false }]);
    expect(practiced.reteica.rows[0]!.rate).toBeCloseTo(0.00414, 10);
  });
});
