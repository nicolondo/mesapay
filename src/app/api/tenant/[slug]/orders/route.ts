import { secureApi } from "@/lib/secureApi";
import { lockOrder } from "@/lib/orderLock";
import { assertOrderNotInvoicedInTx } from "@/lib/orders/invoicedOrder";
import { recomputeOrderLinesInTx } from "@/lib/orders";
import { shortCode } from "@/lib/shortCode";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { getDiner } from "@/lib/dinerSession";
import { getActiveContext } from "@/lib/activeRestaurant";
import { resolvePlacedBy, roundPlacedByData } from "@/lib/orders/placedBy";
import { publishOrderEvent } from "@/lib/events";
import { isAutoReadyStation, resolveStation } from "@/lib/prep";
import { autoFireRoundInTx } from "@/lib/kds/autoFire";
import { notifyAutoFiredTickets } from "@/lib/kds/autoFireTickets";
import { notifyMeserosIfReviewNeeded } from "@/lib/orderReviewNotify";
import {
  computeSelectionsPriceDelta,
  normalizeModifiers,
} from "@/lib/modifiers";
import { dinerBenefit } from "@/lib/dinerDiscount";
import { applyCustomerDiscount } from "@/lib/customerDiscount";
import { roundItemMaxQty } from "@/lib/orders/roundLimits";
import { freeLineFits } from "@/lib/freeLineLimit";
import { posAccess, posDenied } from "@/lib/pos/posPolicy";
import { roundBodyHash } from "@/lib/pos/posRoundToken";
import { ORDER_INVOICED, OrderInvoicedError } from "@/lib/orders/orderInvoicedError";

const itemSchema = (maxQty: number) => z.object({
  menuItemId: z.string().min(1),
  qty: z.number().int().min(1).max(maxQty),
  // A radio modifier's value is the chosen option label (string).
  // A checkbox modifier's value is an array of zero or more labels.
  // The server validates types and ignores unknown options.
  selections: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional(),
  notes: z.string().max(240).optional(),
});

const createSchema = (maxQty: number) => z.object({
  tableId: z.string().min(1),
  items: z.array(itemSchema(maxQty)).min(1).max(100),
  // If omitted, create a new order. Otherwise add a new round to an existing order.
  orderId: z.string().optional(),
  // Display name of the guest sending the round. Shown in the shared bill
  // so every diner at the table can see who ordered what.
  guestName: z.string().trim().min(1).max(40).optional(),
  // Serving preference. Only honoured on the first round (when the order is
  // created); subsequent rounds inherit the existing order's mode.
  servingMode: z.enum(["asReady", "together"]).optional(),
  // IDEMPOTENCIA, SÓLO EN LOS TIQUETES DE CAJA. Un token por INTENTO de
  // envío: si esa cuenta ya tiene una ronda con él y el cuerpo coincide,
  // se devuelve esa en vez de crear otra, así un reintento tras perder la
  // respuesta no duplica los platos.
  //
  // Acá se acepta SIN VALIDAR a propósito. El esquema corre antes de
  // saber de qué mesa se trata, así que validarlo acá hacía que una mesa
  // del salón rechazara con 400 un campo que `origin/main` ignoraba sin
  // mirarlo —y eso le pasaba también a los comercios con la caja
  // apagada—. La forma se comprueba dentro de la rama POS; fuera de
  // ella el campo no se lee ni se guarda.
  roundToken: z.unknown().optional(),
});

/** La forma que sí se exige, pero sólo en un tiquete de caja. */
const posRoundToken = z.string().trim().min(8).max(64);



