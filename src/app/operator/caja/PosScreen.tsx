"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { formatMoney } from "@/lib/format";
import { POS_HOME_HREF, POS_RETURN_PARAM } from "@/lib/pos/posAwaiting";
import { displayOrderCode } from "@/lib/orderCode";
import type { Locale } from "@/i18n/config";
import type { RestaurantTax } from "@/lib/salesTax";
import { formatItemSelections } from "@/lib/modifiers";
import { PosModifierSheet } from "./PosModifierSheet";
import { isTypingTarget } from "./posKeyboard";
import {
  classifyResponse,
  rejectMessageKey,
  retryAfterMs,
  uncertainReason,
  type OpStep,
  type ResponseVerdict,
  type UncertainReason,
} from "./posResponse";
import {
  addToCart,
  canQuickAdd,
  cartToOrderItems,
  defaultSelections,
  lineAtMaxQty,
  setLineQty,
  type PosMenuItem,
} from "./posCart";
import {
  mergeServerTickets,
  newRoundToken,
  newTicket,
  canRunStep,
  reduceTicket,
  initialPosTickets,
  ticketBusy,
  ticketExits,
  ticketFrozen,
  ticketPendingLines,
  ticketTotalCents,
  ticketUnitCount,
  type SavedTicket,
  type Ticket,
  type TicketEvent,
  type TicketOp,
  type TicketThen,
} from "./posTickets";
import { limitCustomerNameInput, normalizeCustomerName } from "@/lib/orders/customerName";

export type { SavedTicket };

/**
 * LA CAJA — el POS de mostrador.
 *
 * El cliente llega al punto de orden, el cajero arma el pedido y cobra.
 * Todo está puesto para hacerlo rápido con gente esperando: los platos
 * son botones grandes, la búsqueda tiene el foco desde que carga, el
 * caso común se agrega de un toque y sólo se abre la hoja de opciones
 * cuando el plato de verdad necesita que alguien decida algo.
 *
 * Los tiquetes conviven: dos cajas, uno aparcado mientras el cliente se
 * decide, otro a medio cobrar. Un tiquete vive en el navegador mientras
 * se arma y nace en la base al guardarlo o al cobrarlo — así no quedan
 * órdenes vacías de cada vez que alguien tocó un botón sin querer.
 *
 * La cuenta se cobra por el MISMO camino que cualquier otra del
 * comercio: el checkout del personal (`/t/[slug]/pay/[orderId]?op=1`).
 * Acá no hay un segundo motor de cobro.
 */

/**
 * Plazos de la caja. Cortos a propósito: con fila delante, ocho segundos
 * sin respuesta ya son una eternidad, y el estado «incierto» es
 * recuperable —el reintento manda el mismo token y no duplica nada—.
 */
const CALL_TIMEOUT_MS = 8_000;

/** Qué decirle al cajero según por qué quedó incierto el lote. */
const UNCERTAIN_KEY: Record<string, string> = {
  session: "uncertainSession",
  pos_off: "uncertainPosOff",
  offline: "uncertainOffline",
  items: "uncertainItems",
  closed: "uncertainClosed",
  invoiced: "uncertainInvoiced",
  unknown: "sendUncertain",
};
const NAVIGATION_TIMEOUT_MS = 8_000;

// Una entrada del historial se lee al hidratar, también al volver con Atrás.
const subscribeToHistory = (notify: () => void) => {
  window.addEventListener("popstate", notify);
  return () => window.removeEventListener("popstate", notify);
};
const serverEntry = () => undefined;
function currentEntryOrder(): string | null | false {
  // Durante una navegación de React la URL todavía puede ser la del checkout.
  // Sólo una entrada limpia de esta pantalla puede tener una selección previa.
  const url = new URL(window.location.href);
  if (url.pathname !== POS_HOME_HREF || url.searchParams.has(POS_RETURN_PARAM)) return false;
  const state = window.history.state;
  return state && "posOrderId" in state ? state.posOrderId : false;
}

