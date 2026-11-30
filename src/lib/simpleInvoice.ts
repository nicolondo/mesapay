import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { sendEmail } from "@/lib/mailer";
import {
  isIssuedBeforePayment,
  renderInvoiceEmail,
  type InvoiceSnapshot,
} from "@/lib/invoice";
import { orderTaxTotals, type SalesTaxKind } from "@/lib/salesTax";
import { discountInLinesOf, saleLines } from "@/lib/dian/discountedLines";
import { tipBaseOfSale } from "@/lib/tipBase";
import { tipBasePolicyFor } from "@/lib/tips";
import { enqueueInvoicePrintSafe } from "@/lib/print/invoiceQueue";
import { isPosTableKind } from "@/lib/pos/posPrepaid";
import { resolvePosSettings } from "@/lib/pos/posSettings";
import { loadInvoicePaymentDetails } from "@/lib/print/invoicePayments";
import { invoicePrintArgs } from "@/lib/print/routing";
import { MANUAL_TABLE_LABEL } from "@/lib/manualInvoice";
import { formatItemSelections } from "@/lib/modifiers";

/**
 * Datos del cliente para una factura personalizada. Dirección, ciudad y
 * departamento son opcionales: la solicitud ya no los pide y sólo vienen
 * en solicitudes viejas.
 */
export type InvoiceCustomer = {
  name: string;
  docType: string; // CC | CE | NIT | PA
  docNumber: string;
  address?: string | null;
  city?: string | null;
  department?: string | null;
};

export type IssueSimpleInvoiceResult =
  | {
      ok: true;
      invoiceId: string;
      invoiceUrl: string;
      invoiceNumber: number;
      snapshot: InvoiceSnapshot;
      email: string | null;
      locale: string | null;
      alreadyIssued: boolean;
    }
  | { ok: false; error: "not_found" | "order_not_paid" | "order_closed" };

export function invoiceUrlFor(id: string): string {
  const base = env.APP_PUBLIC_BASE_URL ?? "https://mesapay.co";
  return `${base.replace(/\/$/, "")}/factura/${id}`;
}

/** Un porcentaje de propina válido para guardar en el snapshot (0–100, entero). */
function isTipPct(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100;
}

/**
 * Emite (o devuelve, idempotente) la factura simple imprimible de una orden
 * pagada. Fuente ÚNICA de la numeración + snapshot — la usan la tirilla
 * genérica (consumidor final) y la factura personalizada (con datos del
 * cliente). El envío de correo lo hace el caller (varía por flujo).
 *
 * Acá adentro sí se encola la IMPRESIÓN en la impresora de facturas del
 * local, justamente porque este es el único punto por el que pasan todos
 * los flujos. Es best-effort: ver `print/invoiceQueue.ts`. Con el módulo
 * `einvoicing` la cola NO imprime desde acá (trigger "paid"): lo que sale
 * es la factura electrónica, cuando la DIAN la acepta.
 *
 * ── Factura ANTES de cobrar (`beforePayment`) ───────────────────────────
 * "Imprimir factura" desde la mesa o el cobro, cuando el comensal la pide y
 * todavía no se sabe cómo va a pagar (`src/lib/preInvoice.ts`). Emite sobre
 * una cuenta abierta: numera y congela la cuenta TAL COMO ESTÁ (ítems
 * cubiertos en `orderItemIds`, ver `orders/invoicedOrder.ts`) y no encola
 * papel — de eso se encarga quien la pidió, que tiene que contarle al staff
 * por dónde salió. Cuando después se cobra (con lo que sea), el riel del
 * cobro llega acá, encuentra esta factura y la devuelve tal cual: ni otra
 * factura, ni otro número, ni otra hoja.
 */
