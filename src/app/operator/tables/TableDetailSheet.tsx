"use client";

import { ReleaseEmptyTable } from "@/components/orders/ReleaseEmptyTable";
import { displayOrderCode } from "@/lib/orderCode";
import { useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { fmtCOP, fmtCOPauto, pesosToCents } from "@/lib/format";
import { MoneyInput } from "@/components/MoneyInput";
import { PlacedByLine } from "@/components/PlacedByLine";
import { OrderReviewBanner } from "@/components/orderReview/OrderReviewBanner";
import { discountOriginLabel } from "@/components/orderReview/discountOrigin";
import type { DiscountOriginView, OrderReviewView } from "@/lib/orderReview";
import { InvoiceFormSheet } from "@/components/invoice/InvoiceFormSheet";
import type { InvoiceIntent, InvoiceRequestSummary } from "@/components/invoice/types";
import {
  InvoicedOrderBanner,
  PreInvoiceAction,
  type InvoicedOrderView,
} from "@/components/invoice/PreInvoicePanel";
import {
  PendingPaymentNotice,
  type PendingPaymentView,
} from "@/components/payments/PendingPaymentNotice";
import { TerminalAmountNote } from "@/components/payments/TerminalAmountNote";
import type { TerminalAmountView } from "@/lib/payments/terminalAmount";
import { roleLabelKey } from "@/lib/orders/placedBy";
import { canResolveTerminalCharge } from "@/lib/payments/terminalResolve";
import type { CompPolicyView } from "@/lib/staffPolicies";
import { TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { MOVE_ITEMS_MAX } from "@/lib/moveOrderItem";
import {
  cancellationRequiresAdmin,
  hasPreparationStarted,
} from "@/lib/orders/cancellationPolicy";
import { StaffPrintNotice, useStaffPrint } from "@/components/print/StaffPrintButton";
import { PrintDestinationPicker } from "@/components/print/PrintDestinationPicker";
import { trapTabWithin, useDialogFocus } from "@/components/ui/focusTrap";
import { scrollDialogStickyHeaderPaperSpaceY } from "@/components/ui/scrollDialogStickyHeader";
import {
  lineTaxEmbeddedCents,
  lineTaxOnTopCents,
  salesTaxRates,
  MAX_FREE_LINE_QTY,
  type RestaurantTax,
} from "@/lib/salesTax";
import {
  maxFreeLineCents,
  maxFreeLineDisplayCents,
  orderRoomFromLines,
  type OrderRoomInput,
} from "@/lib/freeLineLimit";
import { FreeLineLimitNotice } from "./FreeLineLimitNotice";
import { LiveCancelledItems } from "@/components/orders/LiveCancelledItems";
import { ManualInvoiceSendCard } from "@/components/manualInvoice/ManualInvoiceSend";
import type { ManualInvoiceSendInfo } from "@/components/manualInvoice/types";

/**
 * Impuesto de una línea libre tal como lo elige quien la carga:
 *   · none / inc / iva → impuesto PROPIO, sumado encima del precio.
 *   · included → el del comercio, YA DENTRO del precio (como un plato de la
 *     carta). Es lo que necesita una factura manual: un cargo de $25.000 en
 *     un restaurante en impoconsumo se cobra $25.000 y declara el 8% adentro.
 */
type FreeLineTaxChoice = "none" | "inc" | "iva" | "included";

type ItemDetail = {
  id: string;
  menuItemId: string | null;
  name: string;
  qty: number;
  priceCents: number;
  kitchenStatus: "placed" | "in_kitchen" | "ready";
  preparationStartedAt: string | null;
  preparationFirstStartedAt: string | null;
  servedAt: string | null;
  expediteRequestedAt: string | null;
  guestName: string | null;
  notes: string | null;
};

/**
 * Línea libre: algo que se cobra en esta cuenta y NO sale del menú — catering
 * de un evento, alquiler del salón, una consultoría. No pertenece a ninguna
 * ronda porque no es un pedido a cocina, y su impuesto (propio, explícito) se
 * SUMA ENCIMA del precio, que es como se cotiza un servicio.
 */
type FreeLine = {
  id: string;
  name: string;
  qty: number;
  priceCents: number;
  taxKind: string | null;
  taxPct: number | null;
  notes: string | null;
};

type Round = {
  id: string;
  seq: number;
  // OrderStatus enum incluye más valores que estos pero solo
  // filtramos por "cancelled" para esconderlas; el resto fluyen.
  status: string;
  placedAt: string;
  // Quién montó la ronda cuando fue el personal; null = el comensal.
  placedByName: string | null;
  placedByRole: string | null;
  items: ItemDetail[];
};

/**
 * Detalle de mesa visto por el mesero — sheet bottom-up con cada plato,
 * su estado actual ("Por preparar / Preparando / Listo / Servido") y el
 * tiempo en cocina si aplica. Botón "🔥 Apurar" por item en preparación
 * pinta un badge en el kitchen board.
 *
 * Se monta en cada tarjeta de mesa de /operator/tables (que el mesero
 * ve via re-export /mesero/mesas). La data se fetcheaba ya en el server
 * page pero estaba comprimida en counts; acá pedimos a un endpoint
 * lightweight que devuelve los items expandidos cuando el sheet abre.
 */
type FreeTable = {
  id: string;
  number: number;
  label: string | null;
};

// Todas las otras mesas (libres y ocupadas) — destino posible para
// mover UN plato. A diferencia del move de pedido entero, el plato SÍ
// puede unirse a una mesa ocupada (se suma a su cuenta abierta).
export type AllTable = {
  id: string;
  number: number;
  label: string | null;
  occupied: boolean;
  discountPct: number | null;
};

export function TableDetailSheet({
  orderId,
  shortCode,
  tableLabel,
  tableNumber,
  tableId,
  initialRounds,
  freeTables,
  allTables,
  open: externalOpen,
  onOpenChange,
  hideTrigger,
  restoreFocusTo,
  orderStatus,
  outstandingCents,
  subtotalCents,
  grossSubtotalCents,
  discountCents = 0,
  discountPct = null,
  discountOrigin = null,
  review = null,
  customer = null,
  tenantSlug,
  qrToken,
  isMeseroView,
  country,
  salesTax = null,
  chargeLocked,
  moveLocked,
  compPolicy,
  viewerRole = null,
  canRelease = false,
  hasReservedPayment = false,
  manual = false,
  invoiceRequest = null,
  invoiceIntent = null,
  invoice = null,
  pendingPayments = [],
  terminalAmounts = [],
  counterMode = false,
  sendInfo = null,
}: {
  orderId: string;
  shortCode: string;
  tableLabel: string;
  tableNumber: number;
  // Mesa donde vive la orden — sirve para el botón "Agregar platos"
  // en modo mesero (ruta interna /mesero/pedir/[id]).
  tableId: string;
  initialRounds: Round[];
  // Mesas libres del restaurante (sin orden abierta) para el sheet
  // de "Mover a otra mesa". Server pre-llena. Si no hay ninguna
  // (todas ocupadas) se esconde el botón.
  freeTables: FreeTable[];
  // TODAS las otras mesas del restaurante (libres y ocupadas), sin la
  // mesa actual. Necesarias para "Mover un plato" — el plato puede
  // unirse a una mesa ocupada. Si está vacío se esconde el botón.
  allTables: AllTable[];
  // Modo controlled: si el padre pasa `open` + `onOpenChange`, el
  // sheet sigue el estado externo. Útil para que la grilla compacta
  // de Mesas dispare el sheet al tap del tile. Si no se pasan,
  // funciona como antes (renderea su propio botón trigger).
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  // Opcional: cuando el padre maneja el trigger por afuera (ej:
  // tap en el tile), pasamos `hideTrigger` para esconder el link
  // interno "Ver detalle del pedido →".
  hideTrigger?: boolean;
  /**
   * A dónde mandar el foco al cerrar si el botón que abrió la ficha ya no
   * está montado (la lista de atrás se refrescó, o se plegó la sección).
   * Sin esto el foco cae al `body`. Lo arma quien dibuja la lista, que es
   * el que sabe qué otra aparición de la mesa quedó a la vista.
   */
  restoreFocusTo?: () => HTMLElement | null;
  // Estado de la orden + monto pendiente. Necesarios para mostrar
  // el botón "Cobrar la cuenta" (sólo si outstanding > 0) y para el
  // botón "Cancelar" (sólo si placed/in_kitchen). Cuando no se
  // pasan (back-compat con triggers viejos), el sheet no muestra
  // estas acciones.
  orderStatus?: string;
  outstandingCents?: number;
  /** Cobrable: el subtotal ya con el descuento del comensal restado. */
  subtotalCents?: number;
  /** Subtotal antes del descuento — solo para el desglose. */
  grossSubtotalCents?: number;
  discountCents?: number;
  discountPct?: number | null;
  // De dónde viene el descuento: «Descuento del cliente X» (paso «Cliente»
  // del cobro) o «del comensal Y». null = cuenta vieja, texto genérico.
  discountOrigin?: DiscountOriginView;
  // Aviso «Revisar» (src/lib/orderReviewFlags.ts): la cuenta puede ser de
  // otro grupo. null = nada que revisar.
  review?: OrderReviewView | null;
  // Comensal identificado en la cuenta. Al identificarlo se aplica su
  // descuento (si el restaurante le pactó uno); el mesero puede quitar el
  // descuento sin perder la identidad.
  customer?: {
    id: string;
    name: string | null;
    email: string;
    cedula: string | null;
  } | null;
  // Para el botón "Cobrar la cuenta" + el link de agregar platos
  // en modo operator/admin (abre tab nueva del menú público).
  tenantSlug?: string;
  qrToken?: string;
  isMeseroView?: boolean;
  // País del comercio (ISO-2) — decide las tarifas de impuesto que se ofrecen
  // al agregar una línea libre. null cae en las de Colombia, igual que el
  // resto de la app (`purchaseTaxRates`).
  country?: string | null;
  // Impuesto de ventas del comercio (Restaurant.salesTaxKind/Pct): es lo que
  // lleva "incluido" un cargo cargado como plato de la carta, y lo que la
  // ficha muestra al lado de esa línea. null ⇒ sin impuesto.
  salesTax?: RestaurantTax | null;
  // "Solo el administrador cobra" activo y quien mira es un mesero.
  // Cambiamos "Cobrar la cuenta" por "Pedir la cuenta": el mesero avisa
  // a caja en vez de chocar contra un 403 del servidor.
  chargeLocked?: boolean;
  // Server-derived capability; every move also checks the current DB policy.
  moveLocked: boolean;
  // FACTURA MANUAL: el cliente al que va la factura (solicitud pendiente de
  // esta cuenta). Es lo que el operador identifica en la ficha —nombre,
  // documento sin DV y correo— y lo que la caja ya ve cargado al cobrar.
  invoiceRequest?: InvoiceRequestSummary | null;
  // Quién puede "No cobrar" un plato (Restaurant.compAllowedRoles): si quien
  // mira está fuera de la lista el botón se muestra deshabilitado con quién
  // sí puede. El servidor lo rebota igual (src/lib/compGuard.ts). Sin prop
  // ⇒ no se bloquea nada en la UI (back-compat).
  compPolicy?: CompPolicyView;
  viewerRole?: string | null;
  // FACTURA MANUAL: la cuenta vive en una mesa oculta (`kind = manual`) y
  // nada pasa por cocina — los platos nacen servidos como sello técnico.
  // La ficha entonces no ofrece mover (ni la cuenta ni un plato), trata
  // "quitar un plato" como cancelación (no como cortesía) y deja
  // descartar la factura entera aunque los ítems figuren "ready".
  canRelease?: boolean;
  hasReservedPayment?: boolean;
  manual?: boolean;
  // Pagos `pending` de la cuenta. Si el comensal pidió pagar (datáfono del
  // comercio, efectivo) la ficha lo muestra ARRIBA con "Confirmar pago
  // recibido"; un pago en línea en curso se muestra sin acción.
  pendingPayments?: PendingPaymentView[];
  // Cobros del datáfono Kushki aprobados por OTRO monto (propina del
  // datáfono o parcial): el aviso va arriba, con lo pendiente.
  terminalAmounts?: TerminalAmountView[];
  // Modo mostrador: el cobro en efectivo titula "Orden X" en vez de "Mesa N".
  counterMode?: boolean;
  // Lo que ya se pidió de factura en la cuenta: la hoja de "Imprimir
  // factura" (antes de cobrar) lo muestra y deja cambiarlo.
  invoiceIntent?: InvoiceIntent | null;
  // Factura ya emitida ANTES de cobrar: la ficha la muestra arriba y la
  // cuenta queda CERRADA a cambios (el servidor también lo exige — ver
  // src/lib/orders/invoicedOrder.ts). Se cobra con cualquier medio.
  invoice?: InvoicedOrderView | null;
  // FACTURA MANUAL: "Emitir y enviar factura" (por correo, con link de
  // pago, y la cuenta sale de Mesas a Cartera). Lo arma el server
  // (src/lib/manualInvoiceSendInfo.ts). null en una mesa.
  sendInfo?: ManualInvoiceSendInfo | null;
}) {
  const tr = useTranslations("opTables");
  const tOrigin = useTranslations("discountOrigin");
  // Etiquetas de rol (Administrador / Mesero / Terminal) — viven en el
  // namespace `kitchen`, el mismo que usa "Montó: …".
  const tk = useTranslations("kitchen");
  const compLocked = compPolicy?.locked === true;
  // "Sólo puede hacerlo: Administrador, Mesero" — o el aviso de que nadie
  // del equipo puede, si el dueño dejó la lista vacía.
  const compAllowedLabel = (compPolicy?.allowedRoles ?? [])
    .map((role) => {
      const key = roleLabelKey(role);
      return key ? tk(key) : role;
    })
    .join(", ");
  const compOnlyNote = compAllowedLabel
    ? tr("compOnlyRoles", { roles: compAllowedLabel })
    : tr("compOnlyNobody");
  const [internalOpen, setInternalOpen] = useState(false);
  const [identifyQuery, setIdentifyQuery] = useState("");
  const [identifyBusy, setIdentifyBusy] = useState(false);
  const [identifyErr, setIdentifyErr] = useState<string | null>(null);
  const controlled = externalOpen !== undefined;
  const open = controlled ? externalOpen : internalOpen;
  const setOpen = useCallback((next: boolean) => {
    if (controlled) onOpenChange?.(next);
    else setInternalOpen(next);
  }, [controlled, onOpenChange]);

  // Foco de teclado. La ficha es un diálogo: al abrirla el foco entra en
  // ella, el Tab da la vuelta adentro (trapTabWithin) y al cerrarla vuelve
  // al botón que la abrió. Hace falta desde que el sheet se monta una sola
  // vez al final de la grilla (ver MesasGrid.tsx): antes venía justo
  // después del botón de su tarjeta, y ahora el siguiente nodo es la
  // última tarjeta del salón — con Tab el foco se iba al fondo de la lista
  // y arrastraba la página con él. `preventScroll` en las dos puntas: ni
  // al entrar ni al volver debe saltar el scroll.
  const sheetRef = useDialogFocus<HTMLDivElement>(open, restoreFocusTo);

  // Back-button integration: cuando abrimos el sheet pusheamos una
  // entry al history del browser. Si el usuario aprieta back (o
  // swipe-back en iOS / hardware back en Android), popstate dispara
  // y cerramos el sheet en vez de navegar fuera de la página.
  //
  // Si el sheet se cierra por otro medio (✕, tap backdrop, cancelar
  // orden), el effect cleanup llama history.back() para retirar la
  // entry que pusheamos — así el back-button del usuario no queda
  // "consumiendo" un step de más cuando navega después.
  //
  // El `closingFromPopRef` evita el loop: cuando el cierre vino DEL
  // back-button, no hay que llamar back() de nuevo.
  const setOpenRef = useRef(setOpen);
  useEffect(() => { setOpenRef.current = setOpen; }, [setOpen]);
  const closingFromPopRef = useRef(false);
  // Atrás (o el swipe-back de iOS / el botón físico de Android) en modo
  // selección SALE DEL MODO en vez de cerrar la ficha: es lo que espera quien
  // marcó un plato por error, y cerrar la ficha entera le haría perder la
  // selección sin pedírselo. Devuelve true cuando se quedó con el Atrás; la
  // ficha entonces vuelve a poner su entry y conserva su contrato.
  const consumeBackRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    if (!open) return;
    if (typeof window === "undefined") return;
    const marker = `mp-sheet-${orderId}-${Date.now()}`;
    // A mount immediately cleaned up by React must not enqueue a history.back()
    // that would close the next sheet.
    let active = true;
    queueMicrotask(() => {
      if (active) window.history.pushState({ mesapaySheet: marker }, "");
    });
    closingFromPopRef.current = false;
    // PENDIENTE (no es de este cambio): `onPop` cierra ante CUALQUIER
    // popstate, sin mirar si la entry que se fue es la suya (`marker`), y
    // la limpieza de más abajo llama `history.back()`, que es asíncrono.
    // Si la grilla se remonta con otra key y otro `initialOpenTileId`
    // mientras hay una ficha abierta, el `back()` de la ficha vieja llega
    // cuando la nueva ya montó su listener y la cierra: queda ninguna
    // abierta. Arreglarlo pide comparar `history.state.mesapaySheet` con
    // el `marker` propio, con el riesgo de timing que eso trae; va aparte.
    const onPop = () => {
      if (consumeBackRef.current()) {
        window.history.pushState({ mesapaySheet: marker }, "");
        return;
      }
      closingFromPopRef.current = true;
      setOpenRef.current(false);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      active = false;
      window.removeEventListener("popstate", onPop);
      // Si cerramos por otro medio (no back-button), retiramos la
      // entry del history. Sólo si todavía está en el top del stack
      // — defensa contra navegaciones cruzadas.
      if (
        !closingFromPopRef.current &&
        (window.history.state as { mesapaySheet?: string } | null)
          ?.mesapaySheet === marker
      ) {
        window.history.back();
      }
    };
  }, [open, orderId]);

  const [rounds, setRounds] = useState<Round[]>(initialRounds);
  // Las líneas libres no viajan en los tiles del server (no son platos): las
  // trae el mismo poll del detalle, que corre apenas abre el sheet.
  const [freeLines, setFreeLines] = useState<FreeLine[]>([]);
  const [showFreeLineSheet, setShowFreeLineSheet] = useState(false);
  // Cliente de la factura manual: lo recién guardado manda sobre lo que trajo
  // el server (que se refresca detrás con router.refresh).
  const [invoiceFormOpen, setInvoiceFormOpen] = useState(false);
  const [savedInvoiceRequest, setSavedInvoiceRequest] =
    useState<InvoiceRequestSummary | null>(null);
  const invoiceCustomer = savedInvoiceRequest ?? invoiceRequest;
  const [pendingExpedite, setPendingExpedite] = useState<Set<string>>(
    new Set(),
  );
  // Item id pending cancel/comp — abre el sub-sheet de motivo.
  // `kind` decide el copy (Cancelar vs No cobrar) y los presets de
  // motivo. Se infiere del estado del item (servedAt o no) cuando se
  // abre el sheet.
  const [cancelTarget, setCancelTarget] = useState<{
    itemId: string;
    name: string;
    kind: "cancel" | "comp";
  } | null>(null);
  const [showMoveSheet, setShowMoveSheet] = useState(false);
  const [moveErr, setMoveErr] = useState<string | null>(null);
  // Mover UN plato — target abre el picker de mesas para ese ítem;
  // moveItemErr surface el error del endpoint dentro del picker.
  const [moveItemTarget, setMoveItemTarget] = useState<{
    itemId: string;
    name: string;
  } | null>(null);
  const [moveItemErr, setMoveItemErr] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pickerIds, setPickerIds] = useState<string[] | null>(null);
  const [moveManyErr, setMoveManyErr] = useState<string | null>(null);
  // Cancelar la orden completa — sólo aplica cuando la cocina no
  // ha plateado nada (status placed/in_kitchen). Una vez cancelada
  // cerramos el sheet y refrescamos.
  const [cancelOrderBusy, setCancelOrderBusy] = useState(false);
  // "Pedir la cuenta" (sólo con el cobro bloqueado para el mesero):
  // busy mientras vuela el POST, asked cuando ya avisamos a caja.
  const [billBusy, setBillBusy] = useState(false);
  const [billAsked, setBillAsked] = useState(false);
  const router = useRouter();
  const [, startTx] = useTransition();
  // Cuenta facturada y sin cobrar: no se agrega, quita ni descuenta nada.
  const invoiceLocked =
    !!invoice && orderStatus !== "paid" && orderStatus !== "cancelled";
  // «Quitar descuento» existe siempre que la cuenta abierta tenga descuento,
  // venga de donde venga (comensal identificado o cliente de facturación del
  // paso «Cliente» del cobro). No en cobro, con pagos en curso ni facturada:
  // el servidor lo rechaza igual (removeOrderDiscount).
  const canRemoveDiscount =
    discountCents > 0 &&
    !invoiceLocked &&
    orderStatus !== undefined &&
    !["paid", "cancelled", "paying"].includes(orderStatus) &&
    pendingPayments.length === 0;
  const [discountErr, setDiscountErr] = useState<string | null>(null);

  // "Confirmar pago recibido" sobre la solicitud del comensal. Si cerró la
  // cuenta, a la misma pantalla de "listo" a la que llega el cobro normal
  // (con la factura), dentro del scope de quien cobra; si fue parcial, sólo
  // se refresca la ficha.
  function onPendingConfirmed({ paid }: { paid: boolean }) {
    if (paid && (isMeseroView || tenantSlug)) {
      router.push(
        isMeseroView
          ? `/mesero/cobrar/${orderId}/done`
          : `/t/${tenantSlug}/pay/${orderId}/done?op=1`,
      );
      return;
    }
    startTx(() => router.refresh());
  }

  // Vista imprimible de la precuenta. En la PWA del mesero navegamos
  // in-app (scope /mesero/), igual que "Cobrar la cuenta".
  const prebillHref = isMeseroView
    ? `/mesero/precuenta/${orderId}`
    : `/operator/orders/${orderId}/precuenta`;

  /**
   * "Imprimir precuenta", en el destino elegido en este equipo («Imprimir
   * en: Impresora de caja · Este dispositivo»): por el agente, como las
   * comandas, o desde este navegador al papel del equipo. Sin impresora de
   * facturas (o con el agente caído) se imprime desde el navegador sin
   * salir de acá. Toda la lógica es la de `printAsStaff` (staffPrint.ts).
   */
  const prebillPrint = useStaffPrint(
    { kind: "prebill", orderId, href: prebillHref },
    {
      visible: open,
      // Si el navegador no deja imprimir embebido se cae a lo de antes: en
      // la PWA del mesero no hay pestañas, así que se navega in-app a la
      // vista imprimible (scope /mesero/), que se imprime sola; en el
      // panel, la pestaña.
      openTab: isMeseroView
        ? (url) => {
            router.push(url);
            return true;
          }
        : undefined,
    },
  );

  /**
   * El mesero avisa a caja que la mesa quiere pagar. Dispara el aviso de
   * pantalla completa del administrador (evento order.bill_requested).
   */
  async function requestBill() {
    if (!tenantSlug || billBusy) return;
    setBillBusy(true);
    const res = await fetch(
      `/api/tenant/${tenantSlug}/orders/${orderId}/request-bill`,
      { method: "POST" },
    );
    setBillBusy(false);
    if (res.ok) setBillAsked(true);
  }

  async function cancelOrder() {
    if (
      !window.confirm(
        manual ? tr("confirmCancelManualInvoice") : tr("confirmCancelOrder"),
      )
    ) {
      return;
    }
    setCancelOrderBusy(true);
    const res = await fetch(`/api/operator/orders/${orderId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled" }),
    });
    setCancelOrderBusy(false);
    if (!res.ok) {
      // El backend rechaza si cocina ya empezó — surface el motivo
      // específico en vez de un alert genérico.
      const body = await res.json().catch(() => null);
      const msg = body?.error === "cancellation_admin_required"
        ? tr("preparedCancellationAdminOnly")
        : body?.error === "kitchen_started"
          ? tr("cancelOrderKitchenStarted")
          : tr("cancelOrderFailed");
      window.alert(msg);
      return;
    }
    setOpen(false);
    startTx(() => router.refresh());
  }

  // Refresca el detalle cada 15s mientras está abierto — los estados
  // de cocina cambian y queremos que el mesero vea ETA actualizada
  // sin tener que cerrar/reabrir.
  useEffect(() => {
    if (!open) return;
    const tick = async () => {
      try {
        const r = await fetch(`/api/operator/orders/${orderId}/detail`);
        if (!r.ok) return;
        const j = (await r.json()) as {
          rounds: Round[];
          freeLines?: FreeLine[];
        };
        setRounds(j.rounds);
        const ids = new Set(j.rounds.filter(r => r.status !== "cancelled")
          .flatMap(r => r.items.filter(it => it.menuItemId).map(it => it.id)));
        setSelectedIds(current => current.some(id => !ids.has(id)) ? current.filter(id => ids.has(id)) : current);
        setFreeLines(j.freeLines ?? []);
      } catch {}
    };
    void tick();
    const h = setInterval(tick, 15_000);
    return () => clearInterval(h);
  }, [open, orderId]);

  async function moveOrderToTable(targetTableId: string) {
    if (moveLocked) {
      setMoveErr(tr("moveAdminOnly"));
      return;
    }
    setMoveErr(null);
    try {
      const r = await fetch(`/api/operator/orders/${orderId}/move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetTableId }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setMoveErr(moveErrorMessage(j.error, false));
        return;
      }
      // Cerramos todo y forzamos el refresh de la grid: el SSE solo no
      // alcanza (la mesa ORIGEN queda libre y no siempre revalida), así que
      // pedimos el re-render del server como en los demás handlers.
      setShowMoveSheet(false);
      setOpen(false);
      startTx(() => router.refresh());
    } catch {
      setMoveErr(tr("moveFailed"));
    }
  }

  // Mapa de códigos de error del endpoint de mover-plato a copy i18n. El
  // endpoint devuelve SOLO códigos (nunca texto): la copy vive acá para que
  // el mesero la lea en su idioma.
  function moveErrorMessage(code: string | undefined, item = true): string {
    switch (code) {
      case TABLE_MOVE_ADMIN_ONLY_ERROR:
        return tr("moveAdminOnly");
      case "item_cancelled":
        return tr("moveItemCancelled");
      case "order_closed":
        return tr("moveItemOrderClosed");
      case "order_paying":
        return tr("moveItemOrderPaying");
      case "target_order_closed":
        return tr("moveItemTargetClosed");
      case "target_order_paying":
        return tr("moveItemTargetPaying");
      case "same_table":
        return tr(item ? "moveItemSameTable" : "moveOrderSameTable");
      case "target_busy":
        return tr("moveOrderTargetBusy");
      case "source_out_of_scope":
      case "target_out_of_scope":
        return tr("moveItemOutOfScope");
      default:
        return tr(item ? "moveItemFailed" : "moveFailed");
    }
  }

  async function moveItemToTable(itemId: string, targetTableId: string) {
    if (moveLocked) {
      setMoveItemErr(tr("moveAdminOnly"));
      return;
    }
    setMoveItemErr(null);
    try {
      const r = await fetch(`/api/operator/order-items/${itemId}/move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetTableId }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setMoveItemErr(moveErrorMessage(j.error));
        return;
      }
      // El plato se fue a otra mesa; cerramos picker + sheet y forzamos
      // el re-render del server (misma razón que moveOrderToTable: la
      // grid de ambas mesas debe reflejar el cambio).
      setMoveItemTarget(null);
      setOpen(false);
      startTx(() => router.refresh());
    } catch {
      setMoveItemErr(tr("moveItemFailed"));
    }
  }

  /**
   * Códigos del traslado por lotes → copy traducido. Los que señalan a un
   * plato concreto llegan con `items`, y el aviso lo nombra: si otro usuario
   * canceló «Arroz de prueba» entre la selección y el envío, el mesero tiene
   * que saber CUÁL fue, no sólo que falló.
   */
  function moveManyErrorMessage(body: {
    error?: string;
    items?: { id?: string; name?: string }[];
    max?: number;
  }): string {
    const names = (body.items ?? [])
      .map((it) => it.name)
      .filter((name): name is string => !!name)
      .join(", ");
    switch (body.error) {
      case "order_invoiced":
        return tr("moveItemsInvoiced");
      case "items_not_movable":
        return tr("moveItemsChargesNote");
      case "items_too_many":
        return tr("moveItemsTooMany", { max: body.max ?? MOVE_ITEMS_MAX });
      case "operation_conflict":
        return tr("moveItemsChanged");
      case "items_moved":
      case "item_cancelled":
        return names
          ? tr("moveItemsItemGone", { name: names })
          : tr("moveItemCancelled");
      // items_required / items_mixed_orders no deberían llegar desde esta
      // pantalla (las casillas son de UNA cuenta): copy genérico.
      default:
        return moveErrorMessage(body.error);
    }
  }

  /**
   * Mueve TODOS los platos marcados a la mesa destino. El servidor lo hace
   * como una sola operación: o llegan todos o no se mueve ninguno.
   */
  async function moveSelectedToTable(targetTableId: string) {
    if (moveLocked) {
      setMoveManyErr(tr("moveAdminOnly"));
      return;
    }
    if (!pickerIds?.length) return;
    if (selected.length !== pickerIds.length || pickerIds.some(id => !selected.includes(id))) {
      setPickerIds(null);
      setMoveManyErr(tr("moveItemsChanged"));
      return;
    }
    setMoveManyErr(null);
    try {
      const r = await fetch(`/api/operator/order-items/move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ itemIds: selected, sourceOrderId: orderId, targetTableId }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setMoveManyErr(moveManyErrorMessage(j));
        return;
      }
      // Los platos se fueron a otra mesa; cerramos picker, modo y ficha, y
      // forzamos el re-render del server (misma razón que moveItemToTable:
      // la grilla de las DOS mesas tiene que reflejar el cambio).
      exitSelectMode();
      setOpen(false);
      startTx(() => router.refresh());
    } catch {
      setMoveManyErr(tr("moveItemsFailed"));
    }
  }

  async function cancelItem(
    itemId: string,
    reason: string,
    kind: "cancel" | "comp",
  ) {
    const r = await fetch(`/api/operator/order-items/${itemId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cancel: { reason, kind } }),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      // 403 comp_not_allowed: el rol no está entre los que pueden no cobrar
      // (la política cambió con el sheet abierto, o alguien forzó el botón).
      const msg =
        body?.error === "cancellation_admin_required"
          ? tr("preparedCancellationAdminOnly")
          : body?.error === "comp_not_allowed"
            ? `${tr("compNotAllowedError")} ${compOnlyNote}`
            : kind === "comp"
              ? tr("compItemFailed")
              : tr("cancelItemFailed");
      alert(msg);
      return;
    }
    // Quitar el item localmente para feedback inmediato. El poll
    // siguiente trae la verdad del server (subtotal recalculado).
    setRounds((prev) =>
      prev
        .map((rd) => ({
          ...rd,
          items: rd.items.filter((it) => it.id !== itemId),
        }))
        .filter((rd) => rd.items.length > 0),
    );
    // El id puede ser el de una línea libre — vive fuera de las rondas.
    setFreeLines((prev) => prev.filter((l) => l.id !== itemId));
    setCancelTarget(null);
    // El total de la cuenta cambió: la grilla de mesas lo muestra en el tile.
    startTx(() => router.refresh());
  }

  // Lo que la cuenta ya tiene, para el tope de un cargo nuevo: los platos de
  // las rondas vivas (impuesto adentro) + los cargos (su impuesto encima).
  // Misma cuenta que el servidor; si quedó vieja, la API corrige con su máximo.
  const freeLineRoom = orderRoomFromLines([
    ...rounds
      .filter((rd) => rd.status !== "cancelled")
      .flatMap((rd) =>
        rd.items.map((it) => ({
          amountCents: it.priceCents * it.qty,
          taxKind: null,
          taxPct: null,
        })),
      ),
    ...freeLines.map((l) => ({
      amountCents: l.priceCents * l.qty,
      taxKind: l.taxKind,
      taxPct: l.taxPct,
    })),
  ]);

  /**
   * Agrega una línea libre a la cuenta. El backend recalcula subtotal,
   * impuesto y total con la función canónica; acá sólo refrescamos.
   */
  async function addFreeLine(input: {
    name: string;
    qty: number;
    unitPriceCents: number;
    taxKind: FreeLineTaxChoice;
    taxPct: number;
  }): Promise<string | null> {
    const r = await fetch(`/api/operator/order-items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, ...input }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      return freeLineErrorMessage(j.error, j.maxLineCents);
    }
    setShowFreeLineSheet(false);
    // Traer la línea recién creada + el total nuevo del server.
    try {
      const d = await fetch(`/api/operator/orders/${orderId}/detail`);
      if (d.ok) {
        const j = (await d.json()) as { freeLines?: FreeLine[] };
        setFreeLines(j.freeLines ?? []);
      }
    } catch {}
    startTx(() => router.refresh());
    return null;
  }

  /** Códigos del endpoint de líneas libres → copy traducido. */
  function freeLineErrorMessage(code: unknown, maxLineCents?: unknown): string {
    // El servidor manda: si la cuenta cambió desde que se abrió el diálogo
    // (otro dispositivo sumó platos), su máximo es el que vale.
    if (code === "line_too_large" && typeof maxLineCents === "number") {
      return `${tr("freeLineMaxForAccount", {
        max: fmtCOP(maxFreeLineDisplayCents(maxLineCents)),
      })} ${tr("freeLineMaxSplitHint")}`;
    }
    switch (code) {
      case "order_paying":
        return tr("freeLineErrorPaying");
      case "order_closed":
        return tr("freeLineErrorClosed");
      case "invalid_tax_rate":
        return tr("freeLineErrorTaxRate");
      case "line_too_large":
        return tr("freeLineErrorTooLarge");
      case "order_too_large":
        return tr("freeLineErrorOrderTooLarge");
      default:
        return tr("freeLineErrorGeneric");
    }
  }

  async function expedite(itemId: string) {
    setPendingExpedite((s) => new Set(s).add(itemId));
    try {
      const r = await fetch(`/api/operator/order-items/${itemId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expedite: true }),
      });
      if (r.ok) {
        // Optimistically marcar el item como expedited localmente.
        const stamp = new Date().toISOString();
        setRounds((prev) =>
          prev.map((rd) => ({
            ...rd,
            items: rd.items.map((it) =>
              it.id === itemId ? { ...it, expediteRequestedAt: stamp } : it,
            ),
          })),
        );
      }
    } finally {
      setPendingExpedite((s) => {
        const next = new Set(s);
        next.delete(itemId);
        return next;
      });
    }
  }

  /**
   * Identificar al comensal en la cuenta por cédula o correo. Si tiene un
   * descuento vigente EN ESTE restaurante, el servidor lo aplica.
   */
  async function identifyCustomer(e: React.FormEvent) {
    e.preventDefault();
    setIdentifyBusy(true);
    setIdentifyErr(null);
    try {
      const res = await fetch(`/api/operator/orders/${orderId}/identify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier: identifyQuery.trim() }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setIdentifyErr(
          j.error === "not_found"
            ? tr("customerNotFound")
            : tr("customerIdentifyError"),
        );
        return;
      }
      setIdentifyQuery("");
      router.refresh();
    } catch {
      setIdentifyErr(tr("customerIdentifyError"));
    } finally {
      setIdentifyBusy(false);
    }
  }

  /**
   * Quitar el descuento de ESTA cuenta, venga de donde venga, sin perder
   * quién es el comensal.
   */
  async function dropDiscount() {
    setIdentifyBusy(true);
    setDiscountErr(null);
    try {
      const res = await fetch(`/api/operator/orders/${orderId}/discount`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setDiscountErr(tOrigin("removeError"));
        return;
      }
      router.refresh();
    } catch {
      setDiscountErr(tOrigin("removeError"));
    } finally {
      setIdentifyBusy(false);
    }
  }

  // Aplanamos rondas pero conservamos el seq como header — útil para
  // mostrar "Ronda 2" cuando el cliente pidió segunda vuelta.
  const visibleRounds = rounds.filter((r) => r.status !== "cancelled");

  const canMoveItems =
    !invoiceLocked && !manual && !moveLocked && allTables.length > 0 &&
    !["paid", "paying", "cancelled"].includes(orderStatus ?? "") && !hasReservedPayment;
  const movableIds = canMoveItems
    ? visibleRounds.flatMap((r) => r.items.filter(it => it.menuItemId).map(it => it.id))
    : [];
  // La verdad de la selección: lo marcado QUE SIGUE VIVO. Si el poll se lleva
  // un plato seleccionado, desaparece de la cuenta y del contador sin que el
  // mesero tenga que hacer nada.
  const selected = selectedIds.filter((id) => movableIds.includes(id));
  // Con un solo plato trasladable el botón «Mover» de la fila ya hace el
  // trabajo: ofrecer «mover varios» sería una pantalla de más para nada.
  const canSelectToMove = canMoveItems && movableIds.length >= 2;
  const allSelected =
    movableIds.length > 0 && selected.length >= Math.min(movableIds.length, MOVE_ITEMS_MAX);

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds([]);
    setPickerIds(null);
    setMoveManyErr(null);
  }
  function toggleSelected(id: string) {
    setMoveManyErr(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  // Atrás y Escape: primero cierran la hoja de mesa destino, después salen
  // del modo selección. La ficha sólo se cierra cuando no hay nada de esto
  // abierto, igual que antes.
  useEffect(() => {
    consumeBackRef.current = () => {
      if (pickerIds) {
        setPickerIds(null);
        setMoveManyErr(null);
        return true;
      }
      if (!selectMode) return false;
      exitSelectMode();
      return true;
    };
  });
  useEffect(() => {
    if (!selectMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      consumeBackRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectMode]);
  // Cerrar la ficha limpia el modo: al reabrirla no queda una selección
  // colgada de la visita anterior.
  useEffect(() => {
    if (!open) exitSelectMode();
  }, [open]);


  return (
    <>
      {!hideTrigger && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-2 w-full text-xs text-op-muted hover:text-op-text underline-offset-2 hover:underline text-left"
        >
          {tr("viewOrderDetail")}
        </button>
      )}

      {open && (
        <div
          className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
          // La ficha de una mesa es de consulta y cierra al tocar afuera. No
          // cierra si es una factura manual (se está armando) ni si hay algo
          // digitado en "identificar cliente": un clic perdido lo borraba.
          onClick={() => {
            if (!manual && identifyQuery.trim() === "") setOpen(false);
          }}
        >
          <div
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-label={tableLabel}
            tabIndex={-1}
            onKeyDown={trapTabWithin}
            className="flex flex-col overflow-hidden w-full md:max-w-lg bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh] outline-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={scrollDialogStickyHeaderPaperSpaceY}>
              <div>
                <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
                  {tableLabel}
                  {" · "}
                  <span title={shortCode}>{displayOrderCode(shortCode)}</span>
                </div>
                <h2 className="font-display text-2xl mt-1">
                  {tr(selectMode ? "moveItemsStart" : "orderStatusTitle")}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
                aria-label={tr("close")}
              >
                {"✕"}
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 space-y-4">

            {!selectMode && <>
            {/* Lo que el comensal ya pidió para pagar va primero: es lo
                que hay que resolver antes de cobrar de otra forma. */}
            {pendingPayments.length > 0 &&
              orderStatus !== "paid" &&
              orderStatus !== "cancelled" && (
                <PendingPaymentNotice
                  pendings={pendingPayments}
                  order={{ shortCode, tableNumber }}
                  orderId={orderId}
                  serviceMode={counterMode ? "counter" : "table"}
                  chargeLocked={chargeLocked}
                  onConfirmed={onPendingConfirmed}
                  onCancelled={() => startTx(() => router.refresh())}
                  // "Resolver cobro" de un datáfono Kushki sin respuesta:
                  // sólo el administrador, nunca el mesero.
                  canResolveTerminal={!isMeseroView && canResolveTerminalCharge(viewerRole)}
                  // «Reintentar en el datáfono» vuelve a mandar el cobro al
                  // mismo equipo (lo sabe el servidor) por terminal/charge.
                  tenantSlug={tenantSlug ?? null}
                />
              )}

            {/* El datáfono aprobó otro monto: «se registró como propina» o
                «quedan $X por cobrar». Ya está liquidado; queda para revisión. */}
            {terminalAmounts.map((amount, i) => (
              <div key={i} className="rounded-xl border border-op-border bg-op-bg px-3 py-2">
                <TerminalAmountNote amount={amount} />
              </div>
            ))}

            {/* Factura emitida ANTES de cobrar: va arriba, es lo primero
                que hay que saber de esta cuenta (cerrada, pendiente de
                pago, se cobra con cualquier medio). */}
            {invoiceLocked && invoice && (
              <InvoicedOrderBanner
                orderId={orderId}
                invoice={invoice}
                sameTab={isMeseroView}
                canConfigurePrinters={!isMeseroView}
                canAnnul={!isMeseroView}
              />
            )}

            {/* «Revisar»: la cuenta puede ser de otro grupo (descuento de un
                cliente puesto antes, cobro rechazado, rondas tras horas). Va
                antes del resumen: hay que resolverlo antes de cobrar. */}
            {review && orderStatus !== "paid" && orderStatus !== "cancelled" && (
              <OrderReviewBanner
                orderId={orderId}
                review={review}
                canAct
                onChanged={() => startTx(() => router.refresh())}
              />
            )}

            {/* Resumen del cobro + acciones principales. "Agregar
                platos" siempre visible (acción frecuente); "Cobrar
                la cuenta" sólo si queda algo por cobrar; "Cancelar"
                sólo si la cocina no ha plateado. */}
            {(subtotalCents != null || outstandingCents != null) && (
              <div className="rounded-xl border border-hairline bg-op-bg p-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
                    {outstandingCents && outstandingCents > 0
                      ? tr("summaryPending")
                      : tr("summaryTotal")}
                  </div>
                  <div className="font-display text-2xl tabular leading-tight">
                    {fmtCOPauto(
                      outstandingCents != null
                        ? outstandingCents
                        : subtotalCents ?? 0,
                    )}
                  </div>
                  {outstandingCents != null &&
                    outstandingCents > 0 &&
                    subtotalCents != null &&
                    subtotalCents !== outstandingCents && (
                      <div className="font-mono text-[10px] text-op-muted mt-0.5">
                        {tr("summaryOfTotal", { amount: fmtCOPauto(subtotalCents) })}
                      </div>
                    )}
                  {discountCents > 0 && (
                    <div className="font-mono text-[10px] text-terracotta mt-0.5" data-testid="discount-line">
                      {discountOriginLabel(discountOrigin, discountPct, tOrigin) ??
                        (discountPct
                          ? tr("discountApplied", { pct: discountPct })
                          : tr("discountAppliedNoPct"))}{" "}
                      {"− " + fmtCOPauto(discountCents)}
                      {grossSubtotalCents != null && (
                        <>
                          {" · "}
                          {tr("discountBefore", {
                            amount: fmtCOPauto(grossSubtotalCents),
                          })}
                        </>
                      )}
                    </div>
                  )}
                  {discountErr && (
                    <div className="text-danger text-xs mt-1">{discountErr}</div>
                  )}
                </div>
                {canRemoveDiscount && (
                  <button
                    type="button"
                    onClick={dropDiscount}
                    disabled={identifyBusy}
                    className="shrink-0 h-9 px-3 rounded-full border border-danger/40 text-xs text-danger disabled:opacity-60"
                  >
                    {tr("discountRemove")}
                  </button>
                )}
              </div>
            )}

            {/* FACTURA MANUAL: el "comensal" es el CLIENTE de la factura
                —nombre, documento SIN dígito de verificación y correo—, no
                una cuenta de fidelización. Antes esta ficha mostraba el
                bloque de abajo (identificar a un comensal registrado por
                cédula o correo): un NIT ahí nunca encontraba nada, con o
                sin DV. Lo que se guarda es la solicitud de factura de la
                cuenta, la misma que la caja ve cargada al cobrar. */}
            {manual &&
              tenantSlug &&
              !invoiceLocked &&
              orderStatus !== "paid" &&
              orderStatus !== "cancelled" && (
                <div className="rounded-xl border border-hairline bg-op-bg p-3">
                  <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
                    {tr("invoiceCustomerTitle")}
                  </div>
                  {invoiceCustomer ? (
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="min-w-0">
                        <div className="text-sm font-medium break-words">
                          {invoiceCustomer.customerName}
                        </div>
                        <div className="font-mono text-[10px] text-op-muted break-all">
                          {invoiceCustomer.docType} {invoiceCustomer.docNumber}
                          {" · "}
                          {invoiceCustomer.email}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setInvoiceFormOpen(true)}
                        className="h-9 px-3 rounded-full border border-hairline text-xs font-medium hover:bg-ivory"
                      >
                        {tr("invoiceCustomerChange")}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <p className="text-xs text-op-muted flex-1 min-w-[160px]">
                        {tr("invoiceCustomerNone")}
                      </p>
                      <button
                        type="button"
                        onClick={() => setInvoiceFormOpen(true)}
                        className="h-9 px-3 rounded-full bg-ink text-bone text-xs font-medium"
                      >
                        {tr("invoiceCustomerIdentify")}
                      </button>
                    </div>
                  )}
                </div>
              )}

            {/* FACTURA MANUAL: la acción principal. Las manuales casi
                siempre se mandan por correo: "Emitir y enviar factura" la
                emite a nombre del cliente de arriba, la envía con el link
                de pago y la saca de Mesas (queda por cobrar en Cartera).
                Imprimirla sigue abajo, como acción secundaria. */}
            {manual &&
              sendInfo &&
              orderStatus !== "paid" &&
              orderStatus !== "cancelled" && (
                <ManualInvoiceSendCard
                  info={sendInfo}
                  variant="sheet"
                  customerName={invoiceCustomer?.customerName ?? null}
                  customerEmail={invoiceCustomer?.email ?? null}
                  afterIssue="open-order"
                />
              )}

            {/* Comensal identificado + su descuento. Identificarlo es lo
                que aplica el beneficio; quitar el descuento NO borra la
                identidad (el consumo del cliente se sigue registrando).
                En una factura manual no va: ahí el bloque es el de arriba. */}
            {!manual && !invoiceLocked && orderStatus !== "paid" && orderStatus !== "cancelled" && (
              <div className="rounded-xl border border-hairline bg-op-bg p-3">
                <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
                  {tr("customerTitle")}
                </div>

                {customer ? (
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <div className="text-sm font-medium truncate">
                        {customer.name ?? customer.email}
                      </div>
                      <div className="font-mono text-[10px] text-op-muted truncate">
                        {customer.cedula ?? customer.email}
                      </div>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={identifyCustomer} className="flex gap-2 flex-wrap">
                    <input
                      type="text"
                      value={identifyQuery}
                      onChange={(e) => setIdentifyQuery(e.target.value)}
                      placeholder={tr("customerPlaceholder")}
                      className="flex-1 min-w-[160px] h-9 px-3 rounded-lg border border-op-border bg-op-surface text-sm focus:outline-none focus:border-terracotta"
                    />
                    <button
                      type="submit"
                      disabled={identifyBusy || identifyQuery.trim().length === 0}
                      className="h-9 px-3 rounded-full bg-ink text-bone text-xs font-medium disabled:opacity-60"
                    >
                      {identifyBusy ? tr("customerIdentifying") : tr("customerIdentify")}
                    </button>
                  </form>
                )}

                {identifyErr && (
                  <div className="text-danger text-xs mt-2">{identifyErr}</div>
                )}
              </div>
            )}

            {/* Acciones: todas full-width, h-11, rounded-full. Ritmo
                visual uniforme. Ink para la primaria (Agregar),
                terracotta para Cobrar (acción de plata, distinta
                de la primaria), outline para Mover, outline-danger
                para Cancelar. Sólo se muestran cuando hace sentido:
                  - Agregar: siempre que podamos armar la URL
                  - Cobrar: outstanding > 0 + orden no paga/cancelada
                  - Mover: hay mesas libres a donde mover
                  - Cancelar: cocina todavía no plateó (placed/in_kitchen) */}
            {(() => {
              const canCharge =
                outstandingCents != null &&
                outstandingCents > 0 &&
                orderStatus !== "paid" &&
                orderStatus !== "cancelled" &&
                !!tenantSlug;
              // Cancelar cuenta entera SOLO si NINGÚN ítem ha
              // pasado de "placed". Si cocina ya empezó algún
              // plato hay desperdicio sin tracking — el mesero
              // debe cancelar/no cobrar plato por plato con motivo.
              // El backend también enforce'a esto.
              const allItemsStillPlaced = rounds
                .filter((r) => r.status !== "cancelled")
                .flatMap((r) => r.items)
                .every((i) => i.kitchenStatus === "placed" &&
                  !hasPreparationStarted(i, manual ? "manual" : undefined));
              const hasAnyLiveItem = rounds
                .filter((r) => r.status !== "cancelled")
                .some((r) => r.items.length > 0);
              // Una factura manual se descarta entera mientras siga
              // abierta, tenga o no ítems: nada pasó por cocina (el
              // backend también lo sabe).
              const canCancelOrder = invoiceLocked
                ? false
                : manual
                ? orderStatus !== "paid" &&
                  orderStatus !== "cancelled" &&
                  orderStatus !== "paying"
                : hasAnyLiveItem &&
                  allItemsStillPlaced &&
                  orderStatus !== "paid" &&
                  orderStatus !== "cancelled" &&
                  orderStatus !== "paying";
              const canAdd =
                !invoiceLocked && (isMeseroView || (tenantSlug && qrToken));
              const canMove = !manual && !moveLocked && freeTables.length > 0;
              // Línea libre: mientras la cuenta siga abierta. En cobro no —
              // el comensal ya está viendo un total que dejaría de ser cierto
              // (el backend también lo rechaza).
              const canAddFreeLine =
                !invoiceLocked &&
                orderStatus !== "paid" &&
                orderStatus !== "cancelled" &&
                orderStatus !== "paying";
              // Precuenta: mientras la cuenta siga sin pagar y haya algo
              // vivo que mostrar. En "paying" también — es justo cuando la
              // piden — y no depende de quién cobra (chargeLocked).
              const canPrebill =
                orderStatus !== "paid" &&
                orderStatus !== "cancelled" &&
                (hasAnyLiveItem || freeLines.length > 0);
              // Factura ANTES de cobrar: mientras la cuenta no tenga
              // factura. Mismo staff que la precuenta (mesero incluido).
              const canPreInvoice =
                canPrebill &&
                !invoice &&
                !!tenantSlug &&
                (subtotalCents ?? 0) > 0;
              if (
                !canAdd &&
                !canCharge &&
                !canMove &&
                !canSelectToMove &&
                !canCancelOrder &&
                !canRelease &&
                !canAddFreeLine &&
                !canPrebill
              )
                return null;
              // Mientras se seleccionan platos, las acciones de la cuenta se
              // esconden: la única decisión abierta es a qué mesa van los
              // marcados (y salir), y la barra de abajo manda.
              return (
                <div className="space-y-2">
                  {canAdd && (
                    <Link
                      prefetch={false}
                      href={
                        isMeseroView
                          ? `/mesero/pedir/${tableId}`
                          : `/t/${tenantSlug}/menu?table=${qrToken}&op=1`
                      }
                      {...(isMeseroView
                        ? {}
                        : { target: "_blank", rel: "noreferrer" })}
                      className="w-full h-11 rounded-full bg-ink text-bone text-sm font-medium inline-flex items-center justify-center gap-1.5 hover:bg-ink/90"
                    >
                      <span aria-hidden className="text-base leading-none">
                        {"+"}
                      </span>
                      <span>{tr("addDishes")}</span>
                    </Link>
                  )}
                  {canAddFreeLine && (
                    <button
                      type="button"
                      onClick={() => setShowFreeLineSheet(true)}
                      className="mp-btn mp-btn--secondary mp-btn--block"
                    >
                      {tr("addFreeLine")}
                    </button>
                  )}
                  {canRelease && (
                    <ReleaseEmptyTable block ids={[orderId]} onRefresh={() => startTx(() => router.refresh())} />
                  )}
                  {/* Con "solo el administrador cobra", el mesero NO ve
                      Cobrar: ve "Pedir la cuenta", que avisa a caja. El
                      servidor bloquea igual el cobro (chargeGuard.ts) —
                      esto es para que no lo intente y choque contra un
                      403. */}
                  {canCharge && chargeLocked && (
                    <button
                      type="button"
                      onClick={requestBill}
                      disabled={billBusy || billAsked}
                      className="w-full h-11 rounded-full bg-terracotta text-bone text-sm font-medium inline-flex items-center justify-center hover:brightness-95 disabled:opacity-70"
                    >
                      {billAsked
                        ? tr("billRequested")
                        : billBusy
                          ? tr("billRequesting")
                          : tr("requestBill")}
                    </button>
                  )}
                  {canCharge &&
                    !chargeLocked &&
                    (isMeseroView ? (
                      // En la PWA del mesero navegamos in-app (scope
                      // /mesero/) — un <a target="_blank"> hacia /t/* no
                      // hace nada en standalone iOS. Mismo patrón que
                      // "Agregar platos" → /mesero/pedir/[tableId].
                      <Link
                        href={`/mesero/cobrar/${orderId}`}
                        prefetch={false}
                        className="w-full h-11 rounded-full bg-terracotta text-bone text-sm font-medium inline-flex items-center justify-center hover:brightness-95"
                      >
                        {tr("chargeBill")}
                      </Link>
                    ) : (
                      <a
                        href={`/t/${tenantSlug}/pay/${orderId}?op=1`}
                        target="_blank"
                        rel="noreferrer"
                        // En una factura manual la acción principal es
                        // "Emitir y enviar factura" (arriba); cobrar en caja
                        // queda como alternativa.
                        className={
                          manual && sendInfo
                            ? "mp-btn mp-btn--secondary mp-btn--block"
                            : "w-full h-11 rounded-full bg-terracotta text-bone text-sm font-medium inline-flex items-center justify-center hover:brightness-95"
                        }
                      >
                        {tr("chargeBill")}
                      </a>
                    ))}
                  {canPrebill && (
                    <div className="space-y-1.5">
                      <PrintDestinationPicker
                        pref={prebillPrint.pref}
                        disabled={prebillPrint.busy && prebillPrint.remaining === null}
                      />
                      <button
                        type="button"
                        onClick={() => void prebillPrint.run()}
                        disabled={prebillPrint.busy || !prebillPrint.pref.ready}
                        className="mp-btn mp-btn--secondary mp-btn--block"
                      >
                        {prebillPrint.busy && prebillPrint.remaining === null ? tr("prebillPrinting") : tr("prebillPrint")}
                      </button>
                      <div className="flex items-center justify-between gap-2 px-1 font-mono text-[10px] text-op-muted">
                        <span className="min-w-0 leading-snug">
                          <StaffPrintNotice
                            print={prebillPrint}
                            className="leading-snug"
                            sameTab={isMeseroView}
                            canConfigurePrinters={!isMeseroView}
                          />
                        </span>
                        {isMeseroView ? (
                          <Link
                            href={prebillHref}
                            prefetch={false}
                            className="shrink-0 underline hover:text-op-text"
                          >
                            {tr("prebillView")}
                          </Link>
                        ) : (
                          <a
                            href={prebillHref}
                            target="_blank"
                            rel="noreferrer"
                            className="shrink-0 underline hover:text-op-text"
                          >
                            {tr("prebillView")}
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                  {canPreInvoice && tenantSlug && (
                    <PreInvoiceAction
                      orderId={orderId}
                      tenantSlug={tenantSlug}
                      totalLabel={fmtCOPauto(subtotalCents ?? 0)}
                      initialIntent={invoiceIntent}
                      sameTab={isMeseroView}
                      canConfigurePrinters={!isMeseroView}
                      onPrintPrebill={() => void prebillPrint.run()}
                      onIssued={() => startTx(() => router.refresh())}
                      manualInvoice={manual}
                    />
                  )}
                  {canSelectToMove && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoveManyErr(null);
                        setSelectedIds([]);
                        setSelectMode(true);
                      }}
                      className="mp-btn mp-btn--secondary mp-btn--block"
                    >
                      {tr("moveItemsStart")}
                    </button>
                  )}
                  {canMove && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoveErr(null);
                        setShowMoveSheet(true);
                      }}
                      className="mp-btn mp-btn--secondary mp-btn--block"
                    >
                      {tr("moveToTable")}
                    </button>
                  )}
                  {!manual && isMeseroView && moveLocked && (
                    <p className="text-xs text-op-muted leading-relaxed">
                      {tr("moveAdminOnly")}
                    </p>
                  )}
                  {canCancelOrder && (
                    <button
                      type="button"
                      onClick={cancelOrder}
                      disabled={cancelOrderBusy}
                      className="mp-btn mp-btn--danger mp-btn--block"
                    >
                      {cancelOrderBusy
                        ? manual
                          ? tr("cancelManualInvoiceBusy")
                          : tr("cancelBillBusy")
                        : manual
                          ? tr("cancelManualInvoice")
                          : tr("cancelBill")}
                    </button>
                  )}
                </div>
              );
            })()}

            </>}

            {visibleRounds.length === 0 && freeLines.length === 0 && (
              <div className="text-sm text-op-muted">
                {manual ? tr("manualNoItems") : tr("noActiveDishes")}
              </div>
            )}

            {/* Una tarjeta por RONDA y los platos como filas separadas por
                una línea fina. Antes cada plato era su propia tarjeta con
                borde y padding: en el celular una ronda de seis platos
                ocupaba casi tres pantallas (reporte del dueño). */}
            {visibleRounds.map((round) => (
              <section
                key={round.id}
                className="overflow-hidden rounded-xl border border-hairline bg-op-surface"
              >
                {(visibleRounds.length > 1 || round.placedByName) && (
                  <div className="flex flex-wrap items-baseline gap-x-3 border-b border-hairline bg-op-bg/60 px-3 py-1.5 font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
                    {visibleRounds.length > 1 && (
                      <span>{tr("round", { seq: round.seq })}</span>
                    )}
                    {/* Quién montó la ronda: así el mesero sabe a quién
                        preguntarle por un plato que no cargó él. */}
                    <PlacedByLine
                      name={round.placedByName}
                      role={round.placedByRole}
                      className="truncate"
                    />
                  </div>
                )}
                <ul className="divide-y divide-hairline">
                  {round.items.map((it) => {
                    const elapsed = it.preparationStartedAt
                      ? minutesSince(it.preparationStartedAt)
                      : null;
                    const readyElapsed = it.servedAt
                      ? null
                      : it.kitchenStatus === "ready" && it.preparationStartedAt
                        ? minutesSince(it.preparationStartedAt)
                        : null;
                    const canExpedite =
                      !it.servedAt &&
                      it.kitchenStatus !== "ready" &&
                      !it.expediteRequestedAt;
                    if (selectMode) {
                      const checked = selected.includes(it.id);
                      return (
                        <li key={it.id} className={checked ? "bg-terracotta/10" : undefined}>
                          <label className="flex min-h-11 items-center gap-3 px-3 py-2">
                            {it.menuItemId && (
                              <input type="checkbox" checked={checked}
                                disabled={!canMoveItems || (!checked && selected.length >= MOVE_ITEMS_MAX)}
                                onChange={() => toggleSelected(it.id)}
                                className="h-6 w-6 shrink-0 accent-terracotta" />
                            )}
                            <span className="min-w-0 flex-1 break-words text-sm">{it.qty}{"× "}{it.name}</span>
                            <span className="font-mono text-sm tabular">{fmtCOPauto(it.priceCents * it.qty)}</span>
                          </label>
                        </li>
                      );
                    }
                    return (
                      <li key={it.id} className="px-3 py-2.5">
                        <div className="flex items-baseline gap-2">
                          <span className="font-mono tabular text-muted shrink-0">
                            {it.qty}
                            {"×"}
                          </span>
                          <span className="flex-1 text-sm font-medium">
                            {it.name}
                          </span>
                          {/* Lo que aporta la línea a la cuenta. Sin esto el
                              sheet mostraba el pendiente total y ningún
                              precio por plato, así que revisar una cuenta
                              contra la mesa obligaba a abrir la carta. Las
                              líneas libres de más abajo ya lo mostraban. */}
                          <span className="font-mono tabular text-sm shrink-0">
                            {fmtCOPauto(it.priceCents * it.qty)}
                          </span>
                          {/* En una factura manual el "servido" es un
                              sello técnico — mostrarlo confundiría. */}
                          {!manual && (
                            <StatusPill
                              status={
                                it.servedAt
                                  ? "served"
                                  : (it.kitchenStatus as
                                      | "placed"
                                      | "in_kitchen"
                                      | "ready")
                              }
                            />
                          )}
                        </div>
                        {/* El unitario sólo cuando difiere del total de la
                            línea: con qty 1 el número de arriba YA es el
                            unitario y repetirlo es ruido. */}
                        {it.qty > 1 && (
                          <div className="mt-0.5 font-mono tabular text-[11px] text-op-muted">
                            {tr("unitEach", { amount: fmtCOPauto(it.priceCents) })}
                          </div>
                        )}
                        {(it.notes || it.guestName) && (
                          <div className="mt-1 text-xs text-op-muted flex gap-2 flex-wrap">
                            {it.guestName && (
                              <span className="font-mono tracking-wider uppercase text-[10px]">
                                {it.guestName}
                              </span>
                            )}
                            {it.notes && (
                              <span>
                                {"“"}
                                {it.notes}
                                {"”"}
                              </span>
                            )}
                          </div>
                        )}
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          {/* El estado vive solo en el pill de la
                              derecha (StatusPill arriba). Acá solo
                              mostramos el elapsed time cuando aporta
                              info — duplicar "Preparando" / "Por
                              preparar" gastaba espacio sin valor. */}
                          <div className="text-[11px] text-op-muted">
                            {!it.servedAt &&
                              it.kitchenStatus === "in_kitchen" &&
                              elapsed != null &&
                              elapsed > 0 && (
                                <span>{tr("elapsedAgo", { mins: elapsed })}</span>
                              )}
                            {!it.servedAt &&
                              it.kitchenStatus === "ready" &&
                              readyElapsed != null &&
                              readyElapsed > 0 && (
                                <span>
                                  {tr("readyAgo", { mins: readyElapsed })}
                                </span>
                              )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {/* Mover — reasigna ESTE plato a otra
                                mesa. Dos casos reales: el mesero lo
                                cargó en la mesa equivocada, o el
                                comensal se cambió de mesa a mitad de
                                la comida. El segundo caso ocurre con
                                el plato YA ENTREGADO, así que el botón
                                también se muestra para los servidos —
                                el plato conserva su estado y no vuelve
                                a entrar a cocina. El plato puede
                                unirse a una mesa ocupada. */}
                            {!invoiceLocked && !manual && !moveLocked && allTables.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setMoveItemErr(null);
                                  setMoveItemTarget({
                                    itemId: it.id,
                                    name: it.name,
                                  });
                                }}
                                className="font-mono text-[10px] tracking-wider uppercase text-op-muted hover:text-op-text hover:bg-op-bg px-2 py-1 rounded-full"
                              >
                                {tr("moveItem")}
                              </button>
                            )}
                            {/* Después de empezar, sólo el administrador puede
                                cancelar o dejar de cobrar; conservar el historial
                                también protege los platos devueltos a "placed". */}
                            {/* Cancelar vs No cobrar — el botón
                                depende del estado del plato:
                                  - !servedAt → "Cancelar" (kind=cancel).
                                    El cliente nunca lo recibió.
                                  - servedAt → "No cobrar" (kind=comp).
                                    El cliente lo recibió (queja, frío,
                                    cortesía, walkout).
                                Ambos sacan del subtotal pero el reporte
                                admin filtra por kind para distinguir
                                desperdicio vs queja.
                                En una factura manual el plato nunca se
                                entregó (nació "servido" para no pasar por
                                cocina): quitarlo es cancelarlo, no una
                                cortesía. El servidor aplica el mismo
                                criterio. */}
                            {invoiceLocked ? null : cancellationRequiresAdmin(viewerRole, it, manual ? "manual" : undefined) ? (
                              <div className="max-w-[210px] text-right">
                                <button
                                  type="button"
                                  disabled
                                  title={tr("preparedCancellationAdminOnly")}
                                  className="font-mono text-[10px] tracking-wider uppercase text-op-muted/60 px-2 py-1 rounded-full cursor-not-allowed"
                                >
                                  {manual || !it.servedAt ? tr("cancelItem") : tr("compItem")}
                                </button>
                                <p className="text-[11px] leading-snug text-op-muted">
                                  {tr("preparedCancellationAdminOnly")}
                                </p>
                              </div>
                            ) : manual || !it.servedAt ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setCancelTarget({
                                    itemId: it.id,
                                    name: it.name,
                                    kind: "cancel",
                                  })
                                }
                                className="font-mono text-[10px] tracking-wider uppercase text-danger hover:bg-danger/10 px-2 py-1 rounded-full"
                              >
                                {tr("cancelItem")}
                              </button>
                            ) : compLocked ? (
                              // "No cobrar" fuera de la lista de roles del
                              // comercio: deshabilitado y con quién sí
                              // puede en el tooltip (y en la nota al pie de
                              // la lista, que en el celular sí se ve). El
                              // servidor lo rebota igual.
                              <button
                                type="button"
                                disabled
                                aria-disabled="true"
                                title={compOnlyNote}
                                className="font-mono text-[10px] tracking-wider uppercase text-op-muted/60 px-2 py-1 rounded-full cursor-not-allowed"
                              >
                                {tr("compItem")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setCancelTarget({
                                    itemId: it.id,
                                    name: it.name,
                                    kind: "comp",
                                  })
                                }
                                className="font-mono text-[10px] tracking-wider uppercase text-terracotta hover:bg-terracotta/10 px-2 py-1 rounded-full"
                              >
                                {tr("compItem")}
                              </button>
                            )}
                            {it.expediteRequestedAt ? (
                              <span className="font-mono text-[10px] tracking-wider uppercase text-terracotta bg-terracotta/15 px-2 py-0.5 rounded-full">
                                {tr("expedited")}
                              </span>
                            ) : canExpedite ? (
                              <button
                                type="button"
                                onClick={() => expedite(it.id)}
                                disabled={pendingExpedite.has(it.id)}
                                className="font-mono text-[10px] tracking-wider uppercase border border-terracotta/40 text-terracotta hover:bg-terracotta/10 px-2 py-1 rounded-full disabled:opacity-40"
                              >
                                {pendingExpedite.has(it.id)
                                  ? tr("expediting")
                                  : tr("expedite")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}

            {/* Aviso de "No cobrar" bloqueado: sólo si hay algún plato ya
                entregado (los que muestran ese botón) y quien mira no
                puede. En el celular no hay tooltip, así que va en texto. */}
            {!selectMode && compLocked &&
              !manual &&
              !invoiceLocked &&
              rounds.some(
                (r) =>
                  r.status !== "cancelled" &&
                  r.items.some((i) => !!i.servedAt),
              ) && (
                <p className="text-[11px] text-op-muted">
                  {tr("compItem")}
                  {": "}
                  {compOnlyNote}
                </p>
              )}

            {/* Líneas libres: van aparte de las rondas porque no son platos
                — nadie las prepara ni las entrega. Se muestra el impuesto de
                cada una porque se SUMA al precio, y sin verlo el total de la
                cuenta no cuadra con lo que el mesero digitó. */}
            {freeLines.length > 0 && (
              <section className="overflow-hidden rounded-xl border border-hairline bg-op-surface">
                <div className="border-b border-hairline bg-op-bg/60 px-3 py-1.5 font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
                  {tr("freeLinesTitle")}
                </div>
                {/* En modo selección se explica por qué estas filas no traen
                    casilla: un cargo no pasó por cocina y no se traslada
                    (tampoco hoy, de a uno). */}
                {selectMode && (
                  <p className="border-b border-hairline px-3 py-1.5 text-[11px] leading-snug text-op-muted">
                    {tr("moveItemsChargesNote")}
                  </p>
                )}
                <ul className="divide-y divide-hairline">
                  {freeLines.map((l) => {
                    const lineCents = l.priceCents * l.qty;
                    // Misma función que usa el backend para cobrar: si el
                    // sheet hiciera su propia cuenta, tarde o temprano
                    // mostraría un número distinto al que se factura.
                    const taxCents = lineTaxOnTopCents({
                      amountCents: lineCents,
                      taxKind: l.taxKind,
                      taxPct: l.taxPct,
                    });
                    // Cargo con el impuesto del comercio incluido (`taxKind`
                    // null): se muestra lo que va adentro, informativo.
                    const includedCents = lineTaxEmbeddedCents(
                      { amountCents: lineCents, taxKind: l.taxKind, taxPct: l.taxPct },
                      salesTax ?? { kind: "none", pct: 0 },
                    );
                    return (
                      <li
                        key={l.id}
                        className="px-3 py-2.5"
                      >
                        <div className="flex items-baseline gap-2">
                          <span className="font-mono tabular text-muted shrink-0">
                            {l.qty}
                            {"×"}
                          </span>
                          <span className="flex-1 text-sm font-medium">
                            {l.name}
                          </span>
                          <span className="font-mono tabular text-sm shrink-0">
                            {fmtCOPauto(lineCents)}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
                            {taxCents > 0
                              ? tr("freeLineTaxSummary", {
                                  kind:
                                    l.taxKind === "inc"
                                      ? tr("taxKindInc")
                                      : tr("taxKindIva"),
                                  pct: l.taxPct ?? 0,
                                  amount: fmtCOPauto(taxCents),
                                })
                              : includedCents > 0 && salesTax
                                ? tr("freeLineTaxIncludedSummary", {
                                    kind:
                                      salesTax.kind === "inc"
                                        ? tr("taxKindInc")
                                        : tr("taxKindIva"),
                                    pct: salesTax.pct,
                                    amount: fmtCOPauto(includedCents),
                                  })
                                : tr("freeLineNoTax")}
                          </span>
                          {!selectMode && !invoiceLocked && (
                          <button
                            type="button"
                            onClick={() =>
                              setCancelTarget({
                                itemId: l.id,
                                name: l.name,
                                // Una línea libre nunca "se sirvió": quitarla
                                // es cancelarla, no una cortesía de cocina.
                                kind: "cancel",
                              })
                            }
                            className="font-mono text-[10px] tracking-wider uppercase text-danger hover:bg-danger/10 px-2 py-1 rounded-full shrink-0"
                          >
                            {tr("cancelItem")}
                          </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            {/* Lo que salió de la cuenta (quién, cuándo y por qué). Solo
                informativo: no suma a ningún total. */}
            {!selectMode && <LiveCancelledItems orderId={orderId} liveRounds={rounds} liveFreeLines={freeLines} />}

            {/* Barra de selección: pegada al pie de la hoja para que el
                contador y las dos salidas («Mover seleccionados» / «Salir»)
                estén siempre bajo el pulgar, sin tener que volver al tope de
                una cuenta larga. */}
            {selectMode && (
              <div className="sticky bottom-0 -mx-1 space-y-2 border-t border-hairline bg-paper/95 px-1 pt-3 pb-1">
                <div className="flex items-center justify-between gap-2">
                  <span aria-live="polite" className="font-mono text-[11px] tracking-wider uppercase text-op-muted">
                    {tr("moveItemsSelected", { count: selected.length })}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedIds(
                        allSelected ? [] : movableIds.slice(0, MOVE_ITEMS_MAX),
                      )
                    }
                    className="min-h-11 rounded-full px-3 font-mono text-xs uppercase text-op-muted hover:bg-op-bg"
                  >
                    {allSelected
                      ? tr("moveItemsSelectNone")
                      : tr("moveItemsSelectAll")}
                  </button>
                </div>
                {!pickerIds && moveManyErr && <p role="alert" className="text-xs text-danger">{moveManyErr}</p>}
                {movableIds.length > MOVE_ITEMS_MAX && (
                  <p className="text-[11px] leading-snug text-op-muted">
                    {tr("moveItemsMax", { max: MOVE_ITEMS_MAX })}
                  </p>
                )}
                <button
                  type="button"
                  disabled={selected.length === 0}
                  onClick={() => {
                    setMoveManyErr(null);
                    setPickerIds(selected);
                  }}
                  className="inline-flex h-11 w-full items-center justify-center rounded-full bg-ink text-sm font-medium text-bone hover:bg-ink/90 disabled:opacity-40"
                >
                  {tr("moveItemsMove")}
                </button>
                <button
                  type="button"
                  onClick={exitSelectMode}
                  className="mp-btn mp-btn--secondary mp-btn--block"
                >
                  {tr("moveItemsExit")}
                </button>
              </div>
            )}

            {/* El hueco final va aquí y no en el cuerpo: con relleno en el
                cuerpo, la lista asomaba bajo la barra de selección fija. */}
            <p className="text-[10px] text-op-muted pb-5">
              {tr("autoRefreshNote")}
            </p>
            </div>
          </div>
        </div>
      )}

      {cancelTarget && (
        <CancelItemSheet
          itemName={cancelTarget.name}
          kind={cancelTarget.kind}
          onClose={() => setCancelTarget(null)}
          onConfirm={(reason) =>
            cancelItem(cancelTarget.itemId, reason, cancelTarget.kind)
          }
        />
      )}

      {showMoveSheet && !moveLocked && (
        <MoveTableSheet
          sourceTableNumber={tableNumber}
          freeTables={freeTables}
          err={moveErr}
          onClose={() => setShowMoveSheet(false)}
          onPick={(tid) => moveOrderToTable(tid)}
        />
      )}

      {showFreeLineSheet && (
        <FreeLineSheet
          country={country ?? null}
          salesTax={salesTax}
          // Una factura manual se arma con cargos que son ventas del
          // restaurante: nacen con el impuesto de la carta incluido.
          defaultIncluded={manual}
          room={freeLineRoom}
          onClose={() => setShowFreeLineSheet(false)}
          onSubmit={addFreeLine}
        />
      )}

      {invoiceFormOpen && tenantSlug && (
        <InvoiceFormSheet
          tenantSlug={tenantSlug}
          orderId={orderId}
          initial={invoiceCustomer}
          beforePayment
          operatorMode
          onClose={() => setInvoiceFormOpen(false)}
          onSaved={(summary) => {
            setSavedInvoiceRequest(summary);
            startTx(() => router.refresh());
          }}
        />
      )}

      {/* Mesa destino del LOTE: la misma hoja que la de un plato (libre u
          ocupada, mismo texto de ayuda); sólo cambia el encabezado. */}
      {pickerIds && open && !moveLocked && (
        <MoveItemSheet
          eyebrow={tr("moveItemsPickTitle")}
          itemName={tr("moveItemsDishCount", { count: pickerIds.length })}
          allTables={allTables}
          sourceDiscountPct={discountPct}
          err={moveManyErr}
          onClose={() => {
            setPickerIds(null);
            setMoveManyErr(null);
          }}
          onPick={(tid) => moveSelectedToTable(tid)}
        />
      )}

      {moveItemTarget && !moveLocked && (
        <MoveItemSheet
          itemName={moveItemTarget.name}
          allTables={allTables}
          sourceDiscountPct={discountPct}
          err={moveItemErr}
          onClose={() => setMoveItemTarget(null)}
          onPick={(tid) => moveItemToTable(moveItemTarget.itemId, tid)}
        />
      )}
    </>
  );
}

function MoveTableSheet({
  sourceTableNumber,
  freeTables,
  err,
  onClose,
  onPick,
}: {
  sourceTableNumber: number;
  freeTables: FreeTable[];
  err: string | null;
  onClose: () => void;
  onPick: (targetTableId: string) => void | Promise<void>;
}) {
  const tr = useTranslations("opTables");
  const sheetRef = useDialogFocus<HTMLDivElement>();
  const [busy, setBusy] = useState(false);
  async function pick(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      await onPick(id);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="fixed inset-0 z-[60] bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-6"
      onClick={onClose}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr("movePickTitle")}
        tabIndex={-1}
        onKeyDown={trapTabWithin}
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderPaperSpaceY}>
          <div>
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
              {tr("moveFromTable", { number: sourceTableNumber })}
            </div>
            <h2 className="font-display text-2xl mt-1">
              {tr("movePickTitle")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
            aria-label={tr("close")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-4">

        <p className="text-xs text-muted">{tr("moveHint")}</p>

        <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-2">
          {freeTables.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => pick(t.id)}
              disabled={busy}
              className="h-14 rounded-xl bg-op-surface border border-hairline hover:border-ink/40 disabled:opacity-50 flex flex-col items-center justify-center"
              title={t.label ?? undefined}
            >
              <div className="font-display text-lg tabular leading-none">
                {t.number}
              </div>
              {t.label && (
                <div className="text-[10px] text-op-muted mt-0.5 truncate max-w-full px-1">
                  {t.label}
                </div>
              )}
            </button>
          ))}
        </div>

        {err && <div className="text-xs text-danger">{err}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * Picker para mover UN plato a otra mesa. A diferencia de
 * MoveTableSheet (mueve el pedido entero, solo a mesas libres), acá
 * listamos TODAS las otras mesas y marcamos si están ocupadas — el
 * plato se sumará a esa cuenta abierta — o libres — se abre cuenta
 * nueva. El encabezado muestra el nombre del plato que se mueve.
 */
function MoveItemSheet({
  itemName,
  eyebrow,
  sourceDiscountPct,
  allTables,
  err,
  onClose,
  onPick,
}: {
  itemName: string;
  /** Encabezado chico. Sin él, «Mover plato» (el traslado de uno). */
  eyebrow?: string;
  sourceDiscountPct: number | null;
  allTables: AllTable[];
  err: string | null;
  onClose: () => void;
  onPick: (targetTableId: string) => void | Promise<void>;
}) {
  const tr = useTranslations("opTables");
  const sheetRef = useDialogFocus<HTMLDivElement>();
  const discountNoteId = useId();
  const hasDifferentDiscount = (table: AllTable) => (table.discountPct ?? 0) !== (sourceDiscountPct ?? 0);
  const [busy, setBusy] = useState(false);
  async function pick(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      await onPick(id);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="fixed inset-0 z-[60] bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-6"
      onClick={onClose}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={eyebrow ?? tr("moveItemFromDish")}
        tabIndex={-1}
        onKeyDown={trapTabWithin}
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderPaperSpaceY}>
          <div>
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
              {eyebrow ?? tr("moveItemFromDish")}
            </div>
            <h2 className="font-display text-2xl mt-1">{itemName}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
            aria-label={tr("close")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-4">

        <p className="text-xs text-muted">{tr(eyebrow ? "moveItemsHint" : "moveItemHint")}</p>
        {allTables.some(hasDifferentDiscount) && (
          <p id={discountNoteId} className="text-xs text-op-muted">{tr("moveItemsDiscountNotice")}</p>
        )}
        {allTables.length === 0 ? (
          <div className="text-sm text-op-muted">{tr("moveItemNoTables")}</div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(64px,1fr))] gap-2">
            {allTables.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => pick(t.id)}
                disabled={busy}
                className={
                  "h-16 rounded-xl border disabled:opacity-50 flex flex-col items-center justify-center px-1 " +
                  (t.occupied
                    ? "bg-terracotta/10 border-terracotta/40 hover:border-terracotta/70"
                    : "bg-op-surface border-hairline hover:border-ink/40")
                }
                aria-describedby={hasDifferentDiscount(t) ? discountNoteId : undefined}
                title={t.label ?? undefined}
              >
                <div className="font-display text-lg tabular leading-none">
                  {t.number}{hasDifferentDiscount(t) && <sup aria-hidden="true">{"*"}</sup>}
                </div>
                {t.label && (
                  <div className="text-[10px] text-op-muted mt-0.5 truncate max-w-full px-1">
                    {t.label}
                  </div>
                )}
                <div
                  className={
                    "font-mono text-[8px] tracking-wider uppercase mt-0.5 " +
                    (t.occupied ? "text-terracotta" : "text-op-muted")
                  }
                >
                  {t.occupied
                    ? tr("moveItemTableOccupied")
                    : tr("moveItemTableFree")}
                </div>
              </button>
            ))}
          </div>
        )}

        {err && <div role="alert" className="text-xs text-danger">{err}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * Formulario de LÍNEA LIBRE: nombre, cantidad, precio unitario e impuesto.
 *
 * El impuesto se elige por tipo (ninguno / impoconsumo / IVA) y tarifa, y las
 * tarifas ofrecidas salen del país del comercio. Eso es justamente lo que hace
 * falta para facturar una consultoría o un catering con IVA 19% desde un
 * restaurante que en la carta cobra impoconsumo del 8%.
 *
 * El precio se digita con `MoneyInput` (type="text" + inputMode, pesos enteros
 * con separadores de miles). Un `<input type="number">` no sirve acá: con
 * separador decimal el navegador devuelve "" y el valor se pierde.
 */
function FreeLineSheet({
  country,
  salesTax,
  defaultIncluded,
  room,
  onClose,
  onSubmit,
}: {
  country: string | null;
  /** Impuesto del comercio: la opción "incluido en el precio" sólo existe si lo hay. */
  salesTax: RestaurantTax | null;
  /** true ⇒ el selector nace en "incluido" (factura manual). */
  defaultIncluded: boolean;
  /** Lo que la cuenta ya tiene: define el máximo de esta línea. */
  room: OrderRoomInput;
  onClose: () => void;
  /** Devuelve un mensaje de error ya traducido, o null si guardó bien. */
  onSubmit: (input: {
    name: string;
    qty: number;
    unitPriceCents: number;
    taxKind: FreeLineTaxChoice;
    taxPct: number;
  }) => Promise<string | null>;
}) {
  const tr = useTranslations("opTables");
  const sheetRef = useDialogFocus<HTMLDivElement>();
  const canInclude = !!salesTax && salesTax.kind !== "none";
  const [name, setName] = useState("");
  const [qtyRaw, setQtyRaw] = useState("1");
  const [priceDigits, setPriceDigits] = useState("");
  const [taxKind, setTaxKind] = useState<FreeLineTaxChoice>(
    defaultIncluded && canInclude ? "included" : "none",
  );
  const [taxPct, setTaxPct] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const rates = taxKind === "included" ? [0] : salesTaxRates(taxKind, country);
  const qty = qtyRaw === "" ? 0 : Number(qtyRaw);
  const unitPriceCents = pesosToCents(Number(priceDigits || "0"));
  const lineCents = unitPriceCents * qty;
  // Impuesto propio, sumado encima (0 con "incluido": nada se suma).
  const taxCents = lineTaxOnTopCents({
    amountCents: lineCents,
    taxKind: taxKind === "included" ? null : taxKind,
    taxPct,
  });
  // Con "incluido": lo que va DENTRO del precio, sólo para mostrarlo.
  const includedCents =
    taxKind === "included" && salesTax
      ? lineTaxEmbeddedCents({ amountCents: lineCents, taxKind: null, taxPct: null }, salesTax)
      : 0;
  const includedKindLabel =
    salesTax?.kind === "inc" ? tr("taxKindInc") : tr("taxKindIva");
  // La "base" de la vista previa es como la muestra la tirilla: con el
  // impuesto incluido, el precio menos lo que va adentro; si no, el precio.
  const previewBaseCents = lineCents - includedCents;
  // Tope DINÁMICO (`freeLineLimit.ts`): lo que le queda libre a la cuenta con
  // el impuesto elegido. Pasarlo NO apaga el botón en silencio: debajo del
  // precio sale cuánto es el máximo y qué hacer.
  const maxLineCents = maxFreeLineCents(room, {
    taxKind: taxKind === "included" ? null : taxKind,
    taxPct,
  });
  const overMax = lineCents > maxLineCents;

  function changeKind(k: FreeLineTaxChoice) {
    setErr(null);
    setTaxKind(k);
    // La tarifa se resetea a la general del país (la última de la lista): 19%
    // de IVA en Colombia, 16% en México, 8% de impoconsumo. Dejar la anterior
    // al cambiar de tipo produciría combinaciones que el backend rechaza.
    // Con "incluido" no hay tarifa propia: la del comercio manda.
    const next = k === "included" ? [0] : salesTaxRates(k, country);
    setTaxPct(next[next.length - 1] ?? 0);
  }

  const trimmed = name.trim();
  const canSubmit =
    trimmed.length >= 2 &&
    qty >= 1 &&
    qty <= MAX_FREE_LINE_QTY &&
    lineCents > 0 &&
    !overMax &&
    !busy;

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setErr(null);
    try {
      const msg = await onSubmit({
        name: trimmed,
        qty,
        unitPriceCents,
        taxKind,
        taxPct,
      });
      if (msg) setErr(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-[60] bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr("addFreeLine")}
        tabIndex={-1}
        onKeyDown={trapTabWithin}
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderPaperSpaceY}>
          <div>
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
              {tr("freeLinesTitle")}
            </div>
            <h2 className="font-display text-2xl mt-1">{tr("addFreeLine")}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
            aria-label={tr("close")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-4">

        <p className="text-xs text-muted">{tr("freeLineHint")}</p>

        <label className="block">
          <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted mb-1">
            {tr("freeLineName")}
          </div>
          <input
            type="text"
            value={name}
            onChange={(e) => {
              setErr(null);
              setName(e.target.value.slice(0, 120));
            }}
            placeholder={tr("freeLineNamePlaceholder")}
            className="w-full min-h-[44px] px-3 rounded-lg border border-hairline bg-paper text-sm focus:outline-none focus:border-ink/40"
          />
        </label>

        <div className="grid grid-cols-[80px_1fr] gap-3">
          <label className="block">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted mb-1">
              {tr("freeLineQty")}
            </div>
            <input
              type="text"
              inputMode="numeric"
              value={qtyRaw}
              onChange={(e) => {
                setErr(null);
                setQtyRaw(e.target.value.replace(/\D/g, "").slice(0, 3));
              }}
              className="w-full min-h-[44px] px-3 rounded-lg border border-hairline bg-paper text-sm tabular focus:outline-none focus:border-ink/40"
            />
          </label>
          <label className="block">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted mb-1">
              {tr("freeLineUnitPrice")}
            </div>
            <MoneyInput
              value={priceDigits}
              fractionDigits={2}
              onChange={(digits) => {
                setErr(null);
                setPriceDigits(digits);
              }}
              ariaLabel={tr("freeLineUnitPrice")}
              aria-invalid={overMax || undefined}
              className="w-full min-h-[44px] px-3 rounded-lg border border-hairline bg-paper text-sm tabular focus:outline-none focus:border-ink/40"
            />
          </label>
        </div>

        <FreeLineLimitNotice
          lineCents={lineCents}
          maxLineCents={maxLineCents}
          qty={qty}
        />

        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted mb-1">
              {tr("freeLineTaxKind")}
            </div>
            <select
              value={taxKind}
              onChange={(e) => changeKind(e.target.value as FreeLineTaxChoice)}
              className="w-full min-h-[44px] px-3 rounded-lg border border-hairline bg-paper text-sm focus:outline-none focus:border-ink/40"
            >
              {canInclude && salesTax && (
                <option value="included">
                  {tr("taxKindIncluded", { kind: includedKindLabel, pct: salesTax.pct })}
                </option>
              )}
              <option value="none">{tr("taxKindNone")}</option>
              <option value="inc">{tr("taxKindInc")}</option>
              <option value="iva">{tr("taxKindIva")}</option>
            </select>
          </label>
          <label className="block">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted mb-1">
              {tr("freeLineTaxPct")}
            </div>
            <select
              value={String(taxPct)}
              disabled={taxKind === "none" || taxKind === "included"}
              onChange={(e) => {
                setErr(null);
                setTaxPct(Number(e.target.value));
              }}
              className="w-full min-h-[44px] px-3 rounded-lg border border-hairline bg-paper text-sm disabled:opacity-40 focus:outline-none focus:border-ink/40"
            >
              {rates.map((p) => (
                <option key={p} value={String(p)}>
                  {tr("freeLinePctOption", { pct: p })}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Vista previa: el impuesto se SUMA, así que el mesero tiene que ver
            a cuánto queda la línea antes de agregarla a la cuenta. */}
        <div className="rounded-xl border border-hairline bg-op-bg p-3 space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-op-muted">{tr("freeLinePreviewBase")}</span>
            <span className="font-mono tabular">{fmtCOPauto(previewBaseCents)}</span>
          </div>
          {taxCents > 0 && (
            <div className="flex items-center justify-between text-xs">
              <span className="text-op-muted">
                {tr("freeLinePreviewTax", {
                  kind: taxKind === "inc" ? tr("taxKindInc") : tr("taxKindIva"),
                  pct: taxPct,
                })}
              </span>
              <span className="font-mono tabular">{fmtCOPauto(taxCents)}</span>
            </div>
          )}
          {includedCents > 0 && salesTax && (
            // Informativo: ya está dentro del precio, no cambia el total.
            <div className="flex items-center justify-between text-xs">
              <span className="text-op-muted">
                {tr("freeLinePreviewIncluded", {
                  kind: includedKindLabel,
                  pct: salesTax.pct,
                })}
              </span>
              <span className="font-mono tabular">{fmtCOPauto(includedCents)}</span>
            </div>
          )}
          <div className="flex items-center justify-between text-sm font-medium pt-1 border-t border-hairline">
            <span>{tr("freeLinePreviewTotal")}</span>
            <span className="font-mono tabular">
              {fmtCOPauto(lineCents + taxCents)}
            </span>
          </div>
        </div>

        {err && <div className="text-xs text-danger">{err}</div>}

        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className="mp-btn mp-btn--block"
        >
          {busy ? tr("freeLineSubmitBusy") : tr("freeLineSubmit")}
        </button>
        </div>
      </div>
    </div>
  );
}

// Presets de motivo segun kind. Tap a un preset llena el textarea —
// el mesero puede editarlo o tipear libre. Guardamos las CLAVES i18n
// y resolvemos a texto traducido dentro del componente.
const CANCEL_PRESET_KEYS = [
  "presetCancelChangedMind",
  "presetCancelTooSlow",
  "presetCancelOrderError",
  "presetCancelMissingIngredient",
];

const COMP_PRESET_KEYS = [
  "presetCompDisliked",
  "presetCompColdBad",
  "presetCompWrongDish",
  "presetCompCourtesy",
  "presetCompWalkout",
];

function CancelItemSheet({
  itemName,
  kind,
  onClose,
  onConfirm,
}: {
  itemName: string;
  // Decide el copy del sheet + presets + color del CTA + audit kind.
  kind: "cancel" | "comp";
  onClose: () => void;
  onConfirm: (reason: string) => void | Promise<void>;
}) {
  const tr = useTranslations("opTables");
  const sheetRef = useDialogFocus<HTMLDivElement>();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const trimmed = reason.trim();
  const canSubmit = trimmed.length >= 3 && !busy;

  const isComp = kind === "comp";
  const title = isComp ? tr("compSheetTitle") : tr("cancelSheetTitle");
  const subtitle = isComp
    ? tr("compSheetSubtitle")
    : tr("cancelSheetSubtitle");
  const presets = (isComp ? COMP_PRESET_KEYS : CANCEL_PRESET_KEYS).map((k) =>
    tr(k),
  );
  const ctaIdle = isComp ? tr("compCtaIdle") : tr("cancelCtaIdle");
  const ctaBusy = isComp ? tr("compCtaBusy") : tr("cancelCtaBusy");
  const ctaClass = isComp
    ? "mp-btn--accent"
    : "mp-btn--danger-solid";

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    try {
      await onConfirm(trimmed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      // Sin cierre al tocar afuera: un clic perdido borraba el motivo digitado.
      className="fixed inset-0 z-[60] bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={trapTabWithin}
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderPaperSpaceY}>
          <div>
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
              {title}
            </div>
            <h2 className="font-display text-2xl mt-1">{itemName}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
            aria-label={tr("close")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-4">

        <p className="text-xs text-muted">{subtitle}</p>

        <div>
          <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-muted mb-2">
            {tr("reasonLabel")}
          </div>
          <div className="flex flex-wrap gap-2 mb-2">
            {presets.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setReason(p)}
                className={
                  "h-8 px-3 rounded-full text-[11px] font-medium border transition-colors " +
                  (reason === p
                    ? "bg-ink text-bone border-ink"
                    : "bg-paper border-hairline text-ink hover:border-ink")
                }
              >
                {p}
              </button>
            ))}
          </div>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={tr("reasonPlaceholder")}
            rows={2}
            className="w-full px-3 py-2 rounded-lg border border-hairline bg-paper text-sm resize-none"
          />
        </div>

        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className={"mp-btn mp-btn--block " + ctaClass}
        >
          {busy ? ctaBusy : ctaIdle}
        </button>
        </div>
      </div>
    </div>
  );
}

function StatusPill({
  status,
}: {
  status: "placed" | "in_kitchen" | "ready" | "served";
}) {
  const tr = useTranslations("opTables");
  const map: Record<typeof status, { label: string; cls: string }> = {
    placed: { label: tr("statusPlaced"), cls: "bg-op-bg text-op-muted" },
    in_kitchen: {
      label: tr("statusInKitchen"),
      cls: "bg-[#C98A2E]/15 text-[#8F6828]",
    },
    ready: { label: tr("statusReady"), cls: "bg-ok/15 text-ok" },
    served: { label: tr("statusServed"), cls: "bg-op-bg text-op-muted" },
  };
  const m = map[status];
  return (
    <span
      className={
        "shrink-0 font-mono text-[10px] tracking-wider uppercase px-2 py-0.5 rounded-full " +
        m.cls
      }
    >
      {m.label}
    </span>
  );
}

function minutesSince(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
}
