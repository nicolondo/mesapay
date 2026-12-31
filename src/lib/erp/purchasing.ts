import { Prisma, type PurchaseOrderStatus, type RetentionConcept } from "@prisma/client";
import { z } from "zod";
import { ENGINE } from "./engineCodes";
import { readCents } from "./ledgerCents";
import { conceptRateBps, UVT_DEFAULT_CENTS } from "./retencionesCore";
import { manualRetentionId } from "./manualRetention";
import { uvtDelAno } from "./exogena/normativa";
import { lockStock } from "@/lib/orderLock";
import { applyStockMovement } from "@/lib/erp/stock";
import { normalizeTaxPct, PURCHASE_LINE_AMOUNTS_SELECT, purchaseLineAmounts, purchaseOrderTotals, receivedPurchaseLineAmounts } from "@/lib/erp/purchaseTax";
import { resolveOrderDiscounts } from "@/lib/erp/purchaseDiscount";
import { lineTaxEditable, PURCHASE_MAX_CENTS, receptionLineTax } from "@/lib/erp/purchaseLineTax";
import { NO_LINE_TAX, resolveLineTaxDefault } from "@/lib/erp/purchaseLineTaxDefault";
import { lineTaxSourcesFor } from "@/lib/erp/ingredientPurchaseTaxHistory";
import {
  purchaseRetentionError,
  matchesPurchaseRetentions,
  PURCHASE_RETENTION_KINDS,
  resolvePurchaseRetentionLines,
  type PurchaseRetentionInput,
  type RetentionDoc,
  retentionTotalCents,
  type PurchaseRetentionTotals,
} from "@/lib/erp/purchaseRetentions";

// Lógica central de compras (ERP Fase A2).
//
// createPurchaseOrder / receivePurchaseOrder corren SIEMPRE dentro de una
// transacción. La recepción usa applyStockMovement (el único camino de
// escritura de inventario de A1): stock + costo promedio se actualizan en
// la misma tx, y el libro (StockMovement.purchaseOrderId) ES el registro
// de recepción — sin modelo aparte.

export class PurchasingError extends Error {
  constructor(
    public code:
      | "supplier_not_found"
      // Confirmación de factura: el nombre nuevo choca con uno archivado o
      // con un insumo existente de otra medida (los nombres son únicos).
      | "supplier_archived"
      | "ingredient_archived"
      | "ingredient_name_taken"
      | "ingredient_not_found"
      | "supplier_item_mismatch"
      | "no_lines"
      | "not_pending"
      | "line_invalid"
      | "po_not_found"
      | "wrong_status"
      | "nothing_to_receive"
      // Retenciones de la factura (recepción): una supera su base / entre
      // todas superan el total de la entrega.
      | "retention_exceeds_base"
      | "retention_exceeds_total"
      // El impuesto de una línea ya se fijó con su primera entrega.
      | "line_tax_locked"
      // Factura importada: lo que queda por pagar no es el Total impreso y
      // el operador no confirmó la diferencia.
      | "totals_unconfirmed",
  ) {
    super(code);
  }
}

// ── Creación ────────────────────────────────────────────────────────────────

