import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import {
  EXPENSE_INCLUDE,
  bodyTouchesAmounts,
  bodyTouchesHeaderLine,
  dateInRange,
  expenseBodySchema,
  expenseLineRefsError,
  expenseLineRows,
  footerDiscountFromBody,
  recurrenceError,
  resolveExpenseTaxes,
  storedLineInputs,
  supplierOwned,
  taxPayloadFromBody,
  withEffectiveLines,
  type ExpenseRetentionInput,
  type ExpenseTaxPayload,
} from "@/lib/erp/expenseShared";
import { expensePayableCents } from "@/lib/erp/expenseTax";
import { EXPENSE_LINES_INCLUDE, effectiveExpenseLines } from "@/lib/erp/expenseLines";
import type { DiscountInput } from "@/lib/erp/purchaseDiscount";
import { numberPendingExpenses } from "@/lib/erp/expenseNumber";
import type { ModuleSlug } from "@/lib/modules";
import { normalizeDocumentNumber } from "@/lib/erp/documentNumber";
import {
  assertNotDuplicateDocument,
  DuplicateDocumentError,
  duplicateDocumentResponse,
  lockSupplierDocument,
} from "@/lib/erp/duplicateDocuments";
import { lockSupplierPayables } from "@/lib/erp/supplierPayables";
import { EXPENSE_TX_OPTS, lockExpenseRow, payableSupplierLockOrder } from "@/lib/erp/expenseLocks";

/** Un rechazo decidido dentro de la transacción (se responde con su código). */
class PatchError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const patchSchema = expenseBodySchema.partial();

async function loadOwned(id: string, restaurantId: string) {
  const e = await db.expense.findUnique({ where: { id }, include: { retentions: true, lines: EXPENSE_LINES_INCLUDE } });
  if (!e || e.restaurantId !== restaurantId) return null;
  return e;
}

type Owned = NonNullable<Awaited<ReturnType<typeof loadOwned>>>;

/** Las retenciones guardadas, como si las mandara el formulario. */
function storedRetentionInputs(e: Owned): ExpenseRetentionInput[] {
  return e.retentions.map((r) =>
    r.conceptId
      ? { conceptId: r.conceptId, amountCents: r.amountCents }
      : { sourceId: r.id, amountCents: r.amountCents },
  );
}

/** Descuento de pie guardado (sólo si las líneas guardadas son las que valen). */
function storedFooter(e: Owned): DiscountInput {
  if (effectiveExpenseLines(e)[0]?.implicit) return { pct: null, cents: null };
  return e.footerDiscountPct != null && e.footerDiscountPct > 0
    ? { pct: e.footerDiscountPct, cents: null }
    : { pct: null, cents: e.footerDiscountCents > 0 ? e.footerDiscountCents : null };
}

type PatchBody = Partial<ReturnType<typeof patchSchema.parse>>;

/**
 * Montos del gasto tras el parche. Con `lines` manda la lista de ítems del
 * cuerpo. El formato de UNA línea (montos, cuenta y centro de cabecera)
 * sigue sirviendo para un gasto de una línea; en uno de varios ítems sería
 * ambiguo (¿a cuál?), así que se rechaza (`lines_required`). Lo que el
 * cuerpo no trae sale de lo guardado.
 */
function mergedPayload(e: Owned, b: PatchBody): ExpenseTaxPayload | "lines_required" {
  const retentions = b.retentions ?? storedRetentionInputs(e);
  if (b.lines !== undefined) {
    const footer = b.footerDiscountPct !== undefined || b.footerDiscountCents !== undefined
      ? footerDiscountFromBody(b)
      : storedFooter(e);
    return { lines: b.lines, footerDiscount: footer, retentions };
  }
  const stored = storedLineInputs(e);
  const perLine =
    b.subtotalCents !== undefined || b.amountCents !== undefined || b.discountCents !== undefined ||
    b.ivaPct !== undefined || b.ivaCents !== undefined || b.incCents !== undefined || bodyTouchesHeaderLine(b);
  if (perLine && stored.length > 1) return "lines_required";
  const footer = b.footerDiscountPct !== undefined || b.footerDiscountCents !== undefined
    ? footerDiscountFromBody(b)
    : storedFooter(e);
  const only = stored[0]!;
  const header = {
    accountCode: b.accountCode !== undefined ? (b.accountCode ?? null) : only.accountCode,
    costCenterId: b.costCenterId !== undefined ? (b.costCenterId ?? null) : only.costCenterId,
  };
  const fromBody = taxPayloadFromBody({ ...b, ...header });
  if (fromBody) {
    // Montos nuevos de UNA línea (el formulario de siempre): conserva la
    // descripción del ítem y, si no vienen, las retenciones guardadas.
    return {
      ...fromBody,
      lines: fromBody.lines.map((l) => ({ ...l, description: only.description })),
      // El de pie: el del cuerpo o, si no viene, el guardado.
      footerDiscount: footer,
      retentions,
    };
  }
  if (stored.length > 1) return { lines: stored, footerDiscount: footer, retentions };
  return {
    lines: [{
      ...only,
      ...header,
      discountPct: b.discountCents !== undefined ? null : only.discountPct,
      discountCents: b.discountCents ?? only.discountCents,
      ivaPct: b.ivaPct ?? only.ivaPct,
      // Cambiar la tarifa sin mandar IVA impreso recalcula el IVA.
      ivaCents: b.ivaCents !== undefined ? b.ivaCents : b.ivaPct !== undefined ? null : only.ivaCents,
      incCents: b.incCents ?? only.incCents,
    }],
    footerDiscount: footer,
    retentions,
  };
}

