"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { formatMoney } from "@/lib/format";
import { displayOrderCode } from "@/lib/orderCode";
import type { Locale } from "@/i18n/config";
import type { RestaurantTax } from "@/lib/salesTax";
import { formatItemSelections } from "@/lib/modifiers";
import { PosModifierSheet } from "./PosModifierSheet";
import { isTypingTarget } from "./posKeyboard";
import {
  addToCart,
  canQuickAdd,
  cartSubtotalCents,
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
  reduceTicket,
  ticketFromSaved,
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

export function PosScreen({
  tenantSlug,
  locale,
  currency,
  salesTax,
  categories,
  items,
  bestSellerIds,
  initialTickets,
}: {
  tenantSlug: string;
  locale: Locale;
  currency: string;
  salesTax: RestaurantTax;
  categories: { id: string; label: string; parentId: string | null }[];
  items: PosMenuItem[];
  bestSellerIds: string[];
  initialTickets: SavedTicket[];
}) {
  const t = useTranslations("opPos");
  const router = useRouter();
  const money = (cents: number) => formatMoney(cents, { currency, locale });

  const [tickets, setTickets] = useState<Ticket[]>(() =>
    initialTickets.length > 0 ? initialTickets.map(ticketFromSaved) : [newTicket()],
  );
  const [activeKey, setActiveKey] = useState<string>(() =>
    initialTickets.length > 0 ? initialTickets[0].id : tickets[0].key,
  );
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [openItem, setOpenItem] = useState<PosMenuItem | null>(null);
  const [busy, setBusy] = useState(false);
  // En una pantalla angosta el tiquete arranca PLEGADO: con fila de
  // gente el cajero pasa el rato eligiendo productos, no mirando el
  // total. En una caja ancha no aplica: ahí el tiquete es una columna.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const active = tickets.find((x) => x.key === activeKey) ?? tickets[0];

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
    setTickets((prev) => mergeServerTickets(prev, initialTickets));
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
    if (!item.available || busy || active.op) return;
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

  /** Códigos con los que el servidor dice «esa cuenta ya no está». */
  const GONE = ["order_closed", "ticket_closed", "not_found"];

  async function errorCode(res: Response): Promise<string | null> {
    return res.json().then((b) => (typeof b?.error === "string" ? b.error : null)).catch(() => null);
  }

  /** Lo que la operación necesita saber de la cuenta, y va resolviendo. */
  type OpIds = { orderId: string | null; tableId: string | null; shortCode: string | null };
  type OpOutcome =
    | { ok: true; orderId: string }
    /** `uncertain`: la petición pudo confirmarse igual; se reintenta. */
    | { ok: false; uncertain: boolean; ids: OpIds };

  /**
   * CORRE LA OPERACIÓN: abre el tiquete si hace falta, pone el nombre y
   * manda el lote. La pantalla está congelada mientras tanto.
   *
   * Cada desenlace es un evento de la máquina (`posTickets.ts`):
   * confirmado, rechazado definitivo —el lote vuelve al carrito
   * editable—, incierto —se queda esperando con «Reintentar»— o la
   * cuenta ya no está. Devuelve además los ids que alcanzó a resolver,
   * para que el reintento no vuelva a abrir un tiquete.
   */
  async function runOp(
    ticket: { key: string; nameDirty: boolean; savedName: string | null },
    ids: OpIds,
    op: TicketOp,
  ): Promise<OpOutcome> {
    const send = (e: TicketEvent) => patchTicket(ticket.key, (x) => reduceTicket(x, e));
    const token = op.token;
    const name = op.name;
    let { orderId, tableId, shortCode } = ids;
    const fail = (uncertain: boolean): OpOutcome => ({
      ok: false,
      uncertain,
      ids: { orderId, tableId, shortCode },
    });
    try {
      if (!orderId || !tableId) {
        const res = await fetch("/api/operator/pos/tickets", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ customerName: name }),
        });
        if (res.status >= 500) {
          send({ type: "uncertain", token });
          return fail(true);
        }
        if (!res.ok) {
          send({ type: "rejected", token, reason: t("errorOpen") });
          return fail(false);
        }
        const opened = (await res.json()) as {
          orderId: string;
          tableId: string;
          shortCode: string;
        };
        orderId = opened.orderId;
        tableId = opened.tableId;
        shortCode = opened.shortCode;
        // La identidad se guarda YA: si el lote se rechaza después, el
        // reintento usa esta cuenta en vez de abrir otra y dejar un
        // residuo vacío.
        send({ type: "opened", orderId, tableId, shortCode });
      } else if (ticket.nameDirty && name !== ticket.savedName) {
        // El cajero pudo escribir el nombre después de abrir el tiquete
        // —o BORRARLO, y entonces va `null`—. Si no lo tocó no se manda
        // nada, así no le devuelve a la base el nombre que la otra caja
        // acaba de poner.
        const res = await fetch("/api/operator/pos/tickets", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId, customerName: name }),
        });
        if (res.status >= 500) {
          send({ type: "uncertain", token });
          return fail(true);
        }
        if (!res.ok) {
          const code = await errorCode(res);
          if (GONE.includes(code ?? "")) {
            send({ type: "gone", token, reason: t("errorTicketGone") });
            return fail(false);
          }
          send({ type: "rejected", token, reason: t("errorName") });
          return fail(false);
        }
        send({ type: "renamed", name });
      }

      if (op.lines.length > 0) {
        // La MISMA ruta que usa el mesero y el comensal: un solo motor de
        // órdenes, con sus impuestos, estaciones y descuentos.
        const res = await fetch(`/api/tenant/${tenantSlug}/orders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tableId,
            orderId,
            roundToken: token,
            items: cartToOrderItems(op.lines),
          }),
        });
        if (res.status >= 500) {
          send({ type: "uncertain", token });
          return fail(true);
        }
        if (!res.ok) {
          const code = await errorCode(res);
          if (GONE.includes(code ?? "")) {
            send({ type: "gone", token, reason: t("errorTicketGone") });
            return fail(false);
          }
          send({
            type: "rejected",
            token,
            reason: t(code === "round_token_conflict" ? "errorSendConflict" : "errorSend"),
          });
          return fail(false);
        }
      }
      send({ type: "confirmed", token, orderId: orderId!, tableId: tableId!, shortCode });
      return { ok: true, orderId: orderId! };
    } catch {
      // Sin respuesta: la petición pudo confirmarse igual, así que el
      // lote NO vuelve al carrito ni cambia de token.
      send({ type: "uncertain", token });
      return fail(true);
    }
  }

  /**
   * Arranca una operación sobre el tiquete activo y la lleva hasta el
   * final, con UN reintento automático si el desenlace es incierto.
   */
  async function operate(then: TicketThen): Promise<string | null> {
    if (busy || active.op) return null;
    const token = newRoundToken();
    const name = normalizeCustomerName(active.customerName);
    const begun = reduceTicket(active, { type: "begin", token, name, then });
    if (!begun.op) return null;
    patchTicket(active.key, () => begun);
    setBusy(true);
    let out = await runOp(begun, begun, begun.op);
    if (!out.ok && out.uncertain) {
      // Un reintento automático, con la MISMA copia y el MISMO token;
      // y sin volver a abrir el tiquete si ya se abrió.
      patchTicket(active.key, (x) => reduceTicket(x, { type: "retry", token }));
      out = await runOp(
        { ...begun, nameDirty: false, savedName: name },
        out.ids,
        { ...begun.op, state: "sending", autoRetried: true },
      );
    }
    setBusy(false);
    return out.ok ? out.orderId : null;
  }

  /** «Reintentar» del lote incierto: la misma copia, el mismo token. */
  async function retryOp() {
    const op = active.op;
    if (busy || !op || op.state !== "uncertain") return;
    patchTicket(active.key, (x) => reduceTicket(x, { type: "retry", token: op.token }));
    setBusy(true);
    const out = await runOp(active, active, { ...op, state: "sending" });
    setBusy(false);
    if (out.ok && op.then !== "stay") await afterSaved(out.orderId, op.then);
  }

  /** Lo que toca después de un guardado confirmado. */
  async function afterSaved(orderId: string, then: TicketThen) {
    if (then === "charge") {
      router.push(`/t/${tenantSlug}/pay/${orderId}?op=1`);
      return;
    }
    const fresh = newTicket();
    setTickets((prev) => [...prev, fresh]);
    setActiveKey(fresh.key);
    setSheetOpen(false);
    router.refresh();
  }

  async function saveAndNext() {
    if (lineCount === 0) return;
    const orderId = await operate("next");
    if (orderId) await afterSaved(orderId, "next");
  }

  /**
   * COBRAR = guardar y, SÓLO con el guardado confirmado, navegar. Antes
   * se navegaba con ediciones aceptadas sin confirmar y el checkout
   * abría con menos platos de los que mostraba la caja.
   */
  async function charge() {
    if (lineCount === 0) return;
    const orderId = await operate("charge");
    if (orderId) await afterSaved(orderId, "charge");
  }

  async function discard() {
    if (lineCount > 0) return;
    setError(null);
    const { orderId, key } = active;
    if (orderId) {
      setBusy(true);
      // SÓLO SE SACA DE LA PANTALLA SI EL SERVIDOR LO CONFIRMÓ. Antes se
      // quitaba pasara lo que pasara: si el otro cajero le había guardado
      // una ronda en el ínterin (409) o la red fallaba, la cuenta seguía
      // viva en la base y acá había desaparecido.
      const res = await fetch("/api/operator/pos/tickets", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId }),
      }).catch(() => null);
      setBusy(false);
      if (!res || !res.ok) {
        setError(t(res?.status === 409 ? "errorDiscardBusy" : "errorDiscard"));
        router.refresh();
        return;
      }
    }
    setTickets((prev) => {
      const rest = prev.filter((x) => x.key !== key);
      const next = rest.length > 0 ? rest : [newTicket()];
      setActiveKey(next[0].key);
      return next;
    });
    setSheetOpen(false);
    router.refresh();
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
          const amount = x.savedSubtotalCents + cartSubtotalCents(x.cart);
          return (
            <button
              key={x.key}
              type="button"
              aria-current={x.key === active.key}
              disabled={busy}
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
              <span className="max-w-[10rem] truncate">{ticketLabel(x)}</span>
              <span className="font-mono text-[11px] opacity-60 tabular">{money(amount)}</span>
            </button>
          );
        })}
        <button
          type="button"
          disabled={busy}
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
                      disabled={!item.available}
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
            error={error}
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
  error,
  nameRef,
  sheetOpen,
  onToggleSheet,
  onName,
  onQty,
  onCharge,
  onSaveAndNext,
  onDiscard,
  onRetry,
}: {
  ticket: Ticket;
  money: (cents: number) => string;
  total: number;
  taxCents: number;
  salesTax: RestaurantTax;
  lineCount: number;
  busy: boolean;
  error: string | null;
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
}) {
  const t = useTranslations("opPos");
  const tCommon = useTranslations("common");
  const empty = lineCount === 0;
  // Una operación a la vez: con una en curso el tiquete no se toca.
  const frozen = ticketFrozen(ticket);
  const waiting = ticket.op?.state === "uncertain";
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
          {waiting ? (
            <span className="block font-mono text-[10px] tracking-[0.1em] uppercase text-[#8F6828]">
              {t("sendUncertainShort")}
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
              disabled={frozen}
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
                  disabled={frozen}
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
                  disabled={frozen || lineAtMaxQty(l.qty)}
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
          {waiting && !busy && (
            <button
              type="button"
              onClick={onRetry}
              className="w-full h-10 mt-2 rounded-[10px] border border-[#C98A2E] bg-[#C98A2E]/[0.09] text-sm font-medium"
            >
              {t("retrySend")}
            </button>
          )}
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              disabled={empty || busy || frozen}
              onClick={onSaveAndNext}
              className="flex-1 h-9 rounded-[9px] border border-dashed border-op-border-2 text-xs text-op-muted disabled:opacity-40"
            >
              {t("saveAndNext")}
            </button>
            <button
              type="button"
              disabled={!empty || busy || frozen}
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
        {(waiting || ticket.rejected || error) && (
          <p role="alert" className="mt-2 text-xs text-danger leading-tight">
            {waiting ? t("sendUncertain") : (ticket.rejected ?? error)}
          </p>
        )}
      </div>
    </>
  );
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