export async function issueSimpleInvoice(opts: {
  tenantId: string;
  orderId: string;
  email?: string | null;
  customer?: InvoiceCustomer | null;
  /** Emitir sobre la cuenta ABIERTA, antes de cobrar. Ver arriba. */
  beforePayment?: boolean;
  /**
   * Antes de cobrar: la propina elegida en el cobro (0 = «Sin propina»).
   * Queda en el snapshot (`suggestedTipPct`); ausente = la sugerida de
   * siempre.
   */
  suggestedTipPct?: number | null;
}): Promise<IssueSimpleInvoiceResult> {
  const order = await db.order.findUnique({
    where: { id: opts.orderId },
    include: {
      table: true,
      // Los interruptores del POS, para el tiquete de una venta de caja.
      // Van en el `include` que ya existe: ni una consulta más.
      restaurant: {
        select: {
          posEnabled: true,
          posTipSuggested: true,
          posPrintTicket: true,
          serviceMode: true,
        },
      },
      // Mismo criterio de "item vivo" que `syncOrderSubtotalFromLiveItems`:
      // sin cancelar Y sin ronda cancelada. Antes sólo miraba `cancelledAt`,
      // así que los platos de una ronda cancelada se imprimían en la tirilla
      // aunque el subtotal (que sí los excluye) no los cobrara.
      items: {
        where: {
          cancelledAt: null,
          OR: [{ roundId: null }, { round: { status: { not: "cancelled" } } }],
        },
        orderBy: { id: "asc" },
        // La definición de los modificadores, para guardarlos LEGIBLES en
        // el snapshot ("Término: Medio"): es lo que distingue dos líneas
        // del mismo plato al agruparlas en el papel.
        include: { menuItem: { select: { modifiers: true } } },
      },
      simpleInvoice: true,
    },
  });
  if (!order || order.restaurantId !== opts.tenantId) {
    return { ok: false, error: "not_found" };
  }

  /**
   * TIQUETE DE CAJA: lo decide el interruptor del POS, no el general de
   * facturas del comercio. Una cafetería puede querer papel en cada
   * venta de mostrador sin imprimir cada factura de mesa, y al revés.
   * Para cualquier otra cuenta va `undefined` y manda el comercio, que
   * es exactamente lo de hoy.
   */
  const posAutoPrint = isPosTableKind(order.table?.kind)
    ? resolvePosSettings(order.restaurant).printTicket
    : undefined;

  // Idempotencia — ya emitida antes: devolvemos esa (no re-numeramos). Va
  // ANTES de mirar si está pagada: una factura emitida antes de cobrar es
  // LA factura de la cuenta, y el cobro que llega después la reutiliza.
  if (order.simpleInvoice) {
    const snapshot = order.simpleInvoice
      .snapshot as unknown as InvoiceSnapshot;
    // Se vuelve a intentar el encolado a propósito: si la primera vez la
    // impresora de la caja no existía todavía (o el encolado falló), esta
    // llamada la imprime. El `dedupeKey` impide el duplicado en el caso
    // normal, que es el que importa.
    //
    // Salvo con la factura emitida ANTES de cobrar: esa ya salió cuando el
    // staff la pidió (o salió por el navegador). Cobrarla después no saca
    // otra hoja sola — para otra copia está "Reimprimir".
    if (!isIssuedBeforePayment(snapshot) && !opts.beforePayment) {
      await enqueueInvoicePrintSafe({
        ...invoicePrintArgs(order.simpleInvoice, order),
        trigger: "paid",
        autoPrint: posAutoPrint,
      });
    }
    return {
      ok: true,
      invoiceId: order.simpleInvoice.id,
      invoiceUrl: invoiceUrlFor(order.simpleInvoice.id),
      invoiceNumber: order.simpleInvoice.invoiceNumber,
      snapshot,
      email: order.simpleInvoice.email,
      locale: order.locale,
      alreadyIssued: true,
    };
  }
  if (order.status === "cancelled") {
    return { ok: false, error: "order_closed" };
  }
  // Sin pagar sólo se emite a pedido explícito del staff (`beforePayment`).
  // Una cuenta que ya está pagada se factura normal aunque lo pidan así.
  const beforePayment = opts.beforePayment === true && order.status !== "paid";
  if (order.status !== "paid" && !beforePayment) {
    return { ok: false, error: "order_not_paid" };
  }

  // Atomic increment del consecutivo. El default es 1 — la primera factura
  // del comercio recibe número 1.
  const r = await db.restaurant.update({
    where: { id: opts.tenantId },
    data: { invoiceNextNumber: { increment: 1 } },
    select: {
      invoiceNextNumber: true,
      name: true,
      logoUrl: true,
      legalName: true,
      taxId: true,
      legalAddress: true,
      legalCity: true,
      legalPhone: true,
      dianResolution: true,
      dianResolutionNumber: true,
      dianResolutionFrom: true,
      dianResolutionTo: true,
      dianResolutionDate: true,
      invoicePrefix: true,
      salesTaxKind: true,
      salesTaxPct: true,
    },
  });
  const invoiceNumber = r.invoiceNextNumber - 1;

  // Desglose por tipo del impuesto que las LÍNEAS LIBRES suman encima. Se pasa
  // el comercio en "none" a propósito: así `byKind` cuenta sólo lo que se suma
  // (cada línea bajo SU tipo) y deja afuera el impuesto embebido de los platos
  // del menú, que ya está dentro del subtotal y no se cobra aparte.
  const taxed = orderTaxTotals(
    order.items.map((i) => ({
      amountCents: i.priceCentsSnapshot * i.qty,
      taxKind: i.taxKind,
      taxPct: i.taxPct,
    })),
    { kind: "none", pct: 0 },
  );

  // Tarifa del comercio EN ESTE INSTANTE, congelada en la factura. De acá
  // leen después la emisión a la DIAN (no de `Restaurant`) y la
  // contabilidad: prender o cambiar el impuesto mañana no toca lo emitido
  // hoy. El reparto base/impuesto es el MISMO por línea que hace el XML
  // (`saleLines`), con el descuento del cliente ya repartido en las líneas:
  // la base y el impuesto que congela son NETOS, al centavo del XML.
  // Emitida ANTES de cobrar: la factura es la VENTA, sin propina. La
  // propina todavía no existe (o es la de un pago parcial que no es de toda
  // la mesa), no va al XML y la elige el cliente al pagar; el papel la
  // sugiere aparte. Al cobrar, la propina vive en los pagos y la orden.
  const invoiceTipCents = beforePayment ? 0 : order.tipCents;
  const invoiceTotalCents = beforePayment
    ? Math.max(0, order.subtotalCents + order.taxCents - order.discountCents)
    : order.totalCents;

  const salesTaxKind = r.salesTaxKind as SalesTaxKind;
  const salesTaxPct = salesTaxKind === "none" ? 0 : r.salesTaxPct;
  const fiscal = saleLines(
    order.items,
    { kind: salesTaxKind, pct: salesTaxPct },
    order.discountCents,
  );
  const embedded = fiscal.embedded;
  const discountInLines = discountInLinesOf(fiscal);
  // Antes de cobrar, la base de la propina sugerida queda CONGELADA con el
  // mismo reparto de la factura (ver `InvoiceSnapshot.suggestedTipBase`).
  const tipBasePolicy = tipBasePolicyFor();
  const tipBase = beforePayment ? tipBaseOfSale(fiscal, tipBasePolicy) : null;

  const snapshot: InvoiceSnapshot = {
    restaurantName: r.name,
    logoUrl: r.logoUrl,
    legalName: r.legalName,
    taxId: r.taxId,
    legalAddress: r.legalAddress,
    legalCity: r.legalCity,
    legalPhone: r.legalPhone,
    // El comprobante imprime el MISMO número que se le manda a la DIAN.
    // Antes imprimía `dianResolution` (texto libre de Identidad) mientras
    // el XML llevaba `dianResolutionNumber`: podían ser dos números
    // distintos y nadie tenía cómo notarlo. El texto legacy queda de
    // fallback para los comercios que nunca cargaron el número.
    dianResolution: r.dianResolutionNumber ?? r.dianResolution,
    dianResolutionFrom: r.dianResolutionFrom,
    dianResolutionTo: r.dianResolutionTo,
    dianResolutionDate: r.dianResolutionDate?.toISOString() ?? null,
    invoicePrefix: r.invoicePrefix,
    shortCode: order.shortCode,
    // Una factura manual no tiene mesa que nombrar: "Mesa -100" en la
    // tirilla sería un número interno filtrado al cliente.
    tableLabel: order.table
      ? order.table.kind === "manual"
        ? (order.table.label ?? MANUAL_TABLE_LABEL)
        : `Mesa ${order.table.number}${order.table.label ? ` · ${order.table.label}` : ""}`
      : "Mostrador",
    // Emitida antes de cobrar: no hay `paidAt` todavía, la fecha de la
    // factura es la de la emisión.
    paidAtIso: (beforePayment ? new Date() : (order.paidAt ?? new Date())).toISOString(),
    // Una entrada por OrderItem (como el XML). Lo demás es para agrupar
    // los repetidos al mostrarla: ver src/lib/invoiceLines.ts.
    items: order.items.map((i) => ({
      qty: i.qty,
      name: i.nameSnapshot,
      priceCents: i.priceCentsSnapshot,
      menuItemId: i.menuItemId,
      taxKind: i.taxKind,
      taxPct: i.taxPct,
      modifiers: formatItemSelections(
        i.modifierSelections,
        i.menuItem?.modifiers,
      ),
      notes: i.notes?.trim() ? i.notes.trim() : null,
    })),
    subtotalCents: order.subtotalCents,
    taxCents: order.taxCents,
    taxByKind: taxed.byKind,
    salesTaxKind,
    salesTaxPct,
    embeddedTaxCents: embedded.taxCents,
    embeddedBaseCents: embedded.baseCents,
    discountCents: order.discountCents,
    discountPct: order.discountPct,
    // El XML declara el descuento dentro de cada línea (ver
    // `dian/discountedLines.ts`); la marca le dice a los reportes y al
    // papel que la base y el impuesto de arriba ya son netos.
    ...(discountInLines && { discountInLines }),
    tipCents: invoiceTipCents,
    totalCents: invoiceTotalCents,
    customer: opts.customer ?? null,
    ...(beforePayment && {
      issuedBeforePayment: true,
      orderItemIds: order.items.map((i) => i.id),
      ...(isTipPct(opts.suggestedTipPct) && { suggestedTipPct: opts.suggestedTipPct }),
      ...(tipBase && {
        suggestedTipBase: {
          policy: tipBasePolicy,
          chargeableCents: tipBase.chargeableCents,
          preTaxCents: tipBase.preTaxCents,
        },
      }),
    }),
  };

  let inv: { id: string };
  try {
    inv = await db.simpleInvoice.create({
      data: {
        restaurantId: opts.tenantId,
        orderId: order.id,
        email: opts.email ?? null,
        invoiceNumber,
        snapshot: snapshot as unknown as object,
        totalCents: invoiceTotalCents,
      },
    });
  } catch (err) {
    // Dos rieles a la vez (el staff emitiendo antes de cobrar justo cuando
    // entra el pago, o dos rieles del cobro): `orderId` es único y el que
    // llegó segundo choca acá. La factura de la cuenta es la del primero;
    // el número que este alcanzó a tomar queda sin usar (se loguea).
    if ((err as { code?: string })?.code === "P2002") {
      const winner = await db.simpleInvoice.findUnique({ where: { orderId: order.id } });
      if (winner) {
        console.warn("[simple-invoice] carrera al emitir; se devuelve la factura existente", {
          orderId: order.id,
          unusedNumber: invoiceNumber,
          invoiceId: winner.id,
        });
        return {
          ok: true,
          invoiceId: winner.id,
          invoiceUrl: invoiceUrlFor(winner.id),
          invoiceNumber: winner.invoiceNumber,
          snapshot: winner.snapshot as unknown as InvoiceSnapshot,
          email: winner.email,
          locale: order.locale,
          alreadyIssued: true,
        };
      }
    }
    throw err;
  }

  // La tirilla sale por la impresora de la caja en el mismo momento del
  // cobro. Se AWAITEA (son dos queries y un insert) pero no puede fallar
  // hacia afuera: la factura ya está emitida y numerada. Antes de cobrar no:
  // el papel lo pide (y lo reporta) `preInvoice.ts`.
  if (!beforePayment) {
    await enqueueInvoicePrintSafe({
      ...invoicePrintArgs(
        {
          id: inv.id,
          restaurantId: opts.tenantId,
          orderId: order.id,
          invoiceNumber,
          snapshot,
        },
        order,
      ),
      trigger: "paid",
      autoPrint: posAutoPrint,
    });
  }

  return {
    ok: true,
    invoiceId: inv.id,
    invoiceUrl: invoiceUrlFor(inv.id),
    invoiceNumber,
    snapshot,
    email: opts.email ?? null,
    locale: order.locale,
    alreadyIssued: false,
  };
}

