import { readCents } from "@/lib/erp/ledgerCents";
import { secureApi } from "@/lib/secureApi";
import { EXPENSE_TX_OPTS, lockExpenseRow } from "@/lib/erp/expenseLocks";
import { ExpenseBusyError, RetryWithFreshData, runExpenseTx } from "@/lib/erp/expenseTxRetry";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { EXPENSE_INCLUDE } from "@/lib/erp/expenseShared";
import { EXPENSE_MAX_CENTS, expensePayableCents } from "@/lib/erp/expenseTax";
import { loadAccountMap } from "@/lib/erp/ledger";
import { SupplierCreditError } from "@/lib/erp/supplierCreditNoteService";
import { createSupplierPayment } from "@/lib/erp/supplierPaymentService";
import { bogotaBusinessDateIso } from "@/lib/bogota";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const schema = z.object({
  amountCents: z.number().int().min(1).max(EXPENSE_MAX_CENTS),
  paidAt: z.string().datetime().nullable().optional(),
  /** Cuenta del PUC de donde sale la plata (caja, banco…). */
  accountCode: z.string().trim().min(4).max(10),
  note: z.string().trim().max(300).nullable().optional(),
});

class PayError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}

/**
 * Registrar un abono a un gasto que quedó debiéndose. Saldo = TOTAL A
 * PAGAR (payableCents: base + IVA + INC − retenciones) − paidCents; se
 * rechaza un abono que lo exceda. Cuando el saldo llega a 0 el gasto queda
 * pagado (paidAt). Lo retenido no se le paga al proveedor: se le debe a la
 * DIAN (cuentas 2365/2367/2368).
 *
 * `accountCode` es la cuenta de donde SALE la plata: es lo que el asiento
 * acredita, en vez del banco fijo que se usaba antes.
 */