/**
 * Un gasto (o plantilla) por id: lo abren los enlaces de los reportes
 * (`?expense=`) aunque no esté en la página visible de la lista.
 */
async function GETHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  const expense = await db.expense.findFirst({
    where: { id, restaurantId: ctx.restaurantId },
    include: EXPENSE_INCLUDE,
  });
  if (!expense) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ expense: withEffectiveLines(expense) });
}

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  const existing = await loadOwned(id, ctx.restaurantId);
  if (!existing) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;

  // Lo que sólo depende del cuerpo se valida antes de abrir la transacción.
  if (
    b.supplierId !== undefined &&
    !(await supplierOwned(b.supplierId, ctx.restaurantId))
  ) {
    return NextResponse.json({ error: "supplier_not_found" }, { status: 400 });
  }
  if (b.costCenterId != null) {
    const cc = await db.costCenter.findFirst({
      where: { id: b.costCenterId, restaurantId: ctx.restaurantId },
      select: { id: true },
    });
    if (!cc) {
      return NextResponse.json({ error: "invalid" }, { status: 400 });
    }
  }

  // Todo lo que depende del gasto guardado se decide BAJO CANDADO (ver
  // expenseLocks.ts): dos ediciones a la vez, o una edición y un abono, ya
  // no deciden sobre una foto vieja (antes: error 500 por ítems repetidos, o
  // un total a pagar por debajo de lo ya abonado). `pre` sólo elige qué
  // candados tomar, en el orden único de todos.
  const pre = existing;
  const preRecurring = b.recurring ?? pre.recurring;
  const mayCheckDocument =
    !preRecurring && (b.documentNumber !== undefined || b.supplierId !== undefined || b.possibleDuplicate === "check");
  const lockSuppliers = payableSupplierLockOrder(pre.supplierId, b.supplierId);

  const result = await db.$transaction(async (tx) => {
    if (mayCheckDocument) {
      await lockSupplierDocument(tx, ctx.restaurantId, b.documentNumber !== undefined ? b.documentNumber : pre.documentNumber);
    }
    for (const s of lockSuppliers) await lockSupplierPayables(tx, ctx.restaurantId, s);
    if (!(await lockExpenseRow(tx, ctx.restaurantId, id))) throw new PatchError("not_found", 404);
    const existing = await tx.expense.findUniqueOrThrow({
      where: { id },
      include: { retentions: true, lines: EXPENSE_LINES_INCLUDE },
    });

    // Estado resultante (existente + cambios) — recurring ⇔ recurringDay
    // se validan sobre el resultado, no sobre el parche.
    const recurring = b.recurring ?? existing.recurring;
    const recurringDay =
      b.recurringDay !== undefined ? b.recurringDay : existing.recurringDay;
    const recErr = recurrenceError({ recurring, recurringDay });
    if (recErr) throw new PatchError(recErr, 400);

    const date = b.date !== undefined ? new Date(b.date) : existing.date;
    const documentDate =
      b.documentDate !== undefined ? (b.documentDate ? new Date(b.documentDate) : null) : existing.documentDate;
    if (!dateInRange(date) || (documentDate && !dateInRange(documentDate))) {
      throw new PatchError("invalid", 400);
    }
    const supplierId = b.supplierId !== undefined ? (b.supplierId ?? null) : existing.supplierId;

    // Montos: se recalculan si el parche los toca (también la cuenta o el
    // centro, que viven en los ítems), y si cambia el proveedor (con IVA o
    // retenciones el proveedor es obligatorio).
    const touches = bodyTouchesAmounts(b) || bodyTouchesHeaderLine(b) || b.supplierId !== undefined;
    let amounts: Awaited<ReturnType<typeof resolveExpenseTaxes>> | null = null;
    if (touches) {
      // El IVA descontable es una FOTO de la configuración al registrar el
      // gasto: editarlo no la reescribe. Sólo un gasto que no tenía IVA y
      // ahora lo lleva toma la configuración vigente (no había nada que
      // conservar).
      let ivaDeductible = existing.ivaDeductible;
      if (existing.ivaCents === 0) {
        const tenant = await tx.restaurant.findUnique({
          where: { id: ctx.restaurantId },
          select: { purchaseIvaDeductible: true },
        });
        ivaDeductible = tenant?.purchaseIvaDeductible ?? false;
      }
      const payload = mergedPayload(existing, b);
      if (payload === "lines_required") throw new PatchError(payload, 400);
      amounts = await resolveExpenseTaxes({
        restaurantId: ctx.restaurantId,
        payload,
        ivaDeductible,
        hasSupplier: Boolean(supplierId),
        existing: existing.retentions,
      });
      if (!amounts.ok) throw new PatchError(amounts.error, 400);
      // Cuentas nuevas: del plan del comercio (las que ya tenía se aceptan).
      const known = new Set(
        [existing.accountCode, ...existing.lines.map((l) => l.accountCode)].filter((c): c is string => Boolean(c)),
      );
      const refsError = await expenseLineRefsError(ctx.restaurantId, amounts.lines, known);
      if (refsError) throw new PatchError(refsError, 400);
      // Lo ya abonado (leído bajo el candado) no se puede deshacer bajando el total a pagar.
      if (!recurring && amounts.fields.payableCents < existing.paidCents) {
        throw new PatchError("below_paid", 400);
      }
    }

    const payable = amounts?.ok ? amounts.fields.payableCents : expensePayableCents(existing);
    const paidAt =
      existing.paidCents > 0 && existing.paidCents >= payable
        ? (existing.paidAt ?? new Date())
        : null;

    // Revisión de documento repetido: el número o el proveedor cambian (editar
    // otra cosa de un gasto viejo repetido no se bloquea), o el cliente pide
    // la advertencia sin número. Las plantillas no son documentos.
    const documentNumber = b.documentNumber !== undefined ? (b.documentNumber || null) : existing.documentNumber;
    const documentChanged =
      normalizeDocumentNumber(documentNumber) !== normalizeDocumentNumber(existing.documentNumber) ||
      supplierId !== existing.supplierId;
    const checkDocument = !recurring && (documentChanged || b.possibleDuplicate === "check");

    if (amounts?.ok) {
      await tx.expenseRetention.deleteMany({ where: { expenseId: id } });
      if (amounts.retentions.length > 0) {
        await tx.expenseRetention.createMany({
          data: amounts.retentions.map((r) => ({ ...r, expenseId: id })),
        });
      }
      // Los ítems se reemplazan completos (quitar uno = no mandarlo).
      await tx.expenseLine.deleteMany({ where: { expenseId: id } });
      await tx.expenseLine.createMany({ data: expenseLineRows(amounts.lines, id, ctx.restaurantId) });
    }
    const updated = await tx.expense.update({
      where: { id },
      data: {
        ...(b.category !== undefined ? { category: b.category } : {}),
        ...(b.description !== undefined
          ? { description: b.description ?? null }
          : {}),
        ...(amounts?.ok ? { ...amounts.fields, paidAt } : {}),
        ...(b.date !== undefined ? { date } : {}),
        ...(b.documentType !== undefined ? { documentType: b.documentType } : {}),
        ...(b.documentNumber !== undefined ? { documentNumber: b.documentNumber || null } : {}),
        ...(b.documentDate !== undefined ? { documentDate } : {}),
        ...(b.attachmentUrl !== undefined ? { attachmentUrl: b.attachmentUrl ?? null } : {}),
        ...(b.supplierId !== undefined ? { supplierId } : {}),
        // La cuenta y el centro de la cabecera son los de la línea principal
        // (con una línea, los que eligió el operador).
        ...(amounts?.ok ? amounts.header : {}),
        ...(b.dueAt !== undefined ? { dueAt: b.dueAt ? new Date(b.dueAt) : null } : {}),
        recurring,
        recurringDay: recurring ? recurringDay : null,
      },
      include: EXPENSE_INCLUDE,
    });
    if (checkDocument) {
      await assertNotDuplicateDocument(tx, {
        restaurantId: ctx.restaurantId,
        supplierId,
        number: documentNumber,
        date,
        totalCents: payable,
        exclude: { kind: "expense", id },
        possibleDuplicate: b.possibleDuplicate,
      });
    }
    // Una plantilla que pasa a ser gasto normal recibe su consecutivo
    // (después de la revisión de duplicados: mismo orden de candados que el alta).
    if (!recurring && updated.number == null) {
      const assigned = await numberPendingExpenses(tx, ctx.restaurantId);
      return withEffectiveLines({ ...updated, number: assigned.get(id) ?? null });
    }
    return withEffectiveLines(updated);
  }, EXPENSE_TX_OPTS).catch((err: unknown) => {
    if (err instanceof DuplicateDocumentError || err instanceof PatchError) return err;
    throw err;
  });
  if (result instanceof PatchError) return NextResponse.json({ error: result.code }, { status: result.status });
  if (result instanceof DuplicateDocumentError) return duplicateDocumentResponse(result);
  return NextResponse.json({ expense: result });
}

/** Borrar. Plantilla: las copias ya materializadas quedan (templateId → null). */
async function DELETEHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  // Una sola sentencia (comercio + id): toma la fila y no hay ventana entre
  // revisar el dueño y borrar. Si hay un abono en curso, espera a que termine.
  const { count } = await db.expense.deleteMany({ where: { id, restaurantId: ctx.restaurantId } });
  if (count === 0) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}

export const GET = secureApi(GETHandler);

export const PATCH = secureApi(PATCHHandler);

export const DELETE = secureApi(DELETEHandler);
