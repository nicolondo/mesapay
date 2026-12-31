import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { InvoiceAliasError, rememberInvoiceAliases } from "@/lib/erp/invoiceAliases";
import { PurchaseInvoiceSchema } from "@/lib/anthropic";
import {
  ingredientCreationGuard,
  MAX_ACKNOWLEDGED,
  SimilarIngredientError,
} from "@/lib/erp/ingredientCreationGuard";
import { discountsReproduceNet } from "@/lib/erp/purchaseDiscount";
import { checkPrintedTotals, ROUNDING_MAX_CENTS } from "@/lib/erp/invoiceReconcile";
import { lineTaxCents } from "@/lib/erp/purchaseTax";
import {
  createPurchaseOrder,
  receivePurchaseOrder,
  retentionLinesSchema,
  savePurchaseRetentions,
  PurchasingError,
  type CreatePoLine,
} from "@/lib/erp/purchasing";
import type { ModuleSlug } from "@/lib/modules";
import { similarNewEntries, type SimilarNewPair } from "@/lib/erp/ingredientCandidates";
import { POSSIBLE_DUPLICATE_MODES } from "@/lib/erp/documentNumber";
import {
  assertNotDuplicatePurchase,
  DuplicateDocumentError,
  duplicateDocumentResponse,
} from "@/lib/erp/duplicateDocuments";

export const dynamic = "force-dynamic";

/** Una línea crearía un insumo sin la confirmación explícita «nuevo». */
class UnconfirmedNewIngredientError extends Error {
  constructor(public readonly indexes: number[]) {
    super("new_ingredient_unconfirmed");
  }
}

/** Dos líneas nuevas de esta misma factura parecen el mismo insumo. */
class SimilarNewLinesError extends Error {
  constructor(public readonly pairs: SimilarNewPair[]) {
    super("similar_new_lines");
  }
}

const GATE: ModuleSlug[] = ["purchasing"];

// El cliente manda la revisión final: proveedor (existente o nuevo) y
// las líneas ya resueltas (insumo existente o nuevo, cantidad base,
// costo). El server crea lo que sea nuevo, la OC y — si mode=receive —
// la recepción, todo en una sola transacción.
const lineSchema = z.object({
  ingredientId: z.string().min(1).nullable(), // null ⇒ crear insumo nuevo
  newIngredientName: z.string().trim().min(1).max(120).nullable().optional(),
  newIngredientMeasureKind: z.enum(["mass", "volume", "count"]).optional(),
  qtyBase: z.number().int().min(1).max(2_000_000_000),
  // Neto TOTAL sin impuestos; IVA documental y consumo no son unitarios.
  expectedCostCents: z.number().int().min(0).max(2_000_000_000),
  taxPct: z.number().int().min(0).max(100).optional(),
  expectedTaxCents: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
  expectedIncCents: z.number().int().min(0).max(2_000_000_000).optional(),
  sourceLineIndex: z.number().int().min(0).optional(),
  rememberMatch: z.boolean().optional(),
  // «Es un insumo nuevo» confirmado por una persona (obligatorio para crear;
  // sin él, 409 new_ingredient_unconfirmed) y los parecidos que vio y
  // confirmó como distintos (sin ellos, un parecido fuerte responde 409
  // similar_ingredient — ver ingredientCreationGuard).
  confirmedNew: z.boolean().optional(),
  acknowledgedCandidateIds: z.array(z.string().min(1).max(64)).max(MAX_ACKNOWLEDGED).optional(),
  // Otras líneas NUEVAS de esta factura (índice en `lines`) que una persona
  // confirmó como insumos distintos de esta; sin eso, dos líneas nuevas
  // parecidas entre sí responden 409 similar_new_lines.
  distinctFromLines: z.array(z.number().int().min(0).max(1000)).max(200).optional(),
  // Descuento del proveedor (#393): neto de LISTA antes de descuentos y el
  // descuento de la línea (% o valor). expectedCostCents sigue siendo el
  // neto revisado; estos solo dicen cómo se llegó a él y se verifican.
  listCostCents: z.number().int().min(0).max(2_000_000_000).optional(),
  discountPct: z.number().int().min(0).max(100).nullish(),
  discountCents: z.number().int().min(0).max(2_000_000_000).nullish(),
});