export type CreatePoLine = {
  ingredientId: string;
  /** Presentación de la lista de precios (opcional). */
  supplierItemId?: string | null;
  /** # de presentaciones (requerido si hay supplierItemId). */
  presentations?: number | null;
  /** Cantidad en unidad base (requerida si NO hay presentación). */
  qtyBase?: number | null;
  /**
   * Costo NETO (sin IVA) de LISTA de la línea, en centavos — lo que digita el
   * operador ANTES de descuentos. Lo que se persiste en expectedCostCents es
   * este valor ya descontado.
   */
  expectedCostCents: number;
  /**
   * IVA % de la línea (0/5/19 CO, 0/8/16 MX). Ausente = 0, como siempre.
   *
   * Resolver la ausencia por nuestra cuenta rompía a los llamadores que
   * cuentan la omisión como 0 para validar un total y después guardan: una
   * factura de 100.000 quedaba recibida por 119.000. El valor por defecto
   * ahora se PIDE con `taxDefault`.
   */
  taxPct?: number | null;
  /**
   * «Resuelve tú el impuesto de esta línea» — OPT-IN explícito.
   *
   * Solo lo usan los puntos de entrada que crean líneas nuevas SIN que el
   * operador haya visto un impuesto (hoy: la orden sugerida por proveedor).
   * Se aplica la regla única `resolveLineTaxDefault`: ficha del insumo >
   * última compra recibida a ESE proveedor > última recibida con cualquiera
   * > sin impuesto. Un `taxPct` explícito —incluido 0— siempre manda.
   *
   * NUNCA en la confirmación de una factura: allí las cifras son las del
   * documento y el total ya se contrastó con ellas.
   */
  taxDefault?: boolean;
  /** IVA documental total después de descuentos; null conserva taxPct. */
  expectedTaxCents?: number | null;
  /** Consumo fijo total de la línea, no por unidad. */
  expectedIncCents?: number;
  /** Descuento propio de la línea: % o valor fijo (el % manda). */
  discountPct?: number | null;
  discountCents?: number | null;
};