async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;
  const session = await auth();

  // La cuenta debe existir en el plan del comercio: un código inventado
  // dejaría el asiento sin generar y en silencio (posting omite el asiento
  // cuya cuenta no encuentra).
  const accounts = await loadAccountMap(ctx.restaurantId);
  if (!accounts.get(b.accountCode)) {
    return NextResponse.json({ error: "account_not_found" }, { status: 400 });
  }

  // Gasto CON proveedor: el abono es un comprobante de egreso de UNA factura
  // (misma lógica, consecutivo y asiento que «Pagar a proveedor»). Sin
  // proveedor no hay comprobante: sigue como abono suelto.
  // Cada intento relee el gasto para elegir su camino (y sus candados). Ya
  // bajo candado se comprueba que el camino siga siendo el correcto: si el
  // gasto cambió de proveedor entre tanto, el intento se repite desde cero
  // con los datos frescos (ver expenseTxRetry.ts), nunca se registra un
  // abono suelto en un gasto con proveedor ni se pide un candado fuera de
  // orden.
  const attempt = async () => {
    const owner = await db.expense.findUnique({
      where: { id },
      select: { restaurantId: true, supplierId: true, recurring: true },
    });
    if (owner && owner.restaurantId === ctx.restaurantId && owner.supplierId && !owner.recurring) {
      // Gasto CON proveedor: el abono es un comprobante de egreso de UNA
      // factura (misma lógica, consecutivo y asiento que «Pagar a
      // proveedor»). Candados: cuentas por pagar del proveedor → filas.
      const paidAt = b.paidAt ? new Date(b.paidAt) : new Date();
      try {
        const voucher = await createSupplierPayment(
          ctx.restaurantId,
          {
            supplierId: owner.supplierId,
            date: bogotaBusinessDateIso(paidAt),
            accountCode: b.accountCode,
            note: b.note || null,
            amountCents: b.amountCents,
            docs: [{ kind: "expense", id }],
            credits: [],
          },
          session?.user?.id ?? null,
          { anyAccount: true },
        );
        const [payment, expense] = await Promise.all([
          readCents(db.expensePayment.findFirstOrThrow({ where: { supplierPaymentId: voucher.id, expenseId: id } })),
          readCents(db.expense.findUniqueOrThrow({
            where: { id },
            include: { ...EXPENSE_INCLUDE, payments: { orderBy: { paidAt: "desc" } } },
          })),
        ]);
        return NextResponse.json({ payment, expense, voucher: { id: voucher.id, number: voucher.number } }, { status: 201 });
      } catch (err) {
        if (err instanceof SupplierCreditError) {
          // El documento ya no está entre lo que se le debe a ESE proveedor:
          // si el gasto cambió de proveedor (o pasó a plantilla), otro intento.
          if (err.code === "plan_changed") {
            const now = await db.expense.findUnique({ where: { id }, select: { supplierId: true, recurring: true } });
            if (!now || now.supplierId !== owner.supplierId || now.recurring !== owner.recurring) {
              throw new RetryWithFreshData("supplier_changed");
            }
          }
          const code = err.code === "plan_changed" ? "exceeds_balance" : err.code === "account_invalid" ? "account_not_found" : err.code;
          return NextResponse.json({ error: code }, { status: code === "exceeds_balance" || code === "account_not_found" ? 400 : err.status });
        }
        throw err;
      }
    }

    try {
      const result = await db.$transaction(async (tx) => {
        // La fila del gasto bajo candado ANTES de leer su saldo (ver
        // expenseLocks.ts): dos abonos a la vez, o un abono y una edición, se
        // serializan y el segundo ve lo que dejó el primero.
        if (!(await lockExpenseRow(tx, ctx.restaurantId, id))) throw new PayError("not_found", 404);
        const expense = await readCents(tx.expense.findUnique({
          where: { id },
          select: {
            restaurantId: true,
            supplierId: true,
            amountCents: true,
            payableCents: true,
            paidCents: true,
            recurring: true,
          },
        }));
        if (!expense || expense.restaurantId !== ctx.restaurantId) {
          throw new PayError("not_found", 404);
        }
        // Ya bajo candado: si el gasto recibió proveedor entre tanto, su
        // abono va por el comprobante de egreso (otro intento, desde cero).
        if (expense.supplierId && !expense.recurring) throw new RetryWithFreshData("supplier_assigned");
        // Las plantillas no son un gasto real, no tienen saldo que pagar.
        if (expense.recurring) throw new PayError("wrong_status", 409);

        const payable = expensePayableCents(expense);
        const outstanding = payable - expense.paidCents;
        if (b.amountCents > outstanding) {
          throw new PayError("exceeds_balance", 400);
        }

        const paidAt = b.paidAt ? new Date(b.paidAt) : new Date();
        const payment = await readCents(tx.expensePayment.create({
          data: {
            restaurantId: ctx.restaurantId,
            expenseId: id,
            amountCents: b.amountCents,
            paidAt,
            accountCode: b.accountCode,
            note: b.note || null,
            createdById: session?.user?.id ?? null,
          },
        }));
        const newPaid = expense.paidCents + b.amountCents;
        const updated = await readCents(tx.expense.update({
          where: { id },
          data: {
            paidCents: newPaid,
            paidAt: newPaid >= payable ? paidAt : null,
          },
          include: { ...EXPENSE_INCLUDE, payments: { orderBy: { paidAt: "desc" } } },
        }));
        return { payment, expense: updated };
      }, EXPENSE_TX_OPTS);
      return NextResponse.json(result, { status: 201 });
    } catch (err) {
      if (err instanceof PayError) {
        return NextResponse.json({ error: err.code }, { status: err.status });
      }
      throw err;
    }
  };

  try {
    return await runExpenseTx(attempt);
  } catch (err) {
    if (err instanceof ExpenseBusyError) return NextResponse.json({ error: "expense_busy" }, { status: 409 });
    throw err;
  }
}

export const POST = secureApi(POSTHandler);
