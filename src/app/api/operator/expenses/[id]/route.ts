import { readCents } from "@/lib/erp/ledgerCents";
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
import { ExpenseBusyError, RetryWithFreshData, runExpenseTx } from "@/lib/erp/expenseTxRetry";
import { loadAccountIndex } from "@/lib/erp/ledger";

/** Llave del candado del documento del proveedor (como `lockSupplierDocument`). */
const documentLockKey = (number: string | null | undefined) => normalizeDocumentNumber(number) ?? "*";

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
  const e = await readCents(db.expense.findUnique({ where: { id }, include: { retentions: true, lines: EXPENSE_LINES_INCLUDE } }));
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
  const expense = await readCents(db.expense.findFirst({
    where: { id, restaurantId: ctx.restaurantId },
    include: EXPENSE_INCLUDE,
  }));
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
  if (!(await loadOwned(id, ctx.restaurantId))) {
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

  // El plan de cuentas se asegura FUERA de la transacción (puede sembrarlo):
  // adentro sólo se lee, con la conexión de la transacción.
  const accountIndex = await loadAccountIndex(ctx.restaurantId);

  // Todo lo que depende del gasto guardado se decide BAJO CANDADO (ver
  // expenseLocks.ts): dos ediciones a la vez, o una edición y un abono, ya
  // no deciden sobre una foto vieja. Cada intento relee el gasto para ELEGIR
  // sus candados (en el orden único de todos) y, con la fila bloqueada,
  // comprueba que los datos frescos no pidan otro: si lo piden, repite la
  // transacción entera con ellos (`RetryWithFreshData`), nunca toma un
  // candado fuera de orden (ver expenseTxRetry.ts).
  const attemptPatch = async () => {
    const pre = await loadOwned(id, ctx.restaurantId);
    if (!pre) return new PatchError("not_found", 404);
    const preRecurring = b.recurring ?? pre.recurring;
    const preDocumentNumber = b.documentNumber !== undefined ? (b.documentNumber || null) : pre.documentNumber;
    const lockedDocumentKey =
      !preRecurring && (b.documentNumber !== undefined || b.supplierId !== undefined || b.possibleDuplicate === "check")
        ? documentLockKey(preDocumentNumber)
        : null;
    const lockedSuppliers = payableSupplierLockOrder(pre.supplierId, b.supplierId);

    return db.$transaction(async (tx) => {
    if (lockedDocumentKey != null) await lockSupplierDocument(tx, ctx.restaurantId, preDocumentNumber);
    for (const s of lockedSuppliers) await lockSupplierPayables(tx, ctx.restaurantId, s);
    if (!(await lockExpenseRow(tx, ctx.restaurantId, id))) throw new PatchError("not_found", 404);
    const existing = await readCents(tx.expense.findUniqueOrThrow({
      where: { id },
      include: { retentions: true, lines: EXPENSE_LINES_INCLUDE },
    }));

    // Con la fila bloqueada: ¿los datos frescos piden un candado anterior
    // (documento del proveedor, cuentas por pagar) que no se tomó? Entonces
    // se repite todo con ellos, en vez de pedirlo fuera de orden.
    const freshRecurring = b.recurring ?? existing.recurring;
    const freshSupplierId = b.supplierId !== undefined ? (b.supplierId ?? null) : existing.supplierId;
    const freshDocumentNumber = b.documentNumber !== undefined ? (b.documentNumber || null) : existing.documentNumber;
    const freshCheckDocument =
      !freshRecurring &&
      (normalizeDocumentNumber(freshDocumentNumber) !== normalizeDocumentNumber(existing.documentNumber) ||
        freshSupplierId !== existing.supplierId ||
        b.possibleDuplicate === "check");
    if (freshCheckDocument && lockedDocumentKey !== documentLockKey(freshDocumentNumber)) {
      throw new RetryWithFreshData("document_lock");
    }
    if (payableSupplierLockOrder(existing.supplierId, b.supplierId).some((sid) => !lockedSuppliers.includes(sid))) {
      throw new RetryWithFreshData("payables_lock");
    }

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
        // Con la conexión de la transacción (no una segunda del pool).
        client: tx,
        accountIndex,
      });
      if (!amounts.ok) throw new PatchError(amounts.error, 400);
      // Cuentas nuevas: del plan del comercio (las que ya tenía se aceptan).
      const known = new Set(
        [existing.accountCode, ...existing.lines.map((l) => l.accountCode)].filter((c): c is string => Boolean(c)),
      );
      const refsError = await expenseLineRefsError(ctx.restaurantId, amounts.lines, known, { client: tx, accountIndex });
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
    const updated = await readCents(tx.expense.update({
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
    }));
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
  };

  const result = await runExpenseTx(attemptPatch).catch((err: unknown) => {
    if (err instanceof ExpenseBusyError) return err;
    throw err;
  });
  if (result instanceof ExpenseBusyError) return NextResponse.json({ error: "expense_busy" }, { status: 409 });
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