async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  const tenant = await db.restaurant.findUnique({ where: { slug } });
  if (!tenant) return NextResponse.json({ error: "unknown tenant" }, { status: 404 });

  // Comensal con sesión EN ESTE COMERCIO. El tenant se resuelve primero a
  // propósito: la identidad del comensal no existe fuera de un restaurante.
  // Antes esto era `getViewer()`, que caía al JWT de NextAuth y terminaba
  // enlazando la cuenta al mesero o al platform_admin que había abierto la
  // carta con su propia sesión — en producción la mayoría de las órdenes
  // "con comensal" eran justamente eso.
  const diner = await getDiner(tenant.id);
  // Quién MONTA la ronda. Si detrás del request hay PERSONAL del comercio
  // (el mesero tomando el pedido desde la carta con su sesión, el
  // administrador, un admin impersonando el local), la ronda queda a su
  // nombre para que en cocina sepan quién la montó. Pedido del comensal
  // desde su celular: null, como siempre.
  const placedBy = resolvePlacedBy(await getActiveContext(), tenant.id);

  const body = await req.json().catch(() => null);
  const maxQty = roundItemMaxQty(placedBy !== null);
  const parsed = createSchema(maxQty).safeParse(body);
  if (!parsed.success) {
    const quantityExceeded = parsed.error.issues.some(
      (issue) => issue.code === "too_big" && issue.path[0] === "items" && issue.path[2] === "qty",
    );
    if (quantityExceeded) {
      return NextResponse.json({ error: "quantity_limit_exceeded", maxQty }, { status: 400 });
    }
    return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  }

  const table = await db.table.findUnique({ where: { id: parsed.data.tableId } });
  if (!table || table.restaurantId !== tenant.id) {
    return NextResponse.json({ error: "invalid table" }, { status: 400 });
  }
  // FACTURA MANUAL: la cuenta vive en una mesa oculta `kind = manual` (ver
  // src/lib/manualInvoice.ts). Es un documento, no un pedido a preparar:
  // sus platos nacen servidos, como una línea libre, y nunca llegan al
  // tablero de cocina ni a las impresoras.
  const isManual = table.kind === "manual";
  // TIQUETE DE CAJA (POS de mostrador): sus platos SÍ van a cocina —a
  // diferencia de una factura manual— pero la ronda es PREPAGO, también
  // en un restaurante de mesas: en la caja se cobra antes de preparar.
  // Nace "open" y la suelta `activateOpenRounds` al aprobarse el cobro,
  // igual que en un comercio de mostrador. Ver src/lib/pos/posTicket.ts.
  const isPosTicket = table.kind === "pos";

  // TIQUETE DE CAJA: esta ruta la comparten el comensal, el mesero y la
  // caja, y su guard genérico sólo pregunta por el acceso al comercio y a
  // la mesa. Para una fila `pos` eso no alcanza: con la caja APAGADA, o
  // desde un rol que ni siquiera puede abrir la pantalla, la fila ya
  // existente seguía aceptando platos. Acá se le aplica la MISMA política
  // que a la caja, y se exige que la cuenta sea el tiquete que abrió el
  // pool — una fila `pos` nunca estrena cuenta por este camino.
  // El resto de las mesas no pasa por nada de esto.
  if (isPosTicket) {
    const access = await posAccess(tenant.id);
    if (posDenied(access)) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }
    if (!parsed.data.orderId) {
      return NextResponse.json({ error: "pos_ticket_required" }, { status: 403 });
    }
  }

  // El token SÓLO existe para la caja. Fuera de ahí ni se mira.
  let roundToken: string | undefined;
  if (isPosTicket && parsed.data.roundToken !== undefined) {
    const token = posRoundToken.safeParse(parsed.data.roundToken);
    if (!token.success) {
      return NextResponse.json({ error: "invalid payload" }, { status: 400 });
    }
    roundToken = token.data;
  }
  const bodyHash = roundToken ? roundBodyHash(parsed.data.items) : null;
  /**
   * LA MARCA DEL PROTOCOLO. Toda respuesta emitida DESPUÉS de haber
   * consultado el token la lleva; lo que sale antes —`secureApi`, el
   * control de comercio, la política de la caja, el zod— no.
   *
   * Es lo que le permite al cajero distinguir «este intento no escribió»
   * de «no sé qué pasó con el anterior»: un 403 por sesión caducada no
   * dice nada del envío que se perdió, y tomarlo por rechazo acabó
   * cobrando dos veces. Sólo existe en la caja: sin token no hay marca,
   * así que el resto de las mesas responde exactamente como antes.
   */
  const marked = <T extends Record<string, unknown>>(
    body: T,
    /**
     * `final`: lo que ya no puede cambiar — la ronda creada, el replay y
     * el conflicto de huella. Resuelve el lote siempre.
     *
     * `attempt`: un rechazo que depende de un estado MUTABLE (un plato
     * que se agotó, la cuenta que se cerró o se facturó). Se vio
     * después del token, pero el servidor no puede prometer que el
     * intento anterior —que quizá sigue corriendo— no vaya a confirmar
     * después. En un reintento no resuelve nada; en un primer intento
     * sí, porque ahí no hay nada anterior que pueda contradecirlo.
     */
    kind: "final" | "attempt",
  ) => (roundToken ? { ...body, tokenChecked: kind } : body);

  // ¿ESTE INTENTO YA SE GUARDÓ? Se resuelve ANTES de mirar el catálogo y
  // antes de exigir que la cuenta siga abierta: un reintento legítimo no
  // puede fallar porque entretanto alguien marcó agotado el plato que ya
  // está guardado, ni porque la cuenta acabe de cobrarse. Identidad y
  // pertenencia ya están comprobadas arriba.
  if (roundToken && parsed.data.orderId) {
    const already = await db.round.findFirst({
      where: {
        clientToken: roundToken,
        orderId: parsed.data.orderId,
        order: { restaurantId: tenant.id, tableId: table.id },
      },
      select: {
        seq: true,
        clientBodyHash: true,
        order: { select: { id: true, shortCode: true } },
      },
    });
    if (already) {
      // El MISMO token con OTRO cuerpo no es un reintento: es un envío
      // nuevo que reusó la clave. Devolver 200 le daría al cajero por
      // guardada comida que la base nunca recibió. Se comparan HUELLAS:
      // una ronda de caja sin huella no puede existir, así que si falta
      // tampoco se confirma nada.
      if (already.clientBodyHash !== bodyHash) {
        return NextResponse.json(marked({ error: "round_token_conflict" }, "final"), { status: 409 });
      }
      // El único efecto posterior al commit de una ronda de caja es este
      // aviso (la comanda y el marchado esperan al pago), así que se
      // vuelve a publicar: es idempotente y deja los tableros al día.
      publishOrderEvent(tenant.id, { type: "order.updated", orderId: already.order.id });
      return NextResponse.json(
        marked(
          {
            orderId: already.order.id,
            shortCode: already.order.shortCode,
            roundSeq: already.seq,
            replayed: true,
          },
          "final",
        ),
      );
    }
  }

  // Resolve menu items + prices (snapshot at order time)
  const menuIds = Array.from(new Set(parsed.data.items.map((i) => i.menuItemId)));
  const menuItems = await db.menuItem.findMany({
    where: { id: { in: menuIds }, restaurantId: tenant.id, available: true },
    include: {
      category: {
        select: { kind: true, prepStation: true, barSubStation: true },
      },
    },
  });
  const menuById = new Map(menuItems.map((m) => [m.id, m]));
  if (menuById.size !== menuIds.length) {
    return NextResponse.json(marked({ error: "invalid items" }, "attempt"), { status: 400 });
  }
  // Precio real del catálogo y modificadores, nunca el total del navegador.
  const pricedItems = parsed.data.items.map((item) => {
    const menuItem = menuById.get(item.menuItemId)!;
    const delta = computeSelectionsPriceDelta(normalizeModifiers(menuItem.modifiers), item.selections);
    return { ...item, effectivePrice: Math.max(0, menuItem.priceCents + delta) };
  });
  const addedAmountCents = pricedItems.reduce((sum, item) => sum + item.effectivePrice * item.qty, 0);

  /**
   * LA FACTURA YA EMITIDA es un rechazo DEFINITIVO y posterior a la
   * consulta del token: la cuenta no admite más platos, y el lote tiene
   * que poder volver al carrito para pasarlo a un tiquete nuevo. Sin
   * esto lo resolvía `secureApi`, sin la marca, y la caja se quedaba
   * congelada repitiendo el mismo 409. Fuera de la caja no cambia nada:
   * el error sigue subiendo tal cual.
   */
  let result;
  try {
    result = await db.$transaction(async (tx) => {
    if (parsed.data.orderId) await lockOrder(tx, parsed.data.orderId);

    // EL MISMO ENVÍO OTRA VEZ — LO PRIMERO, con la cuenta ya bloqueada y
    // ANTES de mirar su estado. Si el token de este intento ya dejó una
    // ronda, se devuelve esa: nada se crea, nada se recalcula y no se
    // vuelve a imprimir ni a avisar.
    //
    // El orden importa: comprobando antes el estado, dos llamadas
    // intercaladas del mismo intento podían devolver `order_closed`
    // mientras la otra creaba la ronda, y el cajero recibía un rechazo
    // que contradecía lo que acababa de guardarse.
    if (parsed.data.orderId && roundToken) {
      const already = await tx.round.findFirst({
        where: {
          orderId: parsed.data.orderId,
          clientToken: roundToken,
          order: { restaurantId: tenant.id, tableId: table.id },
        },
        include: { order: true },
      });
      if (already) {
        if (already.clientBodyHash !== bodyHash) return "token_conflict" as const;
        return {
          order: already.order,
          round: already,
          roundItems: [],
          fired: [],
          replayed: true,
        };
      }
    }

    let order = parsed.data.orderId
      ? await tx.order.findUnique({ where: { id: parsed.data.orderId } })
      : null;
    if (parsed.data.orderId && (!order || ["paid", "cancelled", "paying"].includes(order.status))) return null;
    if (order && (order.restaurantId !== tenant.id || order.tableId !== table.id)) {
      return null;
    }
    // Cuenta ya facturada (factura antes de cobrar): no se le suman platos.
    // 409 `order_invoiced` (secureApi) — lo nuevo va en otra cuenta.
    if (order) await assertOrderNotInvoicedInTx(tx, order.id);
    // Mismo techo cobrable que las líneas libres, incluida la reserva para
    // propina. Se comprueba bajo el bloqueo de la cuenta y ANTES de crear
    // la orden/ronda: cantidades altas no pueden desbordar los Int de la DB.
    if (!freeLineFits({
      subtotalCents: order?.subtotalCents ?? 0,
      taxCents: order?.taxCents ?? 0,
      tipCents: order?.tipCents ?? 0,
    }, { amountCents: addedAmountCents, taxKind: null, taxPct: null })) {
      return "amount_limit" as const;
    }
    // Se pacta una sola vez, al abrir. Otra ronda no sustituye al titular,
    // no relee la tasa ni reinstala un descuento retirado por el personal.
    const benefit = !order && diner
      ? await dinerBenefit(tx, tenant.id, diner.id, !placedBy && table.kind === "standard" ? diner.sessionId : undefined)
      : null;
    if (!order) {
      // Counter-mode tenants (food trucks, mostrador) have no
      // mains-together flow — force "asReady" regardless of what the
      // client sends, since the picker is hidden there.
      const servingMode =
        tenant.serviceMode === "counter"
          ? "asReady"
          : parsed.data.servingMode ?? "asReady";
      order = await tx.order.create({
        data: {
          restaurantId: tenant.id,
          tableId: table.id,
          dinerId: diner?.id,
          status: "open",
          shortCode: shortCode(),
          servingMode,
          locale: await getLocale(),
          // Snapshot del porcentaje pactado al abrir la cuenta. El valor en
          // pesos se calcula abajo, cuando ya se conoce el subtotal.
          discountPct: benefit?.discountPct ?? null,
        },
      });
    }

    const existingRounds = await tx.round.aggregate({ where: { orderId: order.id }, _max: { seq: true } });
    // PREPAGO — la ronda nace "open" para que el tablero de cocina (que
    // filtra placed/in_kitchen/ready) no la vea hasta que el pago la
    // suelte (`activateOpenRounds`). Son prepago dos cosas: el comercio
    // entero cuando atiende en mostrador (food trucks, cafeterías), y un
    // tiquete de caja suelto, aunque el comercio sea de mesas.
    const isPrepaid = tenant.serviceMode === "counter" || isPosTicket;
    const now = new Date();
    // Una ronda de factura manual nace ya entregada: ninguna estación la
    // toca y el Salón (que busca "listo sin entregar") no la ve.
    const round = await tx.round.create({
      data: {
        orderId: order.id,
        seq: (existingRounds._max.seq ?? 0) + 1,
        status: isManual ? "served" : isPrepaid ? "open" : "placed",
        readyAt: isManual ? now : undefined,
        clientToken: roundToken ?? null,
        clientBodyHash: bodyHash,
        ...roundPlacedByData(placedBy),
      },
    });

    for (const it of pricedItems) {
      const mi = menuById.get(it.menuItemId)!;
      // En una factura manual nadie prepara nada: estación "counter", el
      // mismo sello técnico que una línea libre (order-items/route.ts).
      const station = isManual
        ? "counter"
        : resolveStation(mi.prepStation, mi.category.prepStation);
      // Counter items (and bar items when the restaurant has no dedicated
      // bartender) skip the prep stage entirely — they're already ready
      // the moment the round is sent. The waiter sees them in their serve
      // list with the appropriate "Refri / Bar" pill.
      const autoReady = isManual || isAutoReadyStation(station, tenant.hasBar);
      // Snapshot the bar sub-station (e.g. "Cocteles") so the bar board
      // can filter tabs without re-resolving. Only meaningful for bar
      // items in a restaurant that defined sub-stations.
      const barSubStation =
        station === "bar" && tenant.barSubStations.length > 0
          ? (mi.category.barSubStation ?? null)
          : null;
      // Effective price = base + sum of selected modifier deltas. We
      // recompute server-side so a tampered cart can't undercharge.
      await tx.orderItem.create({
        data: {
          orderId: order.id,
          roundId: round.id,
          menuItemId: mi.id,
          qty: it.qty,
          nameSnapshot: mi.name,
          priceCentsSnapshot: it.effectivePrice,
          categoryKind: mi.category.kind,
          station,
          barSubStation,
          prepMinutesSnapshot: mi.prepMinutes,
          kitchenStatus: autoReady ? "ready" : "placed",
          // Servido de nacimiento: así no queda pendiente en ninguna cola
          // del personal. Es un sello técnico, no comida entregada — el
          // gate de "ya servido" al cancelar lo sabe (order-items/[id]).
          servedAt: isManual ? now : undefined,
          modifierSelections: it.selections ?? undefined,
          notes: it.notes,
          guestName: parsed.data.guestName,
        },
      });
    }

    // Recalculate subtotal / total
    const items = await tx.orderItem.findMany({ where: { orderId: order.id } });


    // If every item in this round was auto-ready (counter / bar-without-
    // bartender), the round is already done — no station ever has to
    // touch it. Mark it ready right now so the waiter sees it in their
    // serve queue without anyone having to click "listo".
    const roundItems = items.filter((i) => i.roundId === round.id);
    if (
      !isPrepaid &&
      !isManual &&
      roundItems.length > 0 &&
      roundItems.every((i) => i.kitchenStatus === "ready")
    ) {
      await tx.round.update({
        where: { id: round.id },
        data: { status: "ready", readyAt: new Date() },
      });
    }

    // Marchado automático: las estaciones configuradas marchan solas sus
    // ítems "placed" en este mismo instante (in_kitchen + cronómetro +
    // recálculo de la ronda). La comanda se imprime DESPUÉS del commit
    // (abajo). Una ronda prepaga (counter) nace "open" y se marcha recién
    // al activarse con el pago — ver activateOpenRounds. Sin auto-fire en
    // ninguna estación no lee ni escribe nada. Una factura manual tampoco
    // marcha: no hay nada que preparar ni comanda que imprimir.
    const fired =
      isPrepaid || isManual
        ? []
        : await autoFireRoundInTx(tx, {
            roundId: round.id,
            flags: tenant,
            now,
          });
    // Una factura manual queda "served" (todo entregado de nacimiento);
    // si ya estaba en cobro o cerrada no se toca.
    const manualServed =
      isManual && ["open", "placed", "in_kitchen", "ready"].includes(order.status);
    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        // Una cuenta prepaga sigue "open" hasta que el cobro la marque
        // pagada: no puede llegar a cocina antes de que entre la plata.
        status: manualServed
          ? "served"
          : isPrepaid
            ? order.status
            : order.status === "open"
              ? "placed"
              : order.status,
        placedAt:
          isPrepaid && !isManual ? order.placedAt : (order.placedAt ?? now),
        servedAt: manualServed ? (order.servedAt ?? now) : undefined,
      },
    });
    let recalculated = await recomputeOrderLinesInTx(tx, updated.id);
    if (benefit?.customer) {
      await applyCustomerDiscount(tx, updated.id, tenant.id, benefit.customer, "diner");
      recalculated = await tx.order.findUniqueOrThrow({ where: { id: updated.id } });
    }
    return { order: recalculated, round, roundItems, fired, replayed: false };
    });
  } catch (error) {
    if (roundToken && error instanceof OrderInvoicedError) {
      return NextResponse.json(marked({ error: ORDER_INVOICED }, "attempt"), { status: 409 });
    }
    throw error;
  }

  if (result === "amount_limit") {
    return NextResponse.json(marked({ error: "order_amount_limit_exceeded" }, "attempt"), { status: 400 });
  }
  if (result === "token_conflict") {
    return NextResponse.json(marked({ error: "round_token_conflict" }, "final"), { status: 409 });
  }
  if (!result) return NextResponse.json(marked({ error: "order_closed" }, "attempt"), { status: 409 });

  // Reenvío del mismo intento: la ronda ya estaba, no cambió nada. Se
  // responde igual que la primera vez y se salta todo el efecto de
  // borde — imprimir la comanda dos veces es peor que no imprimirla.
  if (result.replayed) {
    publishOrderEvent(tenant.id, { type: "order.updated", orderId: result.order.id });
    return NextResponse.json(
      marked(
        {
          orderId: result.order.id,
          shortCode: result.order.shortCode,
          roundSeq: result.round.seq,
          replayed: true,
        },
        "final",
      ),
    );
  }

  publishOrderEvent(tenant.id, { type: "order.updated", orderId: result.order.id });

  // Printing fires on placed → in_kitchen for both stations (see
  // operator/order-items PATCH route). At round-arrival the boards just
  // update; no ticket prints until someone clicks "Empezar" — unless the
  // station is set to auto-fire, in which case the transition already
  // happened inside the tx and the ticket goes out right now.
  await notifyAutoFiredTickets({
    restaurantId: tenant.id,
    orderId: result.order.id,
    rounds: [{ roundId: result.round.id, groups: result.fired }],
  });

  // Ronda del COMENSAL sobre una cuenta que ya existía: si dispara un aviso
  // «Revisar» (descuento de un cliente puesto antes, cobro rechazado, horas
  // sin rondas), él no puede decidir — se avisa a los meseros de la mesa.
  // El personal recibe el aviso en pantalla ANTES de confirmar su ronda.
  if (!placedBy && parsed.data.orderId && !isManual && table.number >= 0) {
    void notifyMeserosIfReviewNeeded({
      restaurantId: tenant.id,
      orderId: result.order.id,
      roundPlacedAt: result.round.placedAt,
    });
  }

  return NextResponse.json(
    marked(
      {
        orderId: result.order.id,
        shortCode: result.order.shortCode,
        roundSeq: result.round.seq,
      },
      "final",
    ),
  );
}

export const POST = secureApi(POSTHandler);
