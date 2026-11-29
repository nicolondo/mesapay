import { getTranslations } from "next-intl/server";
import { waiterCallLabel, waiterCallTablesWhere } from "@/lib/tables/waiterCallPlace";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { formatItemSelections } from "@/lib/modifiers";
import { getMeseroScope, meseroTableWhere } from "@/lib/meseroScope";
import { auth } from "@/auth";
import { isChargeBlockedForRole } from "@/lib/chargeControl";
import { CASH_METHODS, isReplaceablePending } from "@/lib/payments/methods";
import { terminalClaims } from "@/lib/payments/pendingRequests";
import { usableTerminalDevices } from "@/lib/payments/terminalAvailability";
import { canResolveTerminalCharge } from "@/lib/payments/terminalResolve";
import { toTerminalAttemptView } from "@/lib/payments/terminalAttempt";
import { asBreBState } from "@/lib/payments/breB/view";
import { ServeBoard } from "./ServeBoard";
import { staffPrintAccessFor } from "@/lib/print/staffPrint";

export const dynamic = "force-dynamic";

export default async function ServePage() {
  const tr = await getTranslations("serve");
  const tPlace = await getTranslations("orderPlace");
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) return <div className="p-6">{tr("noRestaurant")}</div>;

  const tenant = await db.restaurant.findUnique({ where: { id: restaurantId } });

  // If the current user is a `mesero` with assigned table numbers, narrow
  // every query below to those tables. Empty assignment / other roles =
  // no filter. The filter targets order.table.number which works whether
  // the table is dine-in (real number) or the pickup pseudo-table (-1).
  const scope = await getMeseroScope();
  // Control de caja: con "solo el administrador cobra" el mesero no ve las
  // acciones de plata del Salón (registrar efectivo, aprobar datáfono).
  const session = await auth();
  const chargeLocked = isChargeBlockedForRole(
    session?.user?.role,
    tenant?.adminOnlyCharge ?? false,
  );
  // Para un mesero siempre hay algo que filtrar: sus mesas y, con o sin
  // sección, nunca una factura manual (mesa `kind = manual`).
  const tableWhere = meseroTableWhere(scope);
  const tableFilter = tableWhere ? { table: tableWhere } : {};

  // Surface rounds with at least one ready-but-not-yet-served item.
  // That's what the waiter can actually pick up. For "together" mode
  // we still include the round so we can show a waiting state with how
  // many dishes the kitchen still has to finish.
  const [
    rounds,
    cashPending,
    terminalPending,
    waiterCalls,
    tableWaiterCalls,
    cancelledPending,
    devices,
    breBPending,
  ] = await Promise.all([
    db.round.findMany({
      where: {
        order: {
          restaurantId,
          // IMPORTANTE: incluimos órdenes pagas. Si el cliente paga
          // antes de que le sirvan TODO (caso común — paga apenas se
          // sentó o pidió la cuenta antes de que la cocina terminara),
          // los items siguen kitchenState=ready + servedAt=null y el
          // mesero TIENE que entregarlos. Antes excluíamos "paid" y
          // se perdían del Salón. Sólo excluimos "cancelled" — ahí sí
          // el food se tira, no se entrega.
          status: { not: "cancelled" },
          ...tableFilter,
        },
        items: {
          some: { kitchenStatus: "ready", servedAt: null, cancelledAt: null },
        },
      },
      include: {
        order: { include: { table: true } },
        items: {
          where: { cancelledAt: null },
          orderBy: { id: "asc" },
          include: { menuItem: { select: { modifiers: true } } },
        },
      },
      orderBy: { readyAt: "asc" },
    }),
    db.payment.findMany({
      where: {
        // Efectivo pedido desde la mesa: cash, o demo_cash si el pending se
        // creó antes de que existiera cash.
        method: { in: [...CASH_METHODS] },
        status: "pending",
        order: {
          restaurantId,
          status: { notIn: ["paid", "cancelled"] },
          ...tableFilter,
        },
      },
      include: {
        order: { include: { table: true } },
      },
      orderBy: { createdAt: "asc" },
    }),
    // Datáfono requests waiting for the operator/cashier to push the
    // amount to the actual terminal. Same urgency as cash requests.
    // Incluye tanto Kushki Smart POS como datáfono externo del
    // comercio — el card distingue por payment.method al renderizar.
    db.payment.findMany({
      where: {
        method: { in: ["kushki_card_terminal", "external_terminal"] },
        status: "pending",
        order: {
          restaurantId,
          status: { notIn: ["paid", "cancelled"] },
          ...tableFilter,
        },
      },
      include: { order: { include: { table: true } } },
      orderBy: { createdAt: "asc" },
    }),
    db.order.findMany({
      where: {
        restaurantId,
        needsWaiter: true,
        status: { notIn: ["paid", "cancelled"] },
        ...tableFilter,
      },
      include: { table: true },
      orderBy: { waiterCalledAt: "asc" },
    }),
    // Llamadas PRE-orden (cliente escaneó QR pero no pidió todavía).
    // Pending = waiterCalledAt != null && (ack null || ack < called).
    // Aplica el mesero-scope igual que las otras señales del Salón.
    db.table.findMany({
      where: {
        restaurantId,
        // Se conservan las llamadas de recogida y de factura manual —el
        // endpoint del QR las acepta y el Salón ya las mostraba—; sólo
        // queda fuera el tiquete de caja, donde no hay nadie a quien
        // llamar (src/lib/tables/waiterCallPlace.ts).
        ...waiterCallTablesWhere,
        waiterCalledAt: { not: null },
        OR: [
          { waiterAckedAt: null },
          // Prisma no soporta column-vs-column comparison directo;
          // hacemos el filtro fino abajo en JS.
        ],
        ...(tableWhere ?? {}),
      },
      select: {
        id: true,
        number: true,
        label: true,
        kind: true,
        waiterCalledAt: true,
        waiterAckedAt: true,
      },
      orderBy: { waiterCalledAt: "asc" },
    }),
    // Cancelled rounds where the waiter still has to go tell the customer.
    db.round.findMany({
      where: {
        order: { restaurantId, ...tableFilter },
        status: "cancelled",
        cancellationAckedAt: null,
      },
      include: {
        order: { include: { table: true } },
        items: { orderBy: { id: "asc" } },
      },
      orderBy: { cancelledAt: "asc" },
    }),
    // Los datáfonos del comercio a los que se puede mandar un cobro ahora
    // (activos y, si son reales, con serial y Business-Code). Antes se usaba
    // siempre el primero: con dos equipos el cobro podía ir al equivocado.
    // Ahora quien cobra elige (con uno solo, va a ése).
    tenant ? usableTerminalDevices(tenant).then((r) => r.devices) : Promise.resolve([]),
    // Bre-B en curso que le toca al equipo: el QR que alguien del staff abrió
    // en su dispositivo, o uno que quedó sin confirmar. El QR que el comensal
    // paga solo desde su celular no necesita a nadie y no sale acá.
    db.payment.findMany({
      where: {
        method: "kushki_bre_b",
        status: "pending",
        OR: [{ collectedByUserId: { not: null } }, { reconciliationRequired: true }],
        order: {
          restaurantId,
          status: { notIn: ["paid", "cancelled"] },
          ...tableFilter,
        },
      },
      include: {
        order: { include: { table: true } },
        breBCharge: { select: { status: true, expiresAt: true } },
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  // Datáfono Kushki pendiente: ¿ya se envió al equipo (reclamo
  // `terminal:<id>`) o es sólo la solicitud? La tarjeta cambia: "Cobrar" /
  // "Cancelar solicitud" vs. "esperando resultado".
  const terminalClaimed = await terminalClaims(db, terminalPending);

  return (
    <ServeBoard
      tenantSlug={tenant!.slug}
      serviceMode={tenant!.serviceMode}
      rounds={rounds.map((r) => ({
        id: r.id,
        seq: r.seq,
        readyAt: r.readyAt ? r.readyAt.toISOString() : null,
        placedByName: r.placedByName,
        placedByRole: r.placedByRole,
        order: {
          id: r.order.id,
          shortCode: r.order.shortCode,
          tableNumber: r.order.table.number,
          tableKind: r.order.table.kind,
          servingMode: r.order.servingMode,
          orderType: r.order.orderType as "dineIn" | "pickup",
          pickupName: r.order.pickupName,
          customerName: r.order.customerName,
          etaMinutes: r.order.etaMinutes,
          readyEta: r.order.readyEta ? r.order.readyEta.toISOString() : null,
        },
        items: r.items.map((i) => ({
          id: i.id,
          qty: i.qty,
          name: i.nameSnapshot,
          modifiers: formatItemSelections(
            i.modifierSelections,
            i.menuItem?.modifiers,
          ),
          notes: i.notes ?? null,
          guestName: i.guestName ?? null,
          kitchenStatus: i.kitchenStatus,
          categoryKind: i.categoryKind,
          station: i.station,
          servedAt: i.servedAt ? i.servedAt.toISOString() : null,
        })),
      }))}
      cashPending={cashPending.map((p) => ({
        id: p.id,
        amountCents: p.amountCents,
        tipCents: p.tipCents,
        cashTenderCents: p.cashTenderCents,
        createdAt: p.createdAt.toISOString(),
        order: {
          id: p.order.id,
          shortCode: p.order.shortCode,
          tableNumber: p.order.table.number,
          tableKind: p.order.table.kind,
          orderType: p.order.orderType,
          pickupName: p.order.pickupName,
          customerName: p.order.customerName,
        },
      }))}
      waiterCalls={[
        ...waiterCalls.map((o) => ({
          id: o.id,
          // Per-order calls keep their shortCode. Table-level no
          // tienen una orden detrás, sólo identificación de la mesa.
          shortCode: o.shortCode,
          tableNumber: o.table.number,
          calledAt: (o.waiterCalledAt ?? o.updatedAt).toISOString(),
          scope: "order" as const,
        })),
        // Filtro en JS: pending = called && (ack < called). Mantener
        // mismas reglas que el endpoint /ack. La query ya devolvió
        // sólo rows con waiterAckedAt = null por el OR; los que
        // tienen ack viejo los descartamos acá.
        ...tableWaiterCalls
          .filter(
            (t) =>
              t.waiterCalledAt &&
              (!t.waiterAckedAt ||
                t.waiterAckedAt.getTime() <
                  (t.waiterCalledAt as Date).getTime()),
          )
          .map((t) => ({
            // Usamos "table:<id>" como discriminador para que el
            // ack handler sepa que tiene que pegarle al endpoint
            // de tables, no al de orders.
            id: `table:${t.id}`,
            shortCode: waiterCallLabel(t, tr, tPlace),
            tableNumber: t.number,
            calledAt: (t.waiterCalledAt as Date).toISOString(),
            scope: "table" as const,
          })),
      ]}
      cancelledPending={cancelledPending.map((r) => ({
        id: r.id,
        seq: r.seq,
        cancelledAt: r.cancelledAt ? r.cancelledAt.toISOString() : null,
        reason: r.cancellationReason ?? "",
        order: {
          id: r.order.id,
          shortCode: r.order.shortCode,
          tableNumber: r.order.table.number,
          tableKind: r.order.table.kind,
          orderType: r.order.orderType as "dineIn" | "pickup",
          pickupName: r.order.pickupName,
          customerName: r.order.customerName,
        },
        items: r.items.map((i) => ({
          id: i.id,
          qty: i.qty,
          name: i.nameSnapshot,
        })),
      }))}
      terminalPending={terminalPending.map((p) => ({
        id: p.id,
        method: p.method as "kushki_card_terminal" | "external_terminal",
        amountCents: p.amountCents,
        tipCents: p.tipCents,
        createdAt: p.createdAt.toISOString(),
        replaceable: isReplaceablePending(p, terminalClaimed.has(p.id)),
        pushedAt: terminalClaimed.get(p.id)?.createdAt.toISOString() ?? null,
        // Ya enviado: ¿sigue en curso, el equipo contestó que no, o no hubo
        // respuesta? Define si se ofrece reintentar / cancelar al instante.
        terminalAttempt: toTerminalAttemptView(terminalClaimed.get(p.id), p.reconciliationRequired),
        order: {
          id: p.order.id,
          shortCode: p.order.shortCode,
          tableNumber: p.order.table.number,
          tableKind: p.order.table.kind,
          orderType: p.order.orderType,
          pickupName: p.order.pickupName,
          customerName: p.order.customerName,
        },
      }))}
      breBPending={breBPending.map((p) => ({
        id: p.id,
        method: p.method,
        amountCents: p.amountCents,
        tipCents: p.tipCents,
        cashTenderCents: null,
        createdAt: p.createdAt.toISOString(),
        replaceable: false,
        reconciliationRequired: p.reconciliationRequired,
        breB: p.breBCharge
          ? { state: asBreBState(p.breBCharge.status), expiresAt: p.breBCharge.expiresAt?.toISOString() ?? null }
          : null,
        order: {
          id: p.order.id,
          shortCode: p.order.shortCode,
          tableNumber: p.order.table.number,
          tableKind: p.order.table.kind,
          orderType: p.order.orderType,
          pickupName: p.order.pickupName,
          customerName: p.order.customerName,
        },
      }))}
      devices={devices}
      chargeLocked={chargeLocked}
      canResolveTerminal={canResolveTerminalCharge(session?.user?.role)}
      staffPrint={staffPrintAccessFor(session?.user?.role)}
    />
  );
}