const cents = z.number().int().min(0).max(2_000_000_000).optional();
const confirmSchema = z.object({
  supplierId: z.string().min(1).nullable(), // null ⇒ crear proveedor nuevo
  newSupplierName: z.string().trim().min(1).max(120).nullable().optional(),
  newSupplierNit: z.string().trim().max(40).nullable().optional(),
  lines: z.array(lineSchema).min(1).max(200),
  mode: z.enum(["draft", "receive"]),
  supplierInvoiceNumber: z.string().trim().max(80).nullable().optional(),
  invoiceDueAt: z.string().datetime().nullable().optional(),
  // Impuestos de la factura verificados por el operador (ERP A3). El IVA sale
  // de las líneas (taxPct); estos se guardan en la OC para la contabilidad.
  incCents: cents,
  retentionLines: retentionLinesSchema,
  retefuenteCents: cents,
  reteIvaCents: cents,
  reteIcaCents: cents,
  // Descuento sobre el total de la factura, prorrateado entre las líneas.
  discountPct: z.number().int().min(0).max(100).nullish(),
  discountCents: z.number().int().min(0).max(2_000_000_000).nullish(),
  // «Ajustes» / ajuste al peso de la factura, con signo: solo un redondeo.
  roundingCents: z.number().int().min(-ROUNDING_MAX_CENTS).max(ROUNDING_MAX_CENTS).optional(),
  // El operador vio el resumen «Factura vs MESAPAY» con diferencias y decidió guardar así.
  acknowledgedDifferences: z.boolean().optional(),
  // Factura sin número parecida a otra (proveedor + día + total): "check"
  // pide la advertencia; "allow" = el operador la vio y guarda igual.
  possibleDuplicate: z.enum(POSSIBLE_DUPLICATE_MODES).optional(),
});

/**
 * Totales impresos que la lectura guardó en la carga: el «Total» y, en las
 * lecturas nuevas, el «Neto a pagar» si la factura lo imprime aparte. null
 * si no se leyó.
 */
function printedTotals(extraction: unknown): { totalCents: number | null; netPayableCents: number | null } {
  const read = extraction as { invoiceTotalCents?: unknown; invoiceNetPayableCents?: unknown } | null;
  const cents = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  return { totalCents: cents(read?.invoiceTotalCents), netPayableCents: cents(read?.invoiceNetPayableCents) };
}