export async function createPurchaseOrder(
  tx: Prisma.TransactionClient,
  args: {
    restaurantId: string;
    supplierId: string;
    lines: CreatePoLine[];
    /** Descuento del pie, sobre el total ya descontado por línea. */
    discountPct?: number | null;
    discountCents?: number | null;
    notes?: string | null;
    expectedAt?: Date | null;
    createdById?: string | null;
  },
) {
  const { restaurantId, supplierId, lines } = args;
  if (!lines.length) throw new PurchasingError("no_lines");

  // A merge may retire either the ingredient or its supplier listing.
  await lockStock(tx, restaurantId);
  const supplier = await tx.supplier.findUnique({
    where: { id: supplierId },
    select: { restaurantId: true, active: true },
  });
  if (!supplier || supplier.restaurantId !== restaurantId || !supplier.active) {
    throw new PurchasingError("supplier_not_found");
  }

  // Resolver y validar cada línea → qtyOrderedBase.
  const resolved: Array<{
    ingredientId: string;
    supplierItemId: string | null;
    presentations: number | null;
    qtyOrderedBase: number;
    /** Neto de lista digitado (antes de descuentos). */
    listCostCents: number;
    discountPct: number | null;
    discountCents: number | null;
    taxPct: number;
    expectedTaxCents: number | null;
    expectedIncCents: number;
  }> = [];

  // Impuesto de las líneas que PIDEN el valor por defecto (`taxDefault`) y
  // no traen uno explícito. UNA sola consulta —una sola instantánea— con
  // los tres niveles de la regla para todos esos insumos a la vez.
  const needDefault = lines.filter((l) => l.taxDefault === true && l.taxPct == null).map((l) => l.ingredientId);
  const taxSources = await lineTaxSourcesFor(tx, restaurantId, supplierId, needDefault);
  /** El impuesto con el que nace la línea, por la regla única. */
  const defaultTaxFor = (ingredientId: string): number => {
    const sources = taxSources.get(ingredientId);
    return (sources ? resolveLineTaxDefault(sources).choice : NO_LINE_TAX).ivaPct;
  };

  for (const line of lines) {
    if (
      !Number.isInteger(line.expectedCostCents) ||
      line.expectedCostCents < 0 ||
      line.expectedCostCents > 2_000_000_000
    ) {
      throw new PurchasingError("line_invalid");
    }
    for (const cents of [line.expectedTaxCents, line.expectedIncCents]) {
      if (cents != null && (!Number.isInteger(cents) || cents < 0 || cents > 2_000_000_000)) {
        throw new PurchasingError("line_invalid");
      }
    }
    const ingredient = await tx.ingredient.findUnique({
      where: { id: line.ingredientId },
      select: { restaurantId: true, active: true },
    });
    if (
      !ingredient ||
      ingredient.restaurantId !== restaurantId ||
      !ingredient.active
    ) {
      throw new PurchasingError("ingredient_not_found");
    }

    if (line.supplierItemId) {
      // Línea desde la lista de precios: qtyBase = n × contenido.
      const si = await tx.supplierIngredient.findUnique({
        where: { id: line.supplierItemId },
        select: { supplierId: true, ingredientId: true, contentQty: true },
      });
      if (
        !si ||
        si.supplierId !== supplierId ||
        si.ingredientId !== line.ingredientId
      ) {
        throw new PurchasingError("supplier_item_mismatch");
      }
      const n = line.presentations ?? 0;
      if (!Number.isInteger(n) || n < 1 || n > 100_000) {
        throw new PurchasingError("line_invalid");
      }
      resolved.push({
        ingredientId: line.ingredientId,
        supplierItemId: line.supplierItemId,
        presentations: n,
        qtyOrderedBase: n * si.contentQty,
        listCostCents: line.expectedCostCents,
        discountPct: line.discountPct ?? null,
        discountCents: line.discountCents ?? null,
        taxPct: line.taxDefault === true && line.taxPct == null
          ? defaultTaxFor(line.ingredientId)
          : normalizeTaxPct(line.taxPct ?? 0),
        expectedTaxCents: line.expectedTaxCents ?? null,
        expectedIncCents: line.expectedIncCents ?? 0,
      });
    } else {
      const q = line.qtyBase ?? 0;
      if (!Number.isInteger(q) || q < 1 || q > 2_000_000_000) {
        throw new PurchasingError("line_invalid");
      }
      resolved.push({
        ingredientId: line.ingredientId,
        supplierItemId: null,
        presentations: null,
        qtyOrderedBase: q,
        listCostCents: line.expectedCostCents,
        discountPct: line.discountPct ?? null,
        discountCents: line.discountCents ?? null,
        taxPct: line.taxDefault === true && line.taxPct == null
          ? defaultTaxFor(line.ingredientId)
          : normalizeTaxPct(line.taxPct ?? 0),
        expectedTaxCents: line.expectedTaxCents ?? null,
        expectedIncCents: line.expectedIncCents ?? 0,
      });
    }
  }

  // Consecutivo por comercio (max+1 dentro de la tx — spec D7).
  const last = await tx.purchaseOrder.findFirst({
    where: { restaurantId },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  const number = (last?.number ?? 0) + 1;

  // Descuentos: primero el de cada línea, después el del pie prorrateado
  // sobre lo que quedó. expectedCostCents queda ya descontado — de ahí
  // cuelgan IVA, costo de inventario y CxP sin tratamiento especial.
  const applied = resolveOrderDiscounts(
    resolved.map((r) => ({
      listCents: r.listCostCents,
      discount: { pct: r.discountPct, cents: r.discountCents },
    })),
    { pct: args.discountPct, cents: args.discountCents },
  );

  for (let i = 0; i < resolved.length; i += 1) {
    const line = resolved[i];
    const net = applied.lines[i].netCents;
    if ((net === 0 && (line.expectedTaxCents ?? 0) > 0)
      || purchaseLineAmounts({ ...line, expectedCostCents: net }).totalCents > 2_000_000_000) {
      throw new PurchasingError("line_invalid");
    }
  }
  const allocatedIncCents = resolved.reduce((sum, line) => sum + line.expectedIncCents, 0);
  if (allocatedIncCents > 2_000_000_000) throw new PurchasingError("line_invalid");

  return tx.purchaseOrder.create({
    data: {
      restaurantId,
      supplierId,
      number,
      notes: args.notes || null,
      expectedAt: args.expectedAt ?? null,
      createdById: args.createdById ?? null,
      discountPct: args.discountPct ?? null,
      discountCents: applied.subtotalCents - applied.netCents,
      incCents: allocatedIncCents,
      items: {
        create: resolved.map((r, i) => {
          const a = applied.lines[i]!;
          return {
            ingredientId: r.ingredientId,
            supplierItemId: r.supplierItemId,
            presentations: r.presentations,
            qtyOrderedBase: r.qtyOrderedBase,
            taxPct: r.taxPct,
            expectedTaxCents: r.expectedTaxCents,
            expectedIncCents: r.expectedIncCents,
            expectedCostCents: a.netCents,
            listCostCents: a.listCents,
            discountPct: r.discountPct,
            discountCents: a.lineDiscountCents,
            orderDiscountCents: a.orderDiscountCents,
          };
        }),
      },
    },
    include: {
      items: {
        include: {
          ingredient: { select: { id: true, name: true, measureKind: true } },
          supplierItem: {
            select: { id: true, presentationLabel: true, contentQty: true },
          },
        },
      },
      supplier: { select: { id: true, name: true, phone: true, paymentTermsDays: true } },
    },
  });
}

// ── Recepción ───────────────────────────────────────────────────────────────

const RECEIVABLE: PurchaseOrderStatus[] = [
  "draft",
  "sent",
  "partially_received",
];

export type ReceiveLine = {
  itemId: string;
  /** Cantidad recibida en unidad base (> 0). */
  qtyBase: number;
  /** Costo REAL total de lo recibido en esta línea, en centavos. */
  costCents: number;
  /**
   * Impuesto de la línea según la factura, si cambia el de la orden: tarifa
   * de IVA y consumo de ESTA entrega (centavos). Solo en una línea sin nada
   * recibido — después el impuesto queda fijo (las recepciones parciales se
   * reparten con el mismo impuesto documental). Ausente = el de la orden.
   */
  taxPct?: number | null;
  incCents?: number | null;
};

const retentionLineSchema = z.object({
  conceptId: z.string().min(1).nullable(),
  kind: z.enum(PURCHASE_RETENTION_KINDS),
  name: z.string().nullable(),
  rateBps: z.number().nonnegative().nullable(),
  base: z.enum(["subtotal", "tax"]),
  baseCents: z.number().int().nonnegative(),
  amountCents: z.number().int().nonnegative(),
});

// El desglose es opcional, incluso en clientes que envían datos mal
// formados. La validación obligatoria de los totales queda en cada ruta.
export const retentionLinesSchema = z.array(retentionLineSchema.nullable().catch(null))
  .max(200).catch([]).transform(rows => rows.filter(row => row !== null)).optional();

/** Mismo año de Bogotá y fallback contable para sugerir en pantalla y al guardar. */
export function purchaseUvtCents(configured = UVT_DEFAULT_CENTS, now = new Date()) {
  const year = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota", year: "numeric" }).format(now));
  return uvtDelAno(year, Math.round(configured / 100)) * 100;
}

const EMPTY_RETENTIONS: PurchaseRetentionTotals = { retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0 };

/**
 * Bajo el candado de la OC, después de escribir la cabecera en la misma tx.
 * Una factura sustituye el detalle. Una entrega sólo añade sus líneas si
 * también está íntegra la foto anterior. Nunca reconstruir entregas pasadas
 * con el catálogo actual, ni repartir un total a mano entre conceptos.
 */
type PurchaseSnapshot = {
  restaurantId: string;
  purchaseOrderId: string;
  previous?: PurchaseRetentionTotals;
  totals: PurchaseRetentionTotals;
  doc: Pick<RetentionDoc, "baseCents" | "ivaCents">;
  lines?: PurchaseRetentionInput[];
};

export async function savePurchaseRetentions(tx: Prisma.TransactionClient, args: PurchaseSnapshot) {
  // Una incidencia en la foto tampoco debe abortar en PostgreSQL la
  // confirmación, el inventario ni la cabecera ya escrita en esta tx.
  await tx.$executeRaw`SAVEPOINT purchase_snapshot`;
  try {
    await writePurchaseSnapshot(tx, args);
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT purchase_snapshot`;
    // La cabecera ya incluye la entrega. Descartar cualquier fragmento
    // previo sin arriesgar la operación si la tabla tampoco está disponible.
    try {
      // El SET NULL de una baja concurrente también puede estar usando
      // una fila de la entrega anterior. No esperar por ella. Si no se
      // puede retirar, el informe igualmente rechaza la suma incompleta.
      await tx.$queryRaw`SELECT "id" FROM "PurchaseOrderRetention"
        WHERE "restaurantId" = ${args.restaurantId} AND "purchaseOrderId" = ${args.purchaseOrderId}
        FOR UPDATE NOWAIT`;
      await tx.purchaseOrderRetention.deleteMany({ where: {
        restaurantId: args.restaurantId, purchaseOrderId: args.purchaseOrderId,
      } });
    } catch {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT purchase_snapshot`;
    }
    // P2010 encapsula el SQLSTATE. Nunca registrar el SQL, el mensaje
    // ni los datos de las líneas, que pueden contener datos del comercio.
    const known = error instanceof Prisma.PrismaClientKnownRequestError ? error : null;
    const state = known?.meta?.code;
    const reason = typeof state === "string" && /^[0-9A-Z]{5}$/.test(state) ? state : known?.code ?? "snapshot_error";
    console.warn("purchase_snapshot_skipped", {
      restaurantId: args.restaurantId, purchaseOrderId: args.purchaseOrderId, reason,
    });
  }
  await tx.$executeRaw`RELEASE SAVEPOINT purchase_snapshot`;
}

async function writePurchaseSnapshot(tx: Prisma.TransactionClient, args: PurchaseSnapshot) {
  const { restaurantId, purchaseOrderId, totals, doc, previous, lines = [] } = args;
  const where = { restaurantId, purchaseOrderId };
  if (previous) {
    const prior = await readCents(tx.purchaseOrderRetention.findMany({
      where, select: { kind: true, amountCents: true },
    }));
    if (!matchesPurchaseRetentions(previous, prior)) {
      await tx.purchaseOrderRetention.deleteMany({ where });
      return;
    }
  } else {
    await tx.purchaseOrderRetention.deleteMany({ where });
  }
  if (!retentionTotalCents(totals)) return;

  // Leer y proteger la clave en una misma sentencia. Si la baja ya
  // tiene el candado, NOWAIT permite omitir la foto sin frenar la compra.
  const ids = lines.flatMap(l => l.conceptId ? [l.conceptId] : []);
  const catalog = await tx.$queryRaw<RetentionConcept[]>`
    SELECT * FROM "RetentionConcept"
    WHERE "restaurantId" = ${restaurantId} AND ("active" OR "id" = ANY(${ids}::text[]))
    ORDER BY "kind", "name" FOR KEY SHARE NOWAIT`;
  const concepts = new Map(catalog.map(c => [c.id, c]));
  const manualId = await manualRetentionId(restaurantId, tx);
  const config = await tx.accountingConfig.findUnique({ where: { restaurantId }, select: { uvtCents: true } });
  const incoming = resolvePurchaseRetentionLines(totals, doc, lines,
    catalog.map(c => ({ ...c, manualOnly: c.id === manualId, rateBps: conceptRateBps(c) })),
    purchaseUvtCents(config?.uvtCents), !previous);
  if (!matchesPurchaseRetentions(totals, incoming)) {
    const reason = ids.some(id => !concepts.has(id)) ? "concept_unavailable" : "totals_mismatch";
    console.warn("purchase_snapshot_skipped", { ...where, reason });
    if (previous) await tx.purchaseOrderRetention.deleteMany({ where });
    return;
  }
  // Guardar la cuenta del concepto como dato histórico. Si no hubo
  // concepto, sólo consta la cuenta que usa el motor por tipo.
  const accounts = { retefuente: ENGINE.RETEFUENTE, reteiva: ENGINE.RETEIVA, reteica: ENGINE.RETEICA };
  if (incoming.length) await tx.purchaseOrderRetention.createMany({
    data: incoming.map(l => {
      const c = l.conceptId ? concepts.get(l.conceptId) : null;
      return {
        ...where, kind: l.kind, conceptId: c?.id, name: c?.name, rateBps: c?.rateBps, ratePpm: c?.ratePpm,
        base: l.base, baseCents: l.baseCents, amountCents: l.amountCents, accountCode: c?.accountCode ?? accounts[l.kind],
      };
    }),
  });
}

/**
 * Recepción (total o parcial) de una OC. Por cada línea: purchase_in vía
 * applyStockMovement (actualiza stock + promedio), acumula en la línea,
 * actualiza el precio del proveedor + historial cuando la línea viene de
 * la lista de precios, y recalcula el estado. Sobre-recepción permitida.
 */
export async function receivePurchaseOrder(
  tx: Prisma.TransactionClient,
  args: {
    restaurantId: string;
    purchaseOrderId: string;
    lines: ReceiveLine[];
    /** ¿IVA descontable? Decide si el inventario se valora al neto o al bruto. */
    ivaDeductible?: boolean;
    /**
     * Retenciones que el comercio practica sobre la factura de ESTA entrega.
     * Se validan contra lo recibido (ver purchaseRetentions.ts) y se SUMAN a
     * las de la compra.
     */
    retentions?: PurchaseRetentionTotals | null;
    retentionLines?: PurchaseRetentionInput[];
    createdById?: string | null;
  },
) {
  const { restaurantId, purchaseOrderId, lines } = args;
  const ivaDeductible = args.ivaDeductible ?? false;
  const retentions = args.retentions ?? EMPTY_RETENTIONS;
  if (!lines.length) throw new PurchasingError("nothing_to_receive");
  if (new Set(lines.map((line) => line.itemId)).size !== lines.length) {
    throw new PurchasingError("line_invalid");
  }
  const isCents = (n: number | null | undefined) =>
    n == null || (Number.isInteger(n) && n >= 0 && n <= PURCHASE_MAX_CENTS);
  for (const l of lines) {
    if (
      !Number.isInteger(l.qtyBase) ||
      l.qtyBase < 1 ||
      !Number.isInteger(l.costCents) ||
      l.costCents < 0 ||
      l.qtyBase > 2_000_000_000 ||
      l.costCents > 2_000_000_000 ||
      !isCents(l.incCents) ||
      (l.taxPct != null && (!Number.isInteger(l.taxPct) || l.taxPct < 0 || l.taxPct > 100))
    ) {
      throw new PurchasingError("line_invalid");
    }
  }
  if (![retentions.retefuenteCents, retentions.reteIvaCents, retentions.reteIcaCents].every(isCents)) {
    throw new PurchasingError("line_invalid");
  }

  // Read the order lines only after any ingredient merge has committed.
  await lockStock(tx, restaurantId);
  // Reclamo race-safe del estado (patrón del cierre de conteos): tocamos
  // updatedAt condicionado al estado recibible; 0 filas = estado inválido
  // o carrera con otra recepción/cancelación.
  const claimed = await tx.purchaseOrder.updateMany({
    where: {
      id: purchaseOrderId,
      restaurantId,
      status: { in: RECEIVABLE },
    },
    data: { updatedAt: new Date() },
  });
  if (claimed.count === 0) {
    const exists = await tx.purchaseOrder.findFirst({
      where: { id: purchaseOrderId, restaurantId },
      select: { id: true },
    });
    throw new PurchasingError(exists ? "wrong_status" : "po_not_found");
  }

  const po = await tx.purchaseOrder.findUniqueOrThrow({
    where: { id: purchaseOrderId },
    include: {
      supplier: { select: { paymentTermsDays: true } },
      items: { include: { supplierItem: { select: { id: true } } } },
    },
  });
  const itemById = new Map(po.items.map((i) => [i.id, i]));

  // Impuesto de la factura distinto al de la orden (IVA y/o consumo). Se
  // reescribe el impuesto documental de la línea ANTES de registrar, así el
  // inventario, la CxP y el asiento salen del mismo camino de siempre. Solo
  // en líneas sin nada recibido: con una entrega previa el reparto
  // acumulado (acumulado − anterior) ya usó el impuesto de la orden.
  let incDelta = 0;
  for (const line of lines) {
    if (line.taxPct == null && line.incCents == null) continue;
    const item = itemById.get(line.itemId);
    if (!item) throw new PurchasingError("line_invalid");
    const next = receptionLineTax(item, line, line.qtyBase, line.costCents);
    if (!next.changed) continue;
    if (!lineTaxEditable(item)) throw new PurchasingError("line_tax_locked");
    if (next.expectedIncCents > PURCHASE_MAX_CENTS) throw new PurchasingError("line_invalid");
    const data = {
      taxPct: next.taxPct,
      expectedTaxCents: next.expectedTaxCents,
      expectedIncCents: next.expectedIncCents,
    };
    await tx.purchaseOrderItem.update({ where: { id: item.id }, data });
    incDelta += next.expectedIncCents - item.expectedIncCents;
    itemById.set(item.id, { ...item, ...data });
  }
  const headerIncCents = po.incCents + incDelta;
  if (headerIncCents < 0 || headerIncCents > PURCHASE_MAX_CENTS) throw new PurchasingError("line_invalid");

  // Lo que trae ESTA entrega: la base de sus retenciones.
  const reception = { baseCents: 0, ivaCents: 0, incCents: 0 };

  for (const line of lines) {
    const item = itemById.get(line.itemId);
    if (!item) throw new PurchasingError("line_invalid");
    const previous = receivedPurchaseLineAmounts(item);
    const accumulated = purchaseLineAmounts(item, item.receivedCostCents + line.costCents, item.receivedQtyBase + line.qtyBase);
    const receivedTaxCents = accumulated.taxCents - previous.taxCents;
    const receivedIncCents = accumulated.incCents - previous.incCents;
    const inventoryCost = line.costCents + receivedIncCents + (ivaDeductible ? 0 : receivedTaxCents);
    reception.baseCents += line.costCents;
    reception.ivaCents += receivedTaxCents;
    reception.incCents += receivedIncCents;
    if (inventoryCost > 2_000_000_000
      || item.receivedQtyBase + line.qtyBase > 2_000_000_000
      || item.receivedCostCents + line.costCents > 2_000_000_000) {
      throw new PurchasingError("line_invalid");
    }

    const movement = await applyStockMovement(
      tx,
      {
        restaurantId,
        ingredientId: item.ingredientId,
        kind: "purchase_in",
        qtyBase: line.qtyBase,
        // El inventario se valora al neto (IVA descontable) o al bruto
        // (IVA parte del costo). receivedCostCents y la lista de precios
        // se quedan en NETO — solo el ledger cambia con el ajuste.
        totalCostCents: inventoryCost,
        purchaseOrderId,
        createdById: args.createdById ?? null,
      },
      // La OC pudo armarse antes de que el insumo se desactivara; la
      // mercancía llega igual y hay que registrarla.
      { allowInactive: true, skipUntracked: true },
    );

    await tx.purchaseOrderItem.update({
      where: { id: item.id },
      data: {
        receivedQtyBase: item.receivedQtyBase + line.qtyBase,
        lastReceivedAt: new Date(),
        receivedCostCents: item.receivedCostCents + line.costCents,
        // Freeze treatment at reception, so future tracking toggles do not
        // rewrite a supplier invoice's historical accounting classification.
        nonInventoryReceivedCostCents: {
          increment: movement === null ? line.costCents : 0,
        },
        nonInventoryReceivedNonDeductibleTaxCents: {
          // Match the supplier invoice's cumulative line rounding. Summing
          // rounded per-reception taxes can otherwise exceed invoice VAT.
          increment: movement === null && !ivaDeductible
            ? receivedTaxCents
            : 0,
        },
        nonInventoryReceivedIncCents: {
          increment: movement === null ? receivedIncCents : 0,
        },
      },
    });

    // Precio real por presentación → lista de precios + historial (D4).
    if (item.supplierItemId && item.presentations) {
      const si = await tx.supplierIngredient.findUnique({
        where: { id: item.supplierItemId },
        select: { contentQty: true, lastPriceCents: true },
      });
      if (si && si.contentQty > 0) {
        const presentationsReceived = line.qtyBase / si.contentQty;
        if (presentationsReceived > 0) {
          const pricePerPresentation = Math.round(
            line.costCents / presentationsReceived,
          );
          if (
            pricePerPresentation > 0 &&
            pricePerPresentation !== si.lastPriceCents
          ) {
            await tx.supplierIngredient.update({
              where: { id: item.supplierItemId },
              data: { lastPriceCents: pricePerPresentation },
            });
            await tx.supplierPriceHistory.create({
              data: {
                supplierItemId: item.supplierItemId,
                priceCents: pricePerPresentation,
                source: "reception",
                purchaseOrderId,
              },
            });
          }
        }
      }
    }
  }

  // Retenciones de la factura de esta entrega: sobre lo recibido, y se
  // suman a las de la compra (también a la parte «practicada al recibir»,
  // que la CxP no reparte según el avance).
  const retained = retentionTotalCents(retentions);
  if (retained > 0) {
    const error = purchaseRetentionError(retentions, reception);
    if (error) throw new PurchasingError(error);
  }
  const header = {
    incCents: headerIncCents,
    retefuenteCents: po.retefuenteCents + retentions.retefuenteCents,
    reteIvaCents: po.reteIvaCents + retentions.reteIvaCents,
    reteIcaCents: po.reteIcaCents + retentions.reteIcaCents,
    receptionRetentionCents: po.receptionRetentionCents + retained,
  };
  if (Object.values(header).some((cents) => cents > PURCHASE_MAX_CENTS)) {
    throw new PurchasingError("line_invalid");
  }

  // Recalcular estado con los acumulados frescos.
  const freshItems = await tx.purchaseOrderItem.findMany({
    where: { purchaseOrderId },
    select: PURCHASE_LINE_AMOUNTS_SELECT,
  });
  const complete = freshItems.every(
    (i) => i.receivedQtyBase >= i.qtyOrderedBase,
  );
  const now = new Date();
  const balanceReopened = po.paidAt != null
    && purchaseOrderTotals({ ...header, roundingCents: po.roundingCents, items: freshItems }, "received").totalCents > po.paidCents;
  const updated = await tx.purchaseOrder.update({
    where: { id: purchaseOrderId },
    data: {
      ...(incDelta !== 0 ? { incCents: header.incCents } : {}),
      ...(retained > 0
        ? {
            retefuenteCents: header.retefuenteCents,
            reteIvaCents: header.reteIvaCents,
            reteIcaCents: header.reteIcaCents,
            receptionRetentionCents: header.receptionRetentionCents,
          }
        : {}),
      // A new receipt can exceed the amount already paid for an earlier
      // partial delivery. Payments stay unchanged; refresh only its cache.
      ...(balanceReopened ? { paidAt: null } : {}),
      ...(complete
      ? {
          status: "received",
          receivedAt: po.receivedAt ?? now,
          // Vencimiento default: recepción + condiciones del proveedor.
          invoiceDueAt:
            po.invoiceDueAt ??
            (po.supplier.paymentTermsDays != null
              ? new Date(
                  now.getTime() +
                    po.supplier.paymentTermsDays * 86_400_000,
                )
              : now),
        }
      : { status: "partially_received" }),
    },
  });
  if (retained > 0 || args.retentionLines?.length) {
    await savePurchaseRetentions(tx, {
      restaurantId, purchaseOrderId, previous: po, totals: retentions, doc: reception, lines: args.retentionLines,
    });
  }

  return { purchaseOrder: updated, complete };
}