export function PosScreen({
  tenantSlug,
  locale,
  currency,
  salesTax,
  categories,
  items,
  bestSellerIds,
  posTipSuggested,
  initialTickets,
  returnOrderId,
}: {
  tenantSlug: string;
  locale: Locale;
  currency: string;
  salesTax: RestaurantTax;
  categories: { id: string; label: string; parentId: string | null }[];
  items: PosMenuItem[];
  bestSellerIds: string[];
  /** El interruptor del dueño: ¿se ofrece propina al cobrar en la caja? */
  posTipSuggested: boolean;
  initialTickets: SavedTicket[];
  returnOrderId: string | null;
}) {
  const t = useTranslations("opPos");
  const router = useRouter();
  const money = (cents: number) => formatMoney(cents, { currency, locale });

  const [tickets, setTickets] = useState(() => initialPosTickets(initialTickets, returnOrderId));
  const [activeKey, setActiveKey] = useState(tickets[0].key);
  const entryOrder = useSyncExternalStore(subscribeToHistory, currentEntryOrder, serverEntry);
  const [entryRead, setEntryRead] = useState(false);
  if (!entryRead && entryOrder !== undefined) {
    setEntryRead(true);
    if (entryOrder !== false && entryOrder !== returnOrderId) {
      const restored = initialPosTickets(initialTickets, entryOrder);
      setTickets(restored);
      setActiveKey(restored[0].key);
    }
  }
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openItem, setOpenItem] = useState<PosMenuItem | null>(null);
  // En una pantalla angosta el tiquete arranca PLEGADO: con fila de
  // gente el cajero pasa el rato eligiendo productos, no mirando el
  // total. En una caja ancha no aplica: ahí el tiquete es una columna.
  const [sheetOpen, setSheetOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const active = tickets.find((x) => x.key === activeKey) ?? tickets[0];

  useLayoutEffect(() => {
    if (!entryRead) return;
    const url = new URL(window.location.href);
    if (url.pathname !== POS_HOME_HREF) return;
    const state = { posOrderId: active.orderId };
    if (url.searchParams.has(POS_RETURN_PARAM)) {
      url.searchParams.delete(POS_RETURN_PARAM);
      window.history.replaceState(state, "", url);
    } else {
      window.history.replaceState({ ...window.history.state, ...state }, "");
    }
  }, [entryRead, active.orderId]);

  /**
   * UNA OPERACIÓN A LA VEZ EN TODA LA CAJA. Mientras haya una sin
   * resolver —en vuelo, incierta, esperando que el cajero acepte el
   * total vigente, o abriendo el cobro— no se marca nada, no se cambia
   * de ficha, no se abre otra y no se cobra. Da igual en qué ficha esté:
   * dejar las demás vivas fue lo que acabó duplicando importes.
   */
  const pendingTicket = tickets.find((x) => x.op !== null) ?? null;
  const frozen = pendingTicket !== null;
  /**
   * LA FICHA ACTIVA TIENE UN COBRO EN CURSO (datáfono pedido, efectivo
   * pedido). Esa cuenta está en `paying`: el servidor ya rebota una
   * línea nueva (`order_closed`) y el descarte (`ticket_not_empty`), así
   * que la caja lo dice ANTES del rebote en vez de dejar al cajero
   * marcar platos que se van a perder.
   *
   * Lo que NO bloquea: cambiar de ficha, abrir otra y «Cobrar» — el
   * cobro es justo adónde hay que ir, porque la solicitud se cancela o
   * se retoma en el checkout de esa cuenta.
   */
  const awaiting = active.awaitingPaymentCents > 0;
  /**
   * Hay alguien trabajando: una petición en vuelo, un reintento
   * automático esperando su turno o una navegación al cobro en camino.
   * Mientras sea cierto, «Un momento…» es la verdad; cuando deja de
   * serlo, la ficha TIENE que ofrecer una salida (`ticketExits`).
   */
  const busy = pendingTicket !== null && ticketBusy(pendingTicket);

  /**
   * EL TRABAJO DIFERIDO Y SU DUEÑO.
   *
   * Dos cosas esperan antes de actuar: el reintento automático que pide
   * un 429 y el plazo de la navegación al cobro. Las dos tienen que
   * poder invalidarse —al DESMONTAR la caja y al RELEVARLAS otra
   * operación— porque despertar tarde significa mandar una petición que
   * ya no corresponde: así se registró el mismo café en dos cuentas.
   *
   * `timerGen` es la generación vigente, y al despertar se comprueba
   * contra el dueño de AHORA, no contra la copia de antes de dormirse.
   * Ojo: ESCONDER LA PESTAÑA NO CANCELA NADA. La caja sigue montada y
   * el cajero sigue esperando su reintento; lo que lo cancela es
   * desmontarse o que llegue un relevo.
   */
  const timerGen = useRef(0);
  const liveTimers = useRef(new Set<(alive: boolean) => void>());

  /** Espera `ms` y dice si al despertar SIGUE siendo el dueño. */
  function waitTurn(ms: number, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let id: ReturnType<typeof setTimeout> | null = null;
      const finish = (alive: boolean) => {
        if (id !== null) clearTimeout(id);
        liveTimers.current.delete(finish);
        resolve(alive);
      };
      liveTimers.current.add(finish);
      id = setTimeout(() => finish(timerGen.current === gen), ms);
    });
  }

  /** Releva el trabajo diferido: nadie que despierte después actúa. */
  function takeOverTimers() {
    timerGen.current += 1;
    for (const finish of [...liveTimers.current]) finish(false);
    return timerGen.current;
  }

  useLayoutEffect(
    () => () => {
      // Desmontarse ES un relevo: ninguna espera pendiente manda nada.
      timerGen.current += 1;
      for (const finish of [...liveTimers.current]) finish(false);
    },
    [],
  );

  function patchTicket(key: string, patch: (t: Ticket) => Ticket) {
    setTickets((prev) => prev.map((x) => (x.key === key ? patch(x) : x)));
  }
  function patchActive(patch: (t: Ticket) => Ticket) {
    patchTicket(active.key, patch);
  }

  /**
   * CADA REFRESCO DEL SERVIDOR MANDA SOBRE LO GUARDADO. Sin esto, los
   * tiquetes sólo se leían al montar: al retomar uno ya enviado, la
   * pantalla seguía creyendo que su carrito estaba sin mandar y lo
   * volvía a mandar al cobrar — el cliente pagaba el plato dos veces.
   * El carrito sin enviar y el nombre a medio escribir se conservan.
   *
   * Se ajusta DURANTE el render, comparando con el último paquete que
   * llegó, y no en un efecto: React rehace el render enseguida, sin
   * pintar el estado viejo y sin la cascada de commits que provoca un
   * `setState` dentro de `useEffect`.
   */
  const [lastServerTickets, setLastServerTickets] = useState(initialTickets);
  if (lastServerTickets !== initialTickets) {
    setLastServerTickets(initialTickets);
    const merged = mergeServerTickets(tickets, initialTickets);
    if (merged.some((ticket) => ticket.key === activeKey)) {
      setTickets(merged);
    } else {
      // Un refresco también puede enterarse del saldo después de mostrar la
      // ficha anterior. No trasladar la selección a otro cliente de la fila.
      const empty = merged.find((ticket) => !ticket.orderId && !ticket.cart.length && !ticket.op && !ticket.customerName);
      const blank = empty ?? newTicket();
      setTickets(empty ? merged : [blank, ...merged]);
      setActiveKey(blank.key);
    }
  }

  // ── Catálogo ──────────────────────────────────────────────────────
  const bestSellers = useMemo(() => {
    const order = new Map(bestSellerIds.map((id, i) => [id, i]));
    return items
      .filter((i) => order.has(i.id))
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }, [items, bestSellerIds]);

  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (q) {
      const norm = (s: string) =>
        s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase();
      const nq = norm(q);
      return items.filter((i) => norm(i.name).includes(nq));
    }
    if (categoryId === null) return bestSellers.length > 0 ? bestSellers : items;
    return items.filter((i) => i.categoryId === categoryId);
  }, [items, bestSellers, categoryId, query]);

  const countByCategory = useMemo(() => {
    const out = new Map<string, number>();
    for (const i of items) out.set(i.categoryId, (out.get(i.categoryId) ?? 0) + 1);
    return out;
  }, [items]);

  // ── Agregar ───────────────────────────────────────────────────────
  function pick(item: PosMenuItem) {
    // Una operación a la vez: con una en curso no entra ni sale nada.
    if (!item.available || frozen || awaiting) return;
    if (canQuickAdd(item)) {
      patchActive((x) => ({
        ...x,
        cart: addToCart(x.cart, item, { selections: defaultSelections(item) }),
      }));
      return;
    }
    setOpenItem(item);
  }

  // ── Teclado: la caja se maneja sin soltar el teclado ──────────────
  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (openItem) return; // la hoja tiene su propio teclado
      const target = e.target as HTMLElement | null;
      const typing = isTypingTarget(target);
      if (e.key === "F2" || (e.key === "/" && !typing)) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === "F3") {
        e.preventDefault();
        // En compacto el nombre vive dentro del cajón: primero se abre.
        setSheetOpen(true);
        requestAnimationFrame(() => {
          nameRef.current?.focus();
          nameRef.current?.select();
        });
      } else if (e.key === "Escape" && typing) {
        (target as HTMLInputElement).blur();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openItem]);

  // ── Guardar y cobrar ──────────────────────────────────────────────
  // Lo que está EN VUELO cuenta como del tiquete: si no, al fallar un
  // envío el cajero vería desaparecer la comida que acaba de marcar.
  const total = ticketTotalCents(active);
  const lineCount = ticketUnitCount(active);
  const taxCents =
    salesTax.kind === "none" || total === 0
      ? 0
      : Math.round((total * salesTax.pct) / (100 + salesTax.pct));

  /**
   * UNA LLAMADA, con plazo. Sin esto una petición retenida dejaba la
   * caja en «Un momento…» para siempre: «Reintentar» sólo aparecía
   * cuando el `fetch` terminaba, y no terminaba nunca.
   */
  type CallResult = {
    verdict: ResponseVerdict;
    reason: UncertainReason;
    /** Lo que pide esperar un 429, acotado. */
    retryMs: number;
  };

  async function call(
    step: OpStep,
    url: string,
    init?: RequestInit,
    opts: { orderId?: string | null; requireTokenMark?: boolean } = {},
  ): Promise<CallResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      const contentType = res.headers.get("content-type");
      const body = (contentType ?? "").toLowerCase().includes("application/json")
        ? await res.json().catch(() => null)
        : null;
      const read = { status: res.status, contentType, body };
      const retryMs = res.status === 429 ? retryAfterMs(res.headers.get("retry-after")) : 0;
      return {
        verdict: classifyResponse(step, read, opts),
        reason: uncertainReason(read),
        retryMs,
      };
    } catch {
      // Red caída o plazo vencido: la petición pudo confirmarse igual.
      return { verdict: { kind: "uncertain" }, reason: "offline", retryMs: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Un evento de la máquina: al estado de React y a la copia local. */
  function send(key: string, live: Ticket, e: TicketEvent): Ticket {
    patchTicket(key, (x) => reduceTicket(x, e));
    return reduceTicket(live, e);
  }

  /** El orden de los pasos, para saber cuáles ya están confirmados. */
  const STEP_ORDER: OpStep[] = ["open", "rename", "round", "total"];
  const isDone = (op: TicketOp, step: OpStep) =>
    op.done !== null && STEP_ORDER.indexOf(op.done) >= STEP_ORDER.indexOf(step);

  /**
   * CORRE LA OPERACIÓN desde el último paso confirmado. Cada desenlace
   * es un evento de la máquina; un paso que no confirma corta la
   * secuencia dejando `done` donde estaba, para que el reintento repita
   * exactamente lo que falta — ni más ni menos.
   */
  async function runOp(key: string, snapshot: Ticket, op: TicketOp, gen: number): Promise<Ticket> {
    // Se avanza una copia local con las MISMAS funciones puras que el
    // estado de React: entre dos pasos no hay re-render del que leer.
    let live = snapshot;
    const push = (e: TicketEvent) => {
      live = send(key, live, e);
    };
    const token = op.token;
    const bad = (r: CallResult, step: OpStep): Ticket => {
      const v = r.verdict;
      if (v.kind === "gone") push({ type: "gone", token, reason: t("errorTicketGone") });
      else if (v.kind === "rejected") {
        push({ type: "rejected", token, reason: t(rejectMessageKey(v.code)), code: v.code });
      } else {
        push({
          type: "uncertain",
          token,
          step,
          reason: r.reason,
          // El plazo que pidió el 429, en reloj: quien espera comprueba
          // contra él, y la pantalla cuenta los segundos que faltan.
          scheduledUntil: r.retryMs > 0 ? Date.now() + r.retryMs : null,
        });
      }
      return live;
    };

    let { orderId, tableId, shortCode } = snapshot;

    if (!orderId || !tableId) {
      const r = await call("open", "/api/operator/pos/tickets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ customerName: op.name }),
      });
      if (gen !== timerGen.current) return live;
      if (r.verdict.kind !== "ok") return bad(r, "open");
      const body = (r.verdict as { kind: "ok"; body: Record<string, unknown> }).body;
      orderId = body.orderId as string;
      tableId = body.tableId as string;
      shortCode = body.shortCode as string;
      push({ type: "stepDone", token, step: "open", orderId, tableId, shortCode });
    }

    if (!isDone(op, "rename") && snapshot.nameDirty && op.name !== snapshot.savedName) {
      // Borrarlo manda `null`. Si no lo tocó no se manda nada, así no le
      // devuelve a la base el nombre que la otra caja acaba de poner.
      const r = await call("rename", "/api/operator/pos/tickets", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId, customerName: op.name }),
      });
      if (gen !== timerGen.current) return live;
      if (r.verdict.kind !== "ok") return bad(r, "rename");
      push({ type: "stepDone", token, step: "rename" });
    }

    if (!isDone(op, "round") && op.lines.length > 0) {
      // La MISMA ruta que usa el mesero y el comensal: un solo motor de
      // órdenes, con sus impuestos, estaciones y descuentos.
      const r = await call(
        "round",
        `/api/tenant/${tenantSlug}/orders`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tableId,
            orderId,
            roundToken: token,
            items: cartToOrderItems(op.lines),
          }),
        },
        {
          orderId,
          // Si este lote ya estuvo incierto, sólo lo resuelve una
          // respuesta POSTERIOR a la consulta del token.
          requireTokenMark: op.roundEverUncertain,
        },
      );
      if (gen !== timerGen.current) return live;
      if (r.verdict.kind !== "ok") return bad(r, "round");
      push({ type: "stepDone", token, step: "round" });
    }

    if (op.then !== "charge") {
      push({ type: "finished", token });
      return live;
    }

    if (!isDone(op, "total")) {
      // EL IMPORTE VIGENTE, del servidor. Aunque el cajero no haya
      // escrito nada, el precio pudo cambiar o la otra caja pudo
      // agregarle algo a esta misma cuenta.
      const r = await call(
        "total",
        `/api/operator/pos/tickets?orderId=${orderId}`,
        undefined,
        { orderId },
      );
      if (gen !== timerGen.current) return live;
      if (r.verdict.kind !== "ok") return bad(r, "total");
      push({
        type: "stepDone",
        token,
        step: "total",
        outstandingCents: (r.verdict as { kind: "ok"; body: Record<string, unknown> })
          .body.outstandingCents as number,
      });
    }
    return live;
  }

  /** Descartar también es una operación: congela igual. */
  async function runDiscard(
    key: string,
    snapshot: Ticket,
    orderId: string,
    token: string,
    gen: number,
  ): Promise<Ticket> {
    let live = snapshot;
    const push = (e: TicketEvent) => {
      live = send(key, live, e);
    };
    const r = await call("discard", "/api/operator/pos/tickets", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId }),
    });
    if (gen !== timerGen.current) return live;
    const v = r.verdict;
    if (v.kind === "ok") push({ type: "finished", token });
    else if (v.kind === "gone") push({ type: "gone", token, reason: t("errorTicketGone") });
    else if (v.kind === "rejected") {
      push({ type: "rejected", token, reason: t(rejectMessageKey(v.code)), code: v.code });
    } else {
      push({
        type: "uncertain",
        token,
        step: "discard",
        reason: r.reason,
        scheduledUntil: r.retryMs > 0 ? Date.now() + r.retryMs : null,
      });
    }
    return live;
  }

  /**
   * UN SOLO DUEÑO DEL REINTENTO. Lleva la operación hasta su final y,
   * si el desenlace fue incierto, la reintenta UNA vez con la misma
   * copia y el mismo token, desde el paso que quedó sin confirmar y
   * respetando el `Retry-After` del 429.
   *
   * Mientras espera, la máquina lleva el plazo puesto y la pantalla no
   * ofrece el botón: pulsarlo y que además saltara el automático abrió
   * dos cuentas y registró el mismo café en las dos. Al despertar se
   * comprueba contra el dueño VIGENTE —no contra la copia de antes de
   * dormirse— y, si perdimos la vez, la espera se deja de anunciar para
   * que el cajero recupere su salida.
   *
   * Vale igual para los cinco pasos, descarte incluido: el DELETE
   * también puede volver con un 429.
   */
  async function runWithRetry(
    key: string,
    begun: Ticket,
    op: TicketOp,
    run: (live: Ticket, op: TicketOp) => Promise<Ticket>,
  ): Promise<Ticket> {
    const gen = timerGen.current;
    const token = op.token;
    let live = await run(begun, op);
    if (gen !== timerGen.current || live.op?.state !== "uncertain" || live.op.autoRetried) return live;
    const espera = live.op.retryAt === null ? 0 : Math.max(0, live.op.retryAt - Date.now());
    if (espera > 0) await waitTurn(espera, gen);
    if (gen !== timerGen.current) return live;
    // El lote tiene que SEGUIR esperando con este token: mientras el
    // temporizador dormía, un refresco pudo confirmarlo.
    if (!canRunStep(live, token)) return live;
    live = send(key, live, { type: "retry", token });
    return live.op ? run(live, live.op) : live;
  }

  /**
   * Arranca una operación sobre el tiquete activo y la lleva hasta el
   * final. Relevar los temporizadores es lo primero: lo que quedara
   * esperando de una operación anterior no manda nada.
   */
  async function operate(then: TicketThen) {
    if (frozen) return;
    const key = active.key;
    const token = newRoundToken();
    const begun = reduceTicket(active, {
      type: "begin",
      token,
      name: normalizeCustomerName(active.customerName),
      then,
      shownTotalCents: total,
    });
    if (!begun.op) return;
    const gen = takeOverTimers();
    patchTicket(key, () => begun);
    const live = await runWithRetry(key, begun, begun.op, (l, o) => runOp(key, l, o, gen));
    if (gen === timerGen.current) settle(key, live);
  }

  /**
   * «Reintentar» del lote incierto, o de la navegación que no llegó.
   * No se ofrece mientras haya un reintento automático esperando, así
   * que no puede competir con él.
   */
  async function retryOp() {
    const key = active.key;
    const op = active.op;
    if (!op || op.retryAt !== null) return;
    if (op.state !== "uncertain" && op.state !== "navigating") return;
    const gen = takeOverTimers();
    if (op.state === "navigating") {
      // El aviso se va mientras se vuelve a intentar abrir el cobro; si
      // tampoco llega, el plazo lo trae de vuelta.
      const retried = send(key, active, { type: "retryNavigation", token: op.token });
      goCharge(key, retried, op.token);
      return;
    }
    let live = send(key, active, { type: "retry", token: op.token });
    if (!live.op) return;
    live =
      live.op.kind === "discard" && live.orderId
        ? await runDiscard(key, live, live.orderId, live.op.token, gen)
        : await runOp(key, live, live.op, gen);
    if (gen === timerGen.current) settle(key, live);
  }

  /** Lo que toca cuando la operación llega a su final. */
  function settle(key: string, live: Ticket) {
    const op = live.op;
    if (op?.state === "navigating") {
      goCharge(key, live, op.token);
      return;
    }
    if (op?.state === "confirming") {
      // El cajero tiene que VER el importe nuevo y decidir: la hoja se
      // abre sola, que en compacto está plegada.
      setSheetOpen(true);
      return;
    }
    if (op) return; // incierta: la caja espera a que toque Reintentar.
    if (live.rejected) return; // el motivo ya está a la vista.
    // Guardado sin cobro: el tiquete se queda en la tira y se abre uno
    // en blanco. (El descarte lo cierra su propio camino.)
    openBlankTicket(false, key);
  }

  /** Abre un tiquete en blanco; si `remove`, saca el anterior de la tira. */
  function openBlankTicket(remove: boolean, key: string) {
    const fresh = newTicket();
    setTickets((prev) => [...(remove ? prev.filter((x) => x.key !== key) : prev), fresh]);
    setActiveKey(fresh.key);
    setSheetOpen(false);
    router.refresh();
  }

  /**
   * Abre el cobro. La caja NO se descongela: la pantalla se desmonta al
   * navegar. Si la navegación no llega, aparece un aviso con
   * «Reintentar» — nunca una caja editable con un cobro a medio abrir.
   */
  function goCharge(key: string, live: Ticket, token: string) {
    if (!live.orderId) return;
    const gen = timerGen.current;
    // El plazo de la navegación es trabajo diferido como el reintento:
    // si la caja se desmontó —o sea, si la navegación SÍ llegó— nadie
    // avisa de un fallo que no hubo.
    void waitTurn(NAVIGATION_TIMEOUT_MS, gen).then((alive) => {
      if (alive) patchTicket(key, (x) => reduceTicket(x, { type: "navigationFailed", token }));
    });
    // LA PROPINA LA DECIDE EL DUEÑO, y se respeta construyendo la URL:
    // el checkout ya valida `?tip=<pct>` (entero 0..30). Con el
    // interruptor apagado va `tip=0` y no sugiere nada; encendido no se
    // manda el parámetro y ofrece su sugerencia de siempre. Cero líneas
    // en el motor de propinas.
    const tip = posTipSuggested ? "" : "&tip=0";
    router.push(`/t/${tenantSlug}/pay/${live.orderId}?op=1${tip}`);
  }

  /**
   * La cuenta ya tiene factura emitida: lo marcado se lleva a una ficha
   * nueva y esta se queda como está en la base.
   */
  function moveToNewTicket() {
    const lineas = active.cart;
    if (lineas.length === 0) return;
    patchTicket(active.key, (x) => ({ ...x, cart: [], rejected: null, rejectedCode: null }));
    const fresh = { ...newTicket(), cart: lineas };
    setTickets((prev) => [...prev, fresh]);
    setActiveKey(fresh.key);
    router.refresh();
  }

  /** El cajero aceptó (o no) el importe vigente. */
  async function confirmTotal(accept: boolean) {
    const key = active.key;
    const op = active.op;
    if (op?.state !== "confirming") return;
    const live = reduceTicket(active, {
      type: accept ? "confirmTotal" : "cancelTotal",
      token: op.token,
    });
    patchTicket(key, () => live);
    // Al cancelar, el importe visible pasa a ser el del servidor.
    if (accept) goCharge(key, live, op.token);
    else router.refresh();
  }

  async function saveAndNext() {
    if (lineCount === 0 || awaiting) return;
    await operate("next");
  }

  /**
   * COBRAR = guardar y, SÓLO con todo confirmado y el importe vigente
   * comprobado, navegar. Antes se navegaba con ediciones aceptadas sin
   * confirmar y el checkout abría con menos platos de los que mostraba.
   */
  async function charge() {
    if (lineCount === 0) return;
    await operate("charge");
  }

  async function discard() {
    if (lineCount > 0 || frozen || awaiting) return;
    const key = active.key;
    const { orderId } = active;
    if (!orderId) {
      openBlankTicket(true, key);
      return;
    }
    const token = newRoundToken();
    const begun = reduceTicket(active, { type: "beginDiscard", token });
    if (!begun.op) return;
    const gen = takeOverTimers();
    patchTicket(key, () => begun);
    // El MISMO camino que el guardado: el DELETE es idempotente, pero
    // también puede volver con un 429, y antes su reintento salía de
    // inmediato y se comía el `Retry-After`.
    const live = await runWithRetry(key, begun, begun.op, (l, o) =>
      runDiscard(key, l, orderId, o.token, gen),
    );
    if (gen === timerGen.current && !live.op && !live.rejected) openBlankTicket(true, key);
  }

  const ticketLabel = (x: Ticket) =>
    x.customerName.trim() || (x.shortCode ? displayOrderCode(x.shortCode) : t("ticketNew"));

  return (
    <div
      className="@container flex flex-1 min-h-0 flex-col overflow-hidden bg-op-bg"
      // Alto de la barra del tiquete en compacto (resumen + «Cobrar» +
      // zona segura): la rejilla reserva ese hueco para que la última
      // fila de productos no quede debajo. `env()` existe en el
      // Firefox 107 del datáfono; `calc` y las variables, también.
      style={{ "--pos-dock": "calc(126px + env(safe-area-inset-bottom, 0px))" } as React.CSSProperties}
    >
      {/* ── Tira de tiquetes ── */}
      <div className="shrink-0 flex items-center gap-2 px-3 h-[52px] py-2 bg-ink text-bone overflow-x-auto">
        <span className="font-mono text-[10px] tracking-[0.16em] uppercase opacity-60 shrink-0 pr-1">
          {t("title")}
        </span>
        {tickets.map((x) => {
          // LA MISMA suma que el detalle: con un lote en vuelo la tira
          // enseñaba cero mientras el detalle decía $2.800.
          const amount = ticketTotalCents(x);
          return (
            <button
              key={x.key}
              type="button"
              aria-current={x.key === active.key}
              disabled={frozen}
              onClick={() => {
                setActiveKey(x.key);
                setSheetOpen(false);
              }}
              className={
                "shrink-0 h-9 px-3 rounded-[9px] text-sm inline-flex items-center gap-2 border transition-colors " +
                (x.key === active.key
                  ? "bg-bone text-ink border-bone font-semibold"
                  : "border-bone/25 text-bone")
              }
            >
              {/* Cobro en curso en ESA ficha: un punto, sin texto, para
                  no robarle alto al catálogo. El detalle lo explica. */}
              {x.awaitingPaymentCents > 0 && (
                <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-terracotta shrink-0" />
              )}
              <span className="max-w-[10rem] truncate">{ticketLabel(x)}</span>
              <span className="font-mono text-[11px] opacity-60 tabular">{money(amount)}</span>
            </button>
          );
        })}
        <button
          type="button"
          disabled={frozen}
          onClick={() => {
            const fresh = newTicket();
            setTickets((prev) => [...prev, fresh]);
            setActiveKey(fresh.key);
            setQuery("");
            setSheetOpen(false);
          }}
          className="shrink-0 h-9 px-3 rounded-[9px] text-sm border border-dashed border-bone/40 text-bone/85"
        >
          {t("newTicket")}
        </button>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 @[62rem]:grid-cols-[150px_1fr_330px]">
        {/* ── Categorías (sólo escritorio) ── */}
        <nav className="hidden @[62rem]:block border-r border-op-border bg-op-surface p-2.5 overflow-y-auto">
          <CategoryButton
            label={t("bestSellers")}
            active={categoryId === null}
            onClick={() => setCategoryId(null)}
          />
          {categories.map((c) => (
            <CategoryButton
              key={c.id}
              label={c.label}
              count={countByCategory.get(c.id)}
              active={categoryId === c.id}
              onClick={() => setCategoryId(c.id)}
            />
          ))}
        </nav>

        {/* ── Productos ── */}
        <section className="min-w-0 flex flex-col overflow-hidden">
          <div className="shrink-0 px-3 @[62rem]:px-4 py-2.5 border-b border-op-border flex items-center gap-2">
            <label className="mp-search-field flex-1">
              {/* Glifo decorativo, no texto: el campo ya tiene su
                  etiqueta accesible. */}
              <span aria-hidden className="font-mono text-xs">
                {"⌕"}
              </span>
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t("searchLabel")}
                placeholder={t("searchPlaceholder")}
                className="w-full bg-transparent outline-none text-[15px]"
              />
            </label>
            {query && (
              <button type="button" onClick={() => setQuery("")} className="mp-btn mp-btn--secondary mp-btn--sm">
                {t("clear")}
              </button>
            )}
          </div>

          {/* Categorías en compacto */}
          <div className="@[62rem]:hidden shrink-0 flex gap-1.5 px-3 py-2 overflow-x-auto border-b border-op-border bg-op-surface">
            <button
              type="button"
              aria-pressed={categoryId === null}
              onClick={() => setCategoryId(null)}
              className="mp-chip shrink-0"
            >
              {t("bestSellers")}
            </button>
            {categories.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={categoryId === c.id}
                onClick={() => setCategoryId(c.id)}
                className="mp-chip shrink-0"
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 @[62rem]:p-4 pb-[var(--pos-dock)] @[62rem]:pb-4">
            {visible.length === 0 ? (
              <p className="text-sm text-op-muted py-8 text-center">{t("noResults")}</p>
            ) : (
              <div data-pos-grid className="grid gap-2.5 grid-cols-[repeat(auto-fill,minmax(140px,1fr))]">
                {visible.map((item) => {
                  const inCart = active.cart
                    .filter((l) => l.itemId === item.id)
                    .reduce((s, l) => s + l.qty, 0);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      // Con una operación sin resolver no entra nada:
                      // el catálogo se apaga para que se vea.
                      disabled={!item.available || frozen}
                      onClick={() => pick(item)}
                      className={
                        "relative min-h-[92px] p-3 rounded-[14px] border text-left flex flex-col justify-between gap-2 transition-colors " +
                        (item.available
                          ? "bg-op-surface border-op-border hover:border-hairline-2"
                          : "bg-op-bg border-dashed border-op-border opacity-55 cursor-not-allowed")
                      }
                    >
                      {inCart > 0 && (
                        <span className="absolute -top-2 -left-2 min-w-[24px] h-6 px-1.5 rounded-full bg-ink text-bone font-mono text-xs font-semibold flex items-center justify-center">
                          {inCart}
                        </span>
                      )}
                      <span className="text-sm font-medium leading-tight">{item.name}</span>
                      {/* La marca de «tiene opciones» va en la línea del
                          precio, no encima del nombre: ahí lo tapaba. */}
                      <span className="flex items-baseline justify-between gap-1.5">
                        <span className="font-mono text-[13px] text-op-muted tabular">
                          {item.available ? money(item.priceCents) : t("soldOut")}
                        </span>
                        {item.modifiers.length > 0 && item.available && (
                          <span className="font-mono text-[9px] tracking-[0.08em] uppercase text-op-muted shrink-0">
                            {t("hasOptions")}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* ── El tiquete: columna a la derecha en ancho, pie en angosto ── */}
        <aside
          data-pos-dock
          className="fixed inset-x-0 bottom-0 z-40 max-h-[85%] flex flex-col border-t border-op-border-2 bg-op-surface @[62rem]:static @[62rem]:max-h-none @[62rem]:min-h-0 @[62rem]:border-t-0 @[62rem]:border-l @[62rem]:border-op-border"
          style={{ boxShadow: "0 -6px 20px rgba(26,22,19,.07)" }}
        >
          <TicketPanel
            sheetOpen={sheetOpen}
            onToggleSheet={() => setSheetOpen((v) => !v)}
            ticket={active}
            money={money}
            total={total}
            taxCents={taxCents}
            salesTax={salesTax}
            lineCount={lineCount}
            busy={busy}
            awaiting={awaiting}
            frozen={frozen}
            nameRef={nameRef}
            // `nameDirty`: sólo si el cajero lo TOCÓ manda sobre el
            // nombre que venga del servidor.
            onName={(v) =>
              patchActive((x) =>
                // El nombre tampoco se edita durante una operación: así
                // una respuesta vieja no puede borrar una corrección.
                ticketFrozen(x) ? x : { ...x, customerName: v, nameDirty: true },
              )
            }
            onQty={(key, qty) => patchActive((x) => ({ ...x, cart: setLineQty(x.cart, key, qty) }))}
            onCharge={charge}
            onSaveAndNext={saveAndNext}
            onDiscard={discard}
            onRetry={retryOp}
            onConfirmTotal={confirmTotal}
            onReload={() => window.location.reload()}
            onMoveToNewTicket={moveToNewTicket}
          />
        </aside>
      </div>

      {openItem && (
        <PosModifierSheet
          item={openItem}
          money={money}
          onClose={() => setOpenItem(null)}
          onAdd={({ selections, notes, qty }) => {
            const item = openItem;
            setOpenItem(null);
            patchActive((x) => ({ ...x, cart: addToCart(x.cart, item, { selections, notes, qty }) }));
          }}
        />
      )}
    </div>
  );
}

function CategoryButton({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active}
      onClick={onClick}
      className={
        "w-full h-11 px-3 rounded-[10px] text-sm font-medium flex items-center justify-between gap-2 text-left transition-colors " +
        (active ? "bg-ink text-bone" : "text-op-text hover:bg-op-bg")
      }
    >
      <span className="truncate">{label}</span>
      {count !== undefined && (
        <span className="font-mono text-[10px] opacity-55 shrink-0">{count}</span>
      )}
    </button>
  );
}

/**
 * El tiquete. UN solo componente y UN solo campo de nombre para los dos
 * anchos: con dos copias en el DOM, F3 enfocaba la oculta y un lector de
 * pantalla leía dos veces lo mismo.
 *
 * En una caja ancha es la columna de la derecha, siempre entera. En un
 * teléfono o en el datáfono es una barra pegada abajo que arranca
 * PLEGADA —«3 productos · $85.000» y «Cobrar»— para que la rejilla y el
 * buscador se queden con la pantalla; al tocarla se despliega como hoja
 * con el detalle, el nombre y el resto de acciones.
 */
function TicketPanel({
  ticket,
  money,
  total,
  taxCents,
  salesTax,
  lineCount,
  busy,
  frozen,
  awaiting,
  nameRef,
  sheetOpen,
  onToggleSheet,
  onName,
  onQty,
  onCharge,
  onSaveAndNext,
  onDiscard,
  onRetry,
  onConfirmTotal,
  onReload,
  onMoveToNewTicket,
}: {
  ticket: Ticket;
  money: (cents: number) => string;
  total: number;
  taxCents: number;
  salesTax: RestaurantTax;
  lineCount: number;
  busy: boolean;
  /** Hay una operación sin resolver EN LA CAJA, no sólo en este tiquete. */
  frozen: boolean;
  /**
   * Este tiquete tiene un COBRO EN CURSO. No se edita ni se descarta
   * —el servidor tampoco lo permitiría—, pero «Cobrar» sigue abierto:
   * la solicitud se cancela o se retoma en el checkout de la cuenta.
   */
  awaiting: boolean;
  nameRef: React.RefObject<HTMLInputElement | null>;
  /** Sólo manda en compacto; en ancho el tiquete está siempre entero. */
  sheetOpen: boolean;
  onToggleSheet: () => void;
  onName: (v: string) => void;
  onQty: (key: string, qty: number) => void;
  onCharge: () => void;
  onSaveAndNext: () => void;
  onDiscard: () => void;
  onRetry: () => void;
  onConfirmTotal: (accept: boolean) => void;
  onReload: () => void;
  onMoveToNewTicket: () => void;
}) {
  const t = useTranslations("opPos");
  const tCommon = useTranslations("common");
  const empty = lineCount === 0;
  const waiting = ticket.op?.state === "uncertain";
  const confirming = ticket.op?.state === "confirming";
  const navFailed = ticket.op?.state === "navigating" && ticket.op.navFailed;
  /**
   * LAS SALIDAS LAS DICE LA MÁQUINA, y acá sólo se pintan. Así la
   * prueba que recorre todos los estados alcanzables —«ningún estado
   * asentado sin salida»— habla de esta pantalla y no de otra cosa.
   */
  const exits = ticketExits(ticket);
  /** Cuándo despierta el reintento automático que está esperando. */
  const retryAt = ticket.op?.retryAt ?? null;

  const missingName = !ticket.customerName.trim();
  // Plegado en compacto ⇒ el detalle no se muestra. En ancho, siempre.
  const detail = (sheetOpen ? "" : "hidden ") + "@[62rem]:flex";

  return (
    <>
      {/* ── La barra: lo único que se ve plegado ── */}
      <button
        type="button"
        onClick={onToggleSheet}
        aria-expanded={sheetOpen}
        aria-controls="pos-ticket-detail"
        className="@[62rem]:hidden shrink-0 flex items-center gap-2.5 px-3 h-[52px] text-left border-b border-op-border"
      >
        <span
          className={
            "w-7 h-7 rounded-full font-mono text-[13px] font-semibold flex items-center justify-center shrink-0 " +
            (missingName && !empty ? "bg-[#C98A2E]/25 text-[#8F6828]" : "bg-cream text-op-text")
          }
        >
          {lineCount}
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-[13px] font-medium truncate">
            {empty ? t("emptyTitle") : t("itemCount", { count: lineCount })}
          </span>
          {awaiting ? (
            <span className="block font-mono text-[10px] tracking-[0.1em] uppercase text-terracotta">
              {ticket.awaitingTerminal ? t("awaitingTerminalShort") : t("awaitingPaymentShort")}
            </span>
          ) : waiting ? (
            <span className="block font-mono text-[10px] tracking-[0.1em] uppercase text-[#8F6828]">
              {retryAt === null ? t("sendUncertainShort") : t("sendUncertainWaitShort")}
            </span>
          ) : (
            missingName &&
            !empty && (
              <span className="block font-mono text-[10px] tracking-[0.1em] uppercase text-[#8F6828]">
                {t("missingNameHint")}
              </span>
            )
          )}
        </span>
        <span className="font-mono text-[15px] font-semibold tabular shrink-0">{money(total)}</span>
        <span aria-hidden className="text-op-muted text-xs shrink-0">
          {sheetOpen ? "▾" : "▴"}
        </span>
      </button>

      {/* ── El detalle: cabecera, nombre y líneas ── */}
      <div id="pos-ticket-detail" className={detail + " min-h-0 flex-col"}>
        <div className="shrink-0 px-3 @[62rem]:px-4 pt-2.5 @[62rem]:pt-3.5 pb-2.5 border-b border-op-border">
          <div className="hidden @[62rem]:flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] tracking-[0.16em] uppercase text-op-muted">
              {ticket.shortCode ? displayOrderCode(ticket.shortCode) : t("ticketNew")}
            </span>
            <span className="font-mono text-[10px] tracking-[0.1em] uppercase px-2 py-0.5 rounded-full bg-op-bg text-op-muted">
              {t("itemCount", { count: lineCount })}
            </span>
          </div>
          <div className="@[62rem]:mt-2.5">
            <label
              htmlFor="pos-customer-name"
              className="flex items-center gap-1.5 font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-1.5"
            >
              {t("customerName")}
              {/* El nombre de una tecla no se traduce. */}
              <span className="font-mono text-[9px] border border-op-border-2 rounded px-1 tracking-normal">
                {"F3"}
              </span>
            </label>
            <input
              id="pos-customer-name"
              ref={nameRef}
              type="text"
              value={ticket.customerName}
              // El tope se aplica por PUNTOS DE CÓDIGO, como el servidor:
              // `maxLength` cuenta unidades UTF-16 y dejaba fuera nombres
              // válidos de 40 letras con caracteres suplementarios.
              disabled={frozen || awaiting}
              onChange={(e) => onName(limitCustomerNameInput(e.target.value))}
              placeholder={t("customerNamePlaceholder")}
              className={
                "w-full h-12 px-3 rounded-[10px] border bg-op-bg text-[17px] font-medium focus:outline-none focus:ring-2 focus:ring-op-accent/40 " +
                (missingName ? "border-[#C98A2E] bg-[#C98A2E]/[0.07]" : "border-op-border-2")
              }
            />
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto py-1">
          {empty && (
            <p className="px-4 py-7 text-center text-[13px] text-op-muted">{t("emptyTitle")}</p>
          )}
          {ticket.saved.map((l) => (
            <div key={l.id} className="px-3 @[62rem]:px-4 py-2.5 border-b border-hairline">
              <div className="flex items-start justify-between gap-2.5">
                <span className="text-sm font-medium">
                  <span className="font-mono text-op-muted mr-1.5">{l.qty}×</span>
                  {l.name}
                </span>
                <span className="font-mono text-sm tabular shrink-0">
                  {money(l.unitCents * l.qty)}
                </span>
              </div>
              <LineDetail notes={l.notes} selections={l.modifiers} definitions={l.menuItemModifiers} />
              <span className="font-mono text-[10px] tracking-[0.1em] uppercase text-ok">
                {t("lineSent")}
              </span>
            </div>
          ))}
          {ticketPendingLines(ticket).map((l) => (
            <div key={l.key} className="px-3 @[62rem]:px-4 py-2.5 border-b border-hairline">
              <div className="flex items-start justify-between gap-2.5">
                <span className="text-sm font-medium">{l.name}</span>
                <span className="font-mono text-sm tabular shrink-0">
                  {money(l.unitCents * l.qty)}
                </span>
              </div>
              {(l.notes || Object.keys(l.selections).length > 0) && (
                <p className="text-[11.5px] text-op-muted leading-snug mt-0.5">
                  {[
                    ...Object.values(l.selections).flatMap((v) => (Array.isArray(v) ? v : [v])),
                    ...(l.notes ? [`“${l.notes}”`] : []),
                  ].join(" · ")}
                </p>
              )}
              <div className="flex items-center gap-1.5 justify-end mt-1">
                <button
                  type="button"
                  aria-label={t("qtyMinus")}
                  disabled={frozen || awaiting}
                  onClick={() => onQty(l.key, l.qty - 1)}
                  className="w-[34px] h-[34px] rounded-lg border border-op-border-2 bg-op-surface text-base leading-none disabled:opacity-35"
                >
                  −
                </button>
                <span className="min-w-[22px] text-center font-mono text-sm font-semibold tabular">
                  {l.qty}
                </span>
                <button
                  type="button"
                  aria-label={t("qtyPlus")}
                  // Tope del servidor: pasarse hacía que el endpoint
                  // rebotara el tiquete entero sin decir qué línea sobraba.
                  disabled={frozen || awaiting || lineAtMaxQty(l.qty)}
                  onClick={() => onQty(l.key, l.qty + 1)}
                  className="w-[34px] h-[34px] rounded-lg border border-op-border-2 bg-op-surface text-base leading-none disabled:opacity-35"
                >
                  +
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Impuesto, total y acciones secundarias: parte del detalle. */}
        <div className="shrink-0 border-t border-op-border px-3 @[62rem]:px-4 pt-2.5 pb-2 bg-op-bg">
          {salesTax.kind !== "none" && taxCents > 0 && (
            <div className="flex items-baseline justify-between text-[13px] text-op-muted py-0.5">
              <span>
                {salesTax.kind === "inc"
                  ? tCommon("taxIncludedInc", { pct: salesTax.pct })
                  : tCommon("taxIncludedIva", { pct: salesTax.pct })}
              </span>
              <span className="font-mono tabular">{money(taxCents)}</span>
            </div>
          )}
          <div className="flex items-baseline justify-between pt-1.5 mt-1 border-t border-op-border">
            <span className="text-[15px] font-semibold">{t("total")}</span>
            <span className="font-mono text-[24px] font-semibold tabular tracking-[-0.02em]">
              {money(total)}
            </span>
          </div>
          {/* Lote sin respuesta: la petición pudo confirmarse igual, así
              que la única salida es reenviar la MISMA copia. Vive acá
              dentro, no bajo «Cobrar», para no comerse el catálogo con
              el tiquete plegado. */}
          {/* El total de la cuenta no es el que el cajero vio: el precio
              cambió, o la otra caja le agregó algo. No se cobra hasta
              que lo acepte. */}
          {confirming && ticket.op?.serverTotalCents != null && (
            <div className="mt-2 rounded-[10px] border border-[#C98A2E] bg-[#C98A2E]/[0.09] p-2.5">
              <p className="text-[13px] leading-snug">
                {t("totalChanged", {
                  now: money(ticket.op.serverTotalCents),
                  before: money(ticket.op.shownTotalCents),
                })}
              </p>
              <div className="flex gap-2 mt-2">
                <button
                  type="button"
                  onClick={() => onConfirmTotal(true)}
                  className="flex-1 h-10 rounded-[10px] bg-terracotta text-bone text-sm font-semibold"
                >
                  {t("charge", { amount: money(ticket.op.serverTotalCents) })}
                </button>
                <button
                  type="button"
                  onClick={() => onConfirmTotal(false)}
                  className="flex-1 h-10 rounded-[10px] border border-op-border-2 text-sm"
                >
                  {t("cancel")}
                </button>
              </div>
            </div>
          )}
          {/* Salida de último recurso: recargar manda el servidor, y lo
              que no llegó a guardarse se pierde. Se ofrece, no se
              esconde: un lote que no se resuelve dejaba la caja parada. */}
          {exits.includes("reload") && (
            <button
              type="button"
              onClick={onReload}
              className="w-full h-10 mt-2 rounded-[10px] border border-op-border-2 text-sm"
            >
              {t("reloadCaja")}
            </button>
          )}
          {/* COBRO EN CURSO: el cajero tiene que saber qué se está
              esperando y cuánto, y que se resuelve en el cobro —ahí se
              cancela la solicitud o se retoma—. No se edita ni se
              descarta: el servidor tampoco lo permitiría. */}
          {awaiting && (
            <p
              role="status"
              className="mt-2 rounded-[10px] border border-terracotta/60 bg-terracotta/[0.09] p-2.5 text-[13px] leading-snug"
            >
              {ticket.awaitingTerminal
                ? t("awaitingTerminal", { amount: money(ticket.awaitingPaymentCents) })
                : t("awaitingPayment", { amount: money(ticket.awaitingPaymentCents) })}
            </p>
          )}
          {/* La cuenta ya tiene factura: lo marcado se lleva a una ficha
              nueva en vez de quedarse atrapado. */}
          {ticket.rejectedCode === "order_invoiced" && (
            <button
              type="button"
              onClick={onMoveToNewTicket}
              className="w-full h-10 mt-2 rounded-[10px] border border-[#C98A2E] bg-[#C98A2E]/[0.09] text-sm font-medium"
            >
              {t("moveToNewTicket")}
            </button>
          )}
          {(exits.includes("retry") || exits.includes("retryCharge")) && (
            <button
              type="button"
              onClick={onRetry}
              className="w-full h-10 mt-2 rounded-[10px] border border-[#C98A2E] bg-[#C98A2E]/[0.09] text-sm font-medium"
            >
              {exits.includes("retryCharge") ? t("retryCharge") : t("retrySend")}
            </button>
          )}
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              disabled={empty || busy || frozen || awaiting}
              onClick={onSaveAndNext}
              className="flex-1 h-9 rounded-[9px] border border-dashed border-op-border-2 text-xs text-op-muted disabled:opacity-40"
            >
              {t("saveAndNext")}
            </button>
            <button
              type="button"
              disabled={!empty || busy || frozen || awaiting}
              onClick={onDiscard}
              className="flex-1 h-9 rounded-[9px] border border-dashed border-op-border-2 text-xs text-op-muted disabled:opacity-40"
            >
              {t("discard")}
            </button>
          </div>
        </div>
      </div>

      {/* ── Cobrar: visible SIEMPRE, plegado o no ── */}
      <div className="shrink-0 px-3 @[62rem]:px-4 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] @[62rem]:pb-3 bg-op-bg border-t border-op-border @[62rem]:border-t-0">
        <button
          type="button"
          disabled={empty || busy || frozen}
          onClick={onCharge}
          className="w-full h-[52px] rounded-[10px] bg-terracotta text-bone text-[17px] font-semibold disabled:opacity-40"
        >
          {busy ? t("working") : t("charge", { amount: money(total) })}
        </button>
        {/* UNA sola línea, y sin botón: el aviso no puede comerse el
            catálogo con el tiquete plegado. La acción vive en la hoja. */}
        {(waiting || confirming || navFailed || ticket.rejected) && (
          <p role="alert" className="mt-2 text-xs text-danger leading-tight">
            {waiting
              ? retryAt !== null
                ? <RetryCountdown key={retryAt} until={retryAt} />
                : t(UNCERTAIN_KEY[ticket.op?.uncertainReason ?? "unknown"])
              : navFailed
                ? t("navFailed")
                : confirming
                  ? t("totalChangedShort")
                  : ticket.rejected}
          </p>
        )}
      </div>
    </>
  );
}

/**
 * Un reloj que avanza de segundo en segundo, sólo mientras hace falta
 * (hay un reintento esperando). `Date.now()` no se puede leer en el
 * render, así que el paso del tiempo entra por el estado.
 */
function RetryCountdown({ until }: { until: number }) {
  const t = useTranslations("opPos");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return t("retryingIn", { seconds: Math.max(0, Math.ceil((until - now) / 1000)) });
}

/** Opciones y nota de una línea YA enviada, con los nombres de la carta. */
function LineDetail({
  notes,
  selections,
  definitions,
}: {
  notes: string | null;
  selections: unknown;
  definitions: unknown;
}) {
  const parts = [...formatItemSelections(selections, definitions)];
  if (notes) parts.push(`“${notes}”`);
  if (parts.length === 0) return null;
  return (
    <p className="text-[11.5px] text-op-muted leading-snug mt-0.5">{parts.join(" · ")}</p>
  );
}