async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  const parsed = confirmSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;
  // Recordar un insumo NUEVO solo vale con la decisión explícita «es un
  // insumo nuevo» (confirmedNew); sin ella es un pedido inválido (400), que
  // nunca queda tapado por el aviso de parecidos (409).
  if (b.lines.some((line) => line.ingredientId == null && line.rememberMatch && !line.confirmedNew)) {
    return NextResponse.json({ error: "alias_invalid" }, { status: 400 });
  }
  const allocatedIncCents = b.lines.reduce((sum, line) => sum + (line.expectedIncCents ?? 0), 0);
  const invoiceIncCents = b.incCents ?? allocatedIncCents;
  // Every new documentary consumption must reach its stock/expense line.
  // Header-only legacy amounts remain readable, but are not created here.
  if (invoiceIncCents !== allocatedIncCents || invoiceIncCents > 2_000_000_000) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  // Discounts never transform the reviewed net. They are accepted only when
  // list − line discount − share of the total discount reproduces it exactly
  // (same proration as purchase orders), so nothing is discounted twice.
  const orderDiscount = { pct: b.discountPct ?? null, cents: b.discountCents ?? null };
  const discountLines = b.lines.map((line) => ({
    netCents: line.expectedCostCents,
    listCents: line.listCostCents ?? line.expectedCostCents,
    discount: { pct: line.discountPct ?? null, cents: line.discountCents ?? null },
  }));
  if (!discountsReproduceNet(discountLines, orderDiscount)) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const upload = await db.purchaseInvoiceUpload.findUnique({
    where: { id },
    select: { id: true, restaurantId: true, status: true, extraction: true },
  });
  if (!upload || upload.restaurantId !== ctx.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (upload.status !== "pending") {
    return NextResponse.json({ error: "not_pending" }, { status: 409 });
  }
  // El Total impreso debe ser el total de la factura (bruto) o el neto a
  // pagar (bruto − retenciones): la factura electrónica lo imprime antes de
  // las retenciones, que practica el comercio; algunos proveedores, ya
  // restadas. Si no cuadra con ninguno, solo se guarda con la confirmación
  // explícita del operador (la revisión le mostró la diferencia renglón por
  // renglón). Misma regla que la revisión: `checkPrintedTotals`. Se exige
  // DENTRO de la transacción, después de validar proveedor e insumos: un
  // error de validación o de otro comercio (400) nunca queda tapado por este 409.
  // UNA sola definición de la línea documental: el control del Total impreso
  // y lo que se persiste salen de ESTOS valores, no de dos lecturas distintas
  // del cuerpo. La tarifa ausente se fija acá en 0 y así viaja a la orden;
  // en este camino NUNCA se resuelve un valor por defecto, porque las cifras
  // son las del documento y el total ya se contrastó con ellas.
  const docLines = b.lines.map((line) => ({ ...line, taxPct: line.taxPct ?? 0 }));
  const grossCents = docLines.reduce((sum, line) => sum + line.expectedCostCents
    + (line.expectedTaxCents ?? lineTaxCents(line.expectedCostCents, line.taxPct)), 0)
    + invoiceIncCents + (b.roundingCents ?? 0);
  const retentionsCents = (b.retefuenteCents ?? 0) + (b.reteIvaCents ?? 0) + (b.reteIcaCents ?? 0);
  const totalsUnconfirmed = !checkPrintedTotals(printedTotals(upload.extraction), { grossCents, retentionsCents }).matches
    && b.acknowledgedDifferences !== true;
  // Descripciones ORIGINALES de la factura guardada (nunca las del cliente):
  // la barrera de parecidos revisa también el texto del proveedor.
  const stored = PurchaseInvoiceSchema.safeParse(upload.extraction);
  const sourceDescriptions = stored.success ? stored.data.lines.map((line) => line.description) : [];
  const session = await auth();
  const createdById = session?.user?.id ?? null;
  // Ajuste del comercio para valorar el inventario al recibir (neto/bruto).
  const rest = await db.restaurant.findUnique({
    where: { id: ctx.restaurantId },
    select: { purchaseIvaDeductible: true },
  });

  try {
    const order = await db.$transaction(async (tx) => {
      // Claim inside the transaction: concurrent retries must not create another
      // order or receive the same invoice twice. Failed validation rolls this back.
      const claimed = await tx.purchaseInvoiceUpload.updateMany({
        where: { id, restaurantId: ctx.restaurantId, status: "pending" },
        data: { status: "confirming" },
      });
      if (claimed.count !== 1) throw new PurchasingError("not_pending");

      // 1. Proveedor (existente o nuevo). El nombre es único por comercio
      // (facturas reales lo repiten): si ya existe activo se reutiliza en vez
      // de chocar con el índice único y perder la confirmación entera.
      let supplierId = b.supplierId;
      if (!supplierId) {
        if (!b.newSupplierName) throw new PurchasingError("supplier_not_found");
        const existing = await tx.supplier.findUnique({
          where: { restaurantId_name: { restaurantId: ctx.restaurantId, name: b.newSupplierName } },
          select: { id: true, active: true },
        });
        if (existing && !existing.active) throw new PurchasingError("supplier_archived");
        supplierId = existing?.id ?? (await tx.supplier.create({
          data: {
            restaurantId: ctx.restaurantId,
            name: b.newSupplierName,
            taxId: b.newSupplierNit || null,
          },
          select: { id: true },
        })).id;
      } else {
        const s = await tx.supplier.findUnique({
          where: { id: supplierId },
          select: { restaurantId: true },
        });
        if (s?.restaurantId !== ctx.restaurantId) {
          throw new PurchasingError("supplier_not_found");
        }
      }

      // 2. Insumos nuevos + líneas de la OC (cantidad en unidad base).
      // Una factura real puede traer el MISMO artículo en dos líneas (compras
      // repetidas del mismo código): el insumo nuevo se crea UNA vez y las
      // demás líneas lo reutilizan (mismo nombre, o mismo núcleo y medida). Un
      // nombre que ya existe activo con la misma medida también se reutiliza;
      // chocar con el índice único tumbaba toda la confirmación sin mensaje.
      // Antes de crear, la barrera de parecidos (bajo el candado del catálogo):
      // un insumo parecido sin confirmar como distinto rechaza TODA la factura.
      // Primero, que los insumos elegidos sean de este comercio: un error de
      // validación (400) nunca queda tapado por el aviso de parecidos (409).
      const chosenIds = [...new Set(docLines.flatMap((line) => line.ingredientId ? [line.ingredientId] : []))];
      if (chosenIds.length && await tx.ingredient.count({
        where: { id: { in: chosenIds }, restaurantId: ctx.restaurantId },
      }) !== chosenIds.length) {
        throw new PurchasingError("ingredient_not_found");
      }
      // Nada se crea en silencio: cada insumo nuevo necesita la confirmación
      // explícita de una persona («Crear estos N insumos» o «Es un insumo
      // nuevo»), haya o no parecidos.
      const unconfirmed = docLines.flatMap((line, index) => (!line.ingredientId && line.confirmedNew !== true ? [index] : []));
      if (unconfirmed.length) throw new UnconfirmedNewIngredientError(unconfirmed);
      const creating = docLines.some((line) => !line.ingredientId);
      const guard = creating ? await ingredientCreationGuard(tx, ctx.restaurantId) : null;
      if (guard) {
        const blocked = docLines.flatMap((line, index) => {
          if (line.ingredientId || !line.newIngredientName) return [];
          const exact = guard.catalog.find((item) => item.name === line.newIngredientName);
          if (exact) return [];
          const source = line.sourceLineIndex === undefined ? undefined : sourceDescriptions[line.sourceLineIndex];
          const candidates = guard.unconfirmed(
            [line.newIngredientName, ...(source ? [source] : [])],
            line.confirmedNew ? line.acknowledgedCandidateIds ?? [] : [],
          );
          return candidates.length ? [{ index, candidates }] : [];
        });
        if (blocked.length) throw new SimilarIngredientError(blocked);
      }
      // Dos líneas nuevas de esta misma factura que parecen el mismo insumo
      // («Limon tahiti» y «Limon taiti», o el mismo nombre con otra medida)
      // crearían dos: una persona decide si es uno solo o son dos.
      const newPairs = similarNewEntries(docLines.map((line) => (line.ingredientId || !line.newIngredientName ? null : {
        name: line.newIngredientName,
        measureKind: line.newIngredientMeasureKind ?? "count",
        distinctFrom: line.distinctFromLines ?? [],
      })));
      if (newPairs.length) throw new SimilarNewLinesError(newPairs);

      const resolvedIds: string[] = [];
      const poLines: CreatePoLine[] = [];
      // Las MISMAS líneas que se contrastaron con el Total impreso.
      for (const line of docLines) {
        let ingredientId = line.ingredientId;
        if (!ingredientId) {
          if (!line.newIngredientName || !guard) {
            throw new PurchasingError("ingredient_not_found");
          }
          const measureKind = line.newIngredientMeasureKind ?? "count";
          const reused = guard.sameAsCreated(line.newIngredientName, measureKind);
          if (reused) {
            ingredientId = reused;
          } else {
            const existing = await tx.ingredient.findUnique({
              where: { restaurantId_name: { restaurantId: ctx.restaurantId, name: line.newIngredientName } },
              select: { id: true, active: true, measureKind: true },
            });
            if (existing && !existing.active) throw new PurchasingError("ingredient_archived");
            // Con otra medida, la cantidad en unidad base no significa lo
            // mismo: hay que elegir el insumo existente en la revisión.
            if (existing && existing.measureKind !== measureKind) {
              throw new PurchasingError("ingredient_name_taken");
            }
            ingredientId = existing?.id ?? (await tx.ingredient.create({
              data: {
                restaurantId: ctx.restaurantId,
                name: line.newIngredientName,
                measureKind,
              },
              select: { id: true },
            })).id;
            guard.remember({ id: ingredientId, name: line.newIngredientName, measureKind });
          }
        } else {
          const ing = await tx.ingredient.findUnique({
            where: { id: ingredientId },
            select: { restaurantId: true },
          });
          if (ing?.restaurantId !== ctx.restaurantId) {
            throw new PurchasingError("ingredient_not_found");
          }
        }
        resolvedIds.push(ingredientId);
        poLines.push({
          ingredientId,
          qtyBase: line.qtyBase,
          // createPurchaseOrder recibe la LISTA y aplica los descuentos con
          // resolveOrderDiscounts: llega al neto ya verificado arriba.
          expectedCostCents: line.listCostCents ?? line.expectedCostCents,
          discountPct: line.discountPct ?? null,
          discountCents: line.discountCents ?? null,
          taxPct: line.taxPct,
          expectedTaxCents: line.expectedTaxCents,
          expectedIncCents: line.expectedIncCents,
        });
      }

      // 2a. Lo que una persona decidió se recuerda para este proveedor: «es
      // este» (rememberMatch) y «es un insumo nuevo» frente a parecidos
      // (confirmedNew → el texto queda asociado al insumo creado, así la
      // próxima factura lo empareja sola y no vuelve a dudar). Una línea nueva
      // con rememberMatch sin esa decisión explícita sigue siendo inválida.
      await rememberInvoiceAliases(tx, {
        restaurantId: ctx.restaurantId, uploadId: id, supplierId,
        lines: b.lines.map((line, index) => ({
          ingredientId: resolvedIds[index],
          sourceLineIndex: line.sourceLineIndex,
          rememberMatch: line.ingredientId != null
            ? line.rememberMatch === true
            : line.confirmedNew === true && line.sourceLineIndex !== undefined,
        })),
      });

      // 2b. Con todo validado: el total a pagar ≠ Total impreso exige la
      // confirmación explícita. Revierte también lo creado arriba.
      if (totalsUnconfirmed) throw new PurchasingError("totals_unconfirmed");

      // 3. La OC (reusa A2).
      const po = await createPurchaseOrder(tx, {
        restaurantId: ctx.restaurantId,
        supplierId,
        lines: poLines,
        discountPct: orderDiscount.pct,
        discountCents: orderDiscount.cents,
        notes: b.supplierInvoiceNumber
          ? `Factura ${b.supplierInvoiceNumber}`
          : null,
        createdById,
      });

      // 3b. Impuestos de la factura (además del IVA de las líneas) → OC, para
      // la contabilidad/reportes. Se guardan igual en draft o receive.
      if (
        invoiceIncCents ||
        b.retefuenteCents ||
        b.reteIvaCents ||
        b.reteIcaCents ||
        b.roundingCents
      ) {
        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: {
            incCents: invoiceIncCents,
            retefuenteCents: b.retefuenteCents ?? 0,
            reteIvaCents: b.reteIvaCents ?? 0,
            reteIcaCents: b.reteIcaCents ?? 0,
            // Ajuste al peso: a la CxP, no a las líneas (purchaseOrderTotals).
            roundingCents: b.roundingCents ?? 0,
          },
        });
      }

      if (retentionsCents || b.retentionLines?.length) {
        const baseCents = docLines.reduce((sum, line) => sum + line.expectedCostCents, 0);
        await savePurchaseRetentions(tx, {
          restaurantId: ctx.restaurantId, purchaseOrderId: po.id, lines: b.retentionLines,
          doc: { baseCents, ivaCents: grossCents - baseCents - invoiceIncCents - (b.roundingCents ?? 0) },
          totals: { retefuenteCents: b.retefuenteCents ?? 0, reteIvaCents: b.reteIvaCents ?? 0, reteIcaCents: b.reteIcaCents ?? 0 },
        });
      }

      // 4. Recepción (si la factura = mercancía recibida).
      if (b.mode === "receive") {
        const withItems = await tx.purchaseOrder.findUniqueOrThrow({
          where: { id: po.id },
          select: {
            items: {
              select: { id: true, ingredientId: true, qtyOrderedBase: true, expectedCostCents: true },
            },
          },
        });
        await receivePurchaseOrder(tx, {
          restaurantId: ctx.restaurantId,
          purchaseOrderId: po.id,
          lines: withItems.items.map((it) => ({
            itemId: it.id,
            qtyBase: it.qtyOrderedBase,
            costCents: it.expectedCostCents,
          })),
          ivaDeductible: rest?.purchaseIvaDeductible ?? false,
          createdById,
        });
        // CxP: número de factura del proveedor + vencimiento.
        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: {
            supplierInvoiceNumber: b.supplierInvoiceNumber || null,
            ...(b.invoiceDueAt ? { invoiceDueAt: new Date(b.invoiceDueAt) } : {}),
          },
        });
      }

      // 4b. El número de la factura también en el borrador (antes sólo iba en
      // las notas): sin él, la misma factura se podía cargar dos veces.
      if (b.mode === "draft" && b.supplierInvoiceNumber) {
        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: { supplierInvoiceNumber: b.supplierInvoiceNumber },
        });
      }
      // 4c. ¿Ya estaba registrada? Bajo candado y después de escribir: si
      // choca, se deshace todo (la carga sigue pendiente) y se responde 409.
      await assertNotDuplicatePurchase(tx, {
        restaurantId: ctx.restaurantId,
        purchaseOrderId: po.id,
        supplierId,
        number: b.supplierInvoiceNumber,
        possibleDuplicate: b.possibleDuplicate,
      });

      // 5. Marcar la carga confirmada, ligada a la OC.
      await tx.purchaseInvoiceUpload.update({
        where: { id },
        data: { status: "confirmed", purchaseOrderId: po.id },
      });
      return po;
    });

    return NextResponse.json({ order }, { status: 201 });
  } catch (err) {
    if (err instanceof DuplicateDocumentError) return duplicateDocumentResponse(err);
    if (err instanceof UnconfirmedNewIngredientError) {
      return NextResponse.json({
        error: "new_ingredient_unconfirmed",
        lines: err.indexes.map((index) => ({ index, sourceLineIndex: b.lines[index]?.sourceLineIndex ?? null })),
      }, { status: 409 });
    }
    if (err instanceof SimilarNewLinesError) {
      return NextResponse.json({
        error: "similar_new_lines",
        lines: err.pairs.map((pair) => ({
          index: pair.index,
          otherIndex: pair.otherIndex,
          sourceLineIndex: b.lines[pair.index]?.sourceLineIndex ?? null,
          otherSourceLineIndex: b.lines[pair.otherIndex]?.sourceLineIndex ?? null,
          sameName: pair.sameName,
          exactName: pair.exactName,
        })),
      }, { status: 409 });
    }
    if (err instanceof SimilarIngredientError) {
      // Índices de las líneas ENVIADAS; el cliente las vuelve a «por decidir».
      return NextResponse.json({
        error: "similar_ingredient",
        lines: err.items.map((item) => ({
          index: item.index,
          sourceLineIndex: b.lines[item.index]?.sourceLineIndex ?? null,
          candidates: item.candidates,
        })),
      }, { status: 409 });
    }
    if (err instanceof InvoiceAliasError) {
      return NextResponse.json({ error: err.code }, { status: 400 });
    }
    if (err instanceof PurchasingError) {
      const conflict = err.code === "not_pending" || err.code === "totals_unconfirmed";
      return NextResponse.json({ error: err.code }, { status: conflict ? 409 : 400 });
    }
    throw err;
  }
}

export const POST = secureApi(POSTHandler);