/**
 * Compose "NOMBRE · MESAPAY <email@dominio>" usando el nombre del restaurante
 * + el address del MAIL_FROM global. null (caller cae al default) si el env no
 * tiene una address parseable o si el nombre queda vacío al sanitizar.
 * RFC 5322 prohíbe `<`, `>`, `"`, `,` en el display name — los stripeamos.
 *
 * Exportada porque el correo de la FACTURA ELECTRÓNICA (`dian/invoiceEmail`)
 * tiene que salir con el mismo remitente que la tirilla: para el comensal
 * los dos correos vienen del mismo restaurante.
 */
export function brandedInvoiceFrom(restaurantName: string): string | null {
  const raw = restaurantName.trim();
  if (!raw) return null;
  const safeName = raw.replace(/[<>"\\,]/g, "").trim().slice(0, 100);
  if (!safeName) return null;
  const mailFrom = process.env.MAIL_FROM ?? "";
  const m = mailFrom.match(/<([^>]+)>/) ?? mailFrom.match(/(\S+@\S+)/);
  const address = m?.[1]?.trim();
  if (!address || !/.+@.+/.test(address)) return null;
  return `${safeName} · MESAPAY <${address}>`;
}

/**
 * Envía la factura simple por correo (best-effort). Marca emailedAt/emailError
 * en la fila. Fire-and-forget desde el caller (no bloquea la respuesta).
 */
export async function sendSimpleInvoiceEmail(opts: {
  invoiceId: string;
  snapshot: InvoiceSnapshot;
  invoiceNumber: number;
  invoiceUrl: string;
  email: string;
  /** Correos adicionales de la factura: van en copia (ver invoiceEmails.ts). */
  cc?: string[];
  locale: string | null;
}): Promise<void> {
  try {
    // Emitida ANTES de cobrar: la propina del TOTAL A PAGAR es la REAL de
    // la orden (el snapshot no la tiene), y si ya se saldó. Emitida al
    // cobrar, el snapshot ya trae la propina final.
    const row = await db.simpleInvoice.findUnique({
      where: { id: opts.invoiceId },
      select: { orderId: true, order: { select: { tipCents: true, status: true } } },
    });
    const order =
      isIssuedBeforePayment(opts.snapshot) && row?.order
        ? { tipCents: row.order.tipCents, paid: row.order.status === "paid" }
        : null;
    // Los pagos aprobados con detalle: la sección «Pagos» del correo, la
    // misma de la tirilla y de /factura/[id].
    const payments = row ? await loadInvoicePaymentDetails(row.orderId) : [];
    const { subject, html, text } = await renderInvoiceEmail({
      snapshot: opts.snapshot,
      invoiceNumber: opts.invoiceNumber,
      invoiceUrl: opts.invoiceUrl,
      locale: opts.locale ?? undefined,
      order,
      payments,
    });
    const from = brandedInvoiceFrom(opts.snapshot.restaurantName);
    const ok = await sendEmail({
      to: opts.email,
      ...(opts.cc?.length ? { cc: opts.cc } : {}),
      subject,
      html,
      text,
      ...(from && { from }),
    });
    await db.simpleInvoice.update({
      where: { id: opts.invoiceId },
      data: {
        emailedAt: ok ? new Date() : null,
        emailError: ok ? null : "send_failed",
      },
    });
  } catch (err) {
    console.error("[simple-invoice] email failed", err);
    await db.simpleInvoice
      .update({
        where: { id: opts.invoiceId },
        data: { emailError: String(err).slice(0, 200) },
      })
      .catch(() => undefined);
  }
}
