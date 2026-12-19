import { purgeCrmCredentials } from "@/lib/crm/mcp/maintenance";
import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { sweepUnconsumedOrders } from "@/lib/erp/consumption";
import type { PaymentMethod } from "@prisma/client";
import { isReplaceablePending } from "@/lib/payments/methods";
import { terminalClaimedIds } from "@/lib/payments/pendingRequests";
import { sweepBreBCharges } from "@/lib/payments/breB/service";

export const dynamic = "force-dynamic";

/** Métodos cuyo pendiente viejo puede ser plata en vuelo en un proveedor. */
const STALE_PROVIDER_METHODS: readonly PaymentMethod[] = ["kushki_card", "kushki_apple_pay", "kushki_card_terminal", "kushki_pse", "kushki_bre_b"];

/**
 * Cron de respaldo del consumo automático de inventario (ERP A4).
 *
 * El disparo principal es el hook de `order.paid` en el bus de eventos;
 * este barrido cubre caídas del proceso, deploys a mitad de pago y
 * cualquier path que marque la orden pagada sin publicar el evento.
 * Idempotente (claim en consumeOrderStock) — correrlo de más no duplica.
 *
 * Auth y verbo iguales a los otros crons (x-cron-secret + POST). Lo
 * dispara el timer `mesapay-stock-consumption` (docs/cron/), cada 10 min.
 *
 * También es el barrido de 30 minutos de los cobros con proveedor: marca
 * `reconciliationRequired` en los pendientes viejos para que Pagos ofrezca
 * conciliarlos.
 *
 * Y el barrido de Bre-B: los QR vencidos que nadie está mirando se consultan
 * en Kushki y se cierran (o se saldan, si se pagaron), para que una cuenta
 * no quede bloqueada por un QR abandonado. Va ANTES del barrido de 30
 * minutos: lo que Kushki ya resolvió no llega a conciliación.
 */
async function POSTHandler(req: Request) {
  const secret = req.headers.get("x-cron-secret");
  const expected = process.env.CRON_SECRET ?? "";
  if (!expected || secret !== expected) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const summary = await sweepUnconsumedOrders();
  await db.rateLimitBucket.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await db.platformEvent.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 7 * 86400_000) } } });
  // El original puede contener PII. Conservar estado e idempotencia, nunca el cuerpo indefinidamente.
  await db.rappiOrder.updateMany({ where: { firstNameEnc: { not: null }, createdAt: { lt: new Date(Date.now() - 7 * 86400_000) } }, data: { firstNameEnc: null } }).catch(() => console.error("rappi_purge_failed"));
  await db.rappiEvent.updateMany({
    where: { rawEnc: { not: null }, receivedAt: { lt: new Date(Date.now() - 7 * 86400_000) } },
    data: { rawEnc: null },
  }).catch(() => console.error("rappi_purge_failed"));
  await purgeCrmCredentials().catch(error => {
    console.error("crm_oauth_purge_failed", { error: error instanceof Error ? error.name : "unknown" });
  });
  // Bre-B: nunca tumba el resto del cron (Kushki puede no responder).
  const breB = await sweepBreBCharges().catch((err) => {
    console.error("[cron] bre-b sweep failed", err instanceof Error ? err.name : "unknown");
    return { checked: 0, resolved: 0 };
  });
  // A process can die after the provider accepts, before the local result commits.
  const staleAt = new Date(Date.now() - 30 * 60_000);
  const operations = await db.financialOperation.findMany({ where: { status: "pending", createdAt: { lt: staleAt } }, select: { key: true, paymentId: true }, take: 500 });
  // Pagos con proveedor que llevan 30 min pendientes: a conciliación. Un
  // datáfono Kushki que NUNCA se empujó al equipo (sin reclamo
  // `terminal:<id>` ni providerRef) no tiene plata en vuelo: es una
  // solicitud, se cancela o se reemplaza, no se concilia.
  const stale = await db.payment.findMany({
    where: { status: "pending", reconciliationRequired: false, method: { in: [...STALE_PROVIDER_METHODS] }, createdAt: { lt: staleAt } },
    select: { id: true, method: true, status: true, providerRef: true },
    take: 500,
  });
  const claimed = await terminalClaimedIds(db, stale);
  const uncertain = stale.filter(p => !isReplaceablePending(p, claimed.has(p.id))).map(p => p.id);
  await db.$transaction(async tx => {
    await tx.financialOperation.updateMany({ where: { key: { in: operations.map(o => o.key) }, status: "pending" }, data: { status: "uncertain" } });
    await tx.payment.updateMany({ where: {
      OR: [
        { id: { in: operations.map(o => o.paymentId) }, refundReservedCents: { gt: 0 } },
        { id: { in: uncertain }, status: "pending" },
      ],
    }, data: { reconciliationRequired: true } });
  });
  const reconciliationRequired = await db.payment.count({ where: { reconciliationRequired: true } });
  return NextResponse.json({ ...summary, reconciliationRequired, breB });
}

export const POST = secureApi(POSTHandler);
