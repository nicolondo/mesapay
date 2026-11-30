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
import {
  addToCart,
  canQuickAdd,
  cartItemCount,
  cartSubtotalCents,
  cartToOrderItems,
  defaultSelections,
  setLineQty,
  type PosCartLine,
  type PosMenuItem,
} from "./posCart";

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

type TicketLine = {
  id: string;
  name: string;
  qty: number;
  unitCents: number;
  notes: string | null;
  modifiers: unknown;
  menuItemModifiers: unknown;
};

export type SavedTicket = {
  id: string;
  tableId: string;
  shortCode: string;
  customerName: string | null;
  subtotalCents: number;
  taxCents: number;
  discountCents: number;
  lines: TicketLine[];
};

/** Un tiquete en la pantalla: el que se arma y los que ya están guardados. */
type Ticket = {
  /** Clave local y estable, también para los guardados. */
  key: string;
  /** Null mientras el tiquete sólo exista en esta pantalla. */
  orderId: string | null;
  /** La fila oculta `kind = pos` sobre la que vive la orden. */
  tableId: string | null;
  shortCode: string | null;
  customerName: string;
  /** Lo que todavía no se mandó al servidor. */
  cart: PosCartLine[];
  /** Lo ya guardado (sólo lectura acá: se corrige desde el cobro). */
  saved: TicketLine[];
  savedSubtotalCents: number;
};

let localTicketSeq = 0;
const newTicket = (): Ticket => ({
  key: `local-${++localTicketSeq}`,
  orderId: null,
  tableId: null,
  shortCode: null,
  customerName: "",
  cart: [],
  saved: [],
  savedSubtotalCents: 0,
});

const ticketFromSaved = (t: SavedTicket): Ticket => ({
  key: t.id,
  orderId: t.id,
  tableId: t.tableId,
  shortCode: t.shortCode,
  customerName: t.customerName ?? "",
  cart: [],
  saved: t.lines,
  savedSubtotalCents: Math.max(0, t.subtotalCents + t.taxCents - t.discountCents),
});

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

  function patchActive(patch: (t: Ticket) => Ticket) {
    setTickets((prev) => prev.map((x) => (x.key === active.key ? patch(x) : x)));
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
    if (!item.available) return;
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
      const typing =
        target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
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
  const cartSubtotal = cartSubtotalCents(active.cart);
  const total = active.savedSubtotalCents + cartSubtotal;
  const lineCount = cartItemCount(active.cart) + active.saved.reduce((s, l) => s + l.qty, 0);
  const taxCents =
    salesTax.kind === "none" || total === 0
      ? 0
      : Math.round((total * salesTax.pct) / (100 + salesTax.pct));

  /**
   * Deja el tiquete guardado en la base: abre la orden si hacía falta y
   * manda lo que esté en el carrito por la ruta de siempre. Devuelve el
   * id de la orden, o null si algo falló (el aviso ya quedó puesto).
   */
  async function persist(ticket: Ticket): Promise<string | null> {
    setError(null);
    const name = ticket.customerName.trim() || null;
    try {
      let { orderId, tableId } = ticket;
      if (!orderId || !tableId) {
        const res = await fetch("/api/operator/pos/tickets", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ customerName: name }),
        });
        if (!res.ok) {
          setError(t("errorOpen"));
          return null;
        }
        const opened = (await res.json()) as { orderId: string; tableId: string };
        orderId = opened.orderId;
        tableId = opened.tableId;
        const id = orderId;
        const table = tableId;
        patchActive((x) => ({ ...x, orderId: id, tableId: table }));
      } else if (name !== null) {
        // El cajero pudo escribir el nombre después de abrirlo.
        await fetch("/api/operator/pos/tickets", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId, customerName: name }),
        }).catch(() => undefined);
      }
      if (ticket.cart.length > 0) {
        // La MISMA ruta que usa el mesero y el comensal: un solo motor de
        // órdenes, con sus impuestos, estaciones y descuentos.
        const res = await fetch(`/api/tenant/${tenantSlug}/orders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tableId,
            orderId,
            items: cartToOrderItems(ticket.cart),
          }),
        });
        if (!res.ok) {
          setError(t("errorSend"));
          return null;
        }
      }
      return orderId;
    } catch {
      setError(t("errorNetwork"));
      return null;
    }
  }

  async function saveAndNext() {
    if (lineCount === 0) return;
    setBusy(true);
    const orderId = await persist(active);
    setBusy(false);
    if (!orderId) return;
    // El tiquete guardado se queda en la tira y se abre uno en blanco.
    setTickets((prev) => {
      const saved = prev.map((x) => (x.key === active.key ? { ...x, orderId } : x));
      const fresh = newTicket();
      return [...saved, fresh];
    });
    setActiveKey(`local-${localTicketSeq}`);
    setSheetOpen(false);
    router.refresh();
  }

  async function charge() {
    if (lineCount === 0) return;
    setBusy(true);
    const orderId = await persist(active);
    if (!orderId) {
      setBusy(false);
      return;
    }
    // El cobro es el del personal, el mismo de cualquier cuenta.
    router.push(`/t/${tenantSlug}/pay/${orderId}?op=1`);
  }

  async function discard() {
    if (lineCount > 0) return;
    const { orderId } = active;
    if (orderId) {
      setBusy(true);
      await fetch("/api/operator/pos/tickets", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId }),
      }).catch(() => undefined);
      setBusy(false);
    }
    setTickets((prev) => {
      const rest = prev.filter((x) => x.key !== active.key);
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
            onName={(v) => patchActive((x) => ({ ...x, customerName: v }))}
            onQty={(key, qty) => patchActive((x) => ({ ...x, cart: setLineQty(x.cart, key, qty) }))}
            onCharge={charge}
            onSaveAndNext={saveAndNext}
            onDiscard={discard}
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
}) {
  const t = useTranslations("opPos");
  const tCommon = useTranslations("common");
  const empty = lineCount === 0;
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
          {missingName && !empty && (
            <span className="block font-mono text-[10px] tracking-[0.1em] uppercase text-[#8F6828]">
              {t("missingNameHint")}
            </span>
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
              maxLength={40}
              onChange={(e) => onName(e.target.value)}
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
          {ticket.cart.map((l) => (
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
                  onClick={() => onQty(l.key, l.qty - 1)}
                  className="w-[34px] h-[34px] rounded-lg border border-op-border-2 bg-op-surface text-base leading-none"
                >
                  −
                </button>
                <span className="min-w-[22px] text-center font-mono text-sm font-semibold tabular">
                  {l.qty}
                </span>
                <button
                  type="button"
                  aria-label={t("qtyPlus")}
                  onClick={() => onQty(l.key, l.qty + 1)}
                  className="w-[34px] h-[34px] rounded-lg border border-op-border-2 bg-op-surface text-base leading-none"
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
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              disabled={empty || busy}
              onClick={onSaveAndNext}
              className="flex-1 h-9 rounded-[9px] border border-dashed border-op-border-2 text-xs text-op-muted disabled:opacity-40"
            >
              {t("saveAndNext")}
            </button>
            <button
              type="button"
              disabled={!empty || busy}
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
          disabled={empty || busy}
          onClick={onCharge}
          className="w-full h-[52px] rounded-[10px] bg-terracotta text-bone text-[17px] font-semibold disabled:opacity-40"
        >
          {busy ? t("working") : t("charge", { amount: money(total) })}
        </button>
        {error && (
          <p role="alert" className="mt-2 text-xs text-danger">
            {error}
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
