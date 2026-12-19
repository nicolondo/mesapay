"use client";

import { displayOrderCode } from "@/lib/orderCode";
import { ticketDestinationOf } from "@/lib/print/ticketDestination";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { roleLabelKey } from "@/lib/orders/placedBy";
import { fitPageToContent } from "@/lib/print/fitPageToContent";

type Station = "kitchen" | "bar";

type Tr = (key: string, values?: Record<string, string | number>) => string;

type Ticket = {
  isRappi?: boolean;
  restaurantName: string;
  paperWidthMm: number;
  station: Station;
  barSubStation: string | null;
  roundSeq: number;
  placedAt: string;
  // Quién montó la ronda cuando fue el personal; null = el comensal.
  placedBy: { name: string; role: string | null } | null;
  order: {
    shortCode: string;
    orderType: "dineIn" | "pickup";
    tableNumber: number;
    tableKind: string;
    pickupName: string | null;
    customerName: string | null;
    notes: string | null;
    servingMode: "asReady" | "together";
  };
  items: {
    qty: number;
    name: string;
    modifiers: string[];
    notes: string | null;
    guestName: string | null;
  }[];
};

export type { Ticket };

type PrintEntry = {
  id: string; // roundId + station + sub
  printedAt: number;
  shortCode: string;
  itemCount: number;
};

export function PrintListener({
  tenantSlug,
  tenantName,
  station,
  barSubStation,
  stationEnabled,
  paperWidthMm,
  availableSubStations,
}: {
  tenantSlug: string;
  tenantName: string;
  station: Station;
  barSubStation: string | null;
  stationEnabled: boolean;
  paperWidthMm: number;
  availableSubStations: string[];
}) {
  const t = useTranslations("opPrint");
  const tr = useTranslations("rappi");
  // Etiquetas de rol ("Mesero", "Administrador"…) para la línea de quién
  // montó la ronda: viven en `kitchen`, el namespace de los tableros.
  const tk = useTranslations("kitchen");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [history, setHistory] = useState<PrintEntry[]>([]);
  const [connected, setConnected] = useState(false);
  const [primed, setPrimed] = useState(false);
  // Coalesce events: if the same round fires twice in quick succession
  // (e.g. SSE arrives + we re-process on tab focus), we don't print
  // duplicates. The key is `${roundId}-${station}-${sub ?? ""}`.
  // Sólo avisar en la pestaña que imprimió la ronda. Conservar el destino
  // durante esta sesión, sin notas de cocina ni datos de los clientes.
  const printedRappi = useRef(new Map<string, Ticket | null>());
  const recentlyPrintedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!stationEnabled) return;

    // Visibility-aware: el EventSource sólo vive con la pestaña visible.
    // Sobre HTTP/1.1 (cap ~6 conexiones/dominio) un SSE en background
    // consume un socket para siempre y cuelga al resto de la app.
    let es: EventSource | null = null;

    function open() {
      if (es) return;
      es = new EventSource(`/api/tenant/${tenantSlug}/events`);
      es.addEventListener("open", () => setConnected(true));
      es.addEventListener("error", () => setConnected(false));
      es.addEventListener("message", (msg) => {
        try {
          const data = JSON.parse(msg.data);
          if (data?.type === "order.round_cancelled" && data.rappi) {
            const original = printedRappi.current.get(data.roundId);
            remember(data.roundId, null);
            if (original) renderAndPrint(original, tr("cancelPrint"));
            return;
          }
          if (data?.type !== "ticket.printable") return;
          if (data.station !== station) return;
          // Sub-station filter: when this printer is bound to a specific
          // sub, only fire on matching events. When this printer is the
          // "all bar" view (no sub configured here), fire on everything.
          if (barSubStation !== null && data.barSubStation !== barSubStation)
            return;
          const dedupeKey = `${data.roundId}-${station}-${data.barSubStation ?? ""}`;
          if (recentlyPrintedRef.current.has(dedupeKey)) return;
          recentlyPrintedRef.current.add(dedupeKey);
          // Forget the dedupe key after a few seconds — long enough to
          // swallow SSE duplicates, short enough that reordering a kitchen
          // ticket later still prints.
          setTimeout(
            () => recentlyPrintedRef.current.delete(dedupeKey),
            15_000,
          );
          printTicket(data.roundId, data.barSubStation);
        } catch {
          /* ignore malformed events */
        }
      });
    }
    function close() {
      if (!es) return;
      es.close();
      es = null;
      setConnected(false);
    }
    function onVisibility() {
      if (document.visibilityState === "visible") open();
      else close();
    }

    if (document.visibilityState === "visible") open();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantSlug, station, barSubStation, stationEnabled]);

  function remember(id: string, ticket: Ticket | null) {
    const cache = printedRappi.current;
    if (cache.size >= 500) cache.delete(cache.keys().next().value!);
    cache.set(id,ticket);
  }

  async function printTicket(roundId: string, sub: string | null) {
    const qs = new URLSearchParams({ roundId, station });
    if (sub) qs.set("barSubStation", sub);
    try {
      const res = await fetch(`/api/operator/print/ticket?${qs.toString()}`);
      if (!res.ok) return;
      const ticket = (await res.json()) as Ticket;
      if (ticket.isRappi) {
        if (printedRappi.current.get(roundId) === null) return;
        remember(roundId, { ...ticket, placedBy:null, items:[],
          order:{...ticket.order, customerName:null, notes:tr("stopPrep")} });
      }
      renderAndPrint(ticket);
      setHistory((prev) =>
        [
          {
            id: `${roundId}-${Date.now()}`,
            printedAt: Date.now(),
            shortCode: ticket.order.shortCode,
            itemCount: ticket.items.length,
          },
          ...prev,
        ].slice(0, 12),
      );
    } catch {
      /* swallow — the listener stays alive */
    }
  }

  function renderAndPrint(ticket: Ticket, cancelled?: string) {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const html = buildTicketHtml(ticket, t, tk, cancelled);
    iframe.srcdoc = html;
    // The print() call needs to wait for the iframe to load, otherwise
    // we'd print an empty document. The iframe's onload fires once
    // the srcdoc has rendered.
    iframe.onload = () => {
      try {
        // Una sola página del alto de la comanda: el driver de la térmica
        // corta al final de cada página, y una comanda larga salía en dos.
        if (iframe.contentDocument) fitPageToContent(iframe.contentDocument);
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch {
        /* some browsers throw if printing is blocked; the user can use
           the manual button below as fallback */
      }
    };
  }

  function testPrint() {
    setPrimed(true);
    renderAndPrint(
      buildSampleTicket(station, barSubStation, paperWidthMm, tenantName, t),
    );
  }

  const title =
    station === "kitchen"
      ? t("titleKitchen")
      : barSubStation
        ? t("titleBarSub", { sub: barSubStation })
        : t("titleBar");

  return (
    <div className="p-6 max-w-2xl mx-auto w-full">
      <div className="flex items-center gap-3 text-sm text-op-muted mb-2">
        <Link href="/operator" className="hover:text-ink">
          {t("breadcrumbOperator")}
        </Link>
        <span aria-hidden>{"›"}</span>
        <span className="text-ink">{title}</span>
      </div>
      <div className="font-display text-3xl mb-1">{title}</div>
      <p className="text-sm text-op-muted mb-6">{t("intro")}</p>

      {!stationEnabled ? (
        <div className="rounded-2xl border border-[#C98A2E]/40 bg-[#C98A2E]/10 p-5 text-sm text-[#7F5A1F]">
          {t.rich("disabled", {
            link: (chunks) => (
              <Link
                href="/operator/settings/estaciones"
                className="underline font-medium"
              >
                {chunks}
              </Link>
            ),
          })}
        </div>
      ) : (
        <>
          {/* Status card */}
          <div className="rounded-2xl border border-op-border bg-op-surface p-5 mb-4 flex items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <span
                  className={
                    "inline-block w-2.5 h-2.5 rounded-full " +
                    (connected ? "bg-ok animate-pulse" : "bg-op-muted")
                  }
                />
                <span className="text-sm font-medium">
                  {connected ? t("listening") : t("disconnected")}
                </span>
              </div>
              <div className="text-xs text-op-muted mt-1">
                {t("paperInfo", { mm: paperWidthMm, name: tenantName })}
              </div>
            </div>
            <button
              type="button"
              onClick={testPrint}
              className="mp-btn mp-btn--secondary mp-btn--sm"
            >
              {t("testPrint")}
            </button>
          </div>

          {/* First-run tip about silent printing */}
          {!primed && (
            <div className="rounded-xl border border-op-border bg-paper p-4 mb-4 text-xs text-op-muted">
              {t.rich("silentTip", {
                strong: (chunks) => (
                  <strong className="text-ink-3">{chunks}</strong>
                ),
                code: (chunks) => (
                  <code className="font-mono bg-op-surface px-1 py-0.5 rounded">
                    {chunks}
                  </code>
                ),
                em: (chunks) => <em>{chunks}</em>,
              })}
            </div>
          )}

          {availableSubStations.length > 0 && station === "bar" && (
            <div className="mb-4 flex gap-2 flex-wrap text-xs">
              <span className="text-op-muted">{t("thisPrinter")}</span>
              {barSubStation ? (
                <span className="font-mono tracking-wider uppercase text-ink-3 bg-paper px-2 py-1 rounded">
                  {barSubStation}
                </span>
              ) : (
                <span className="font-mono tracking-wider uppercase text-ink-3 bg-paper px-2 py-1 rounded">
                  {t("allBar")}
                </span>
              )}
              <span className="text-op-muted">{t("changeLabel")}</span>
              <Link
                href={`/operator/print/bar`}
                className="underline text-op-muted"
              >
                {t("allOption")}
              </Link>
              {availableSubStations.map((s) => (
                <Link
                  key={s}
                  href={`/operator/print/bar?sub=${encodeURIComponent(s)}`}
                  className="underline text-op-muted"
                >
                  {s}
                </Link>
              ))}
            </div>
          )}

          {/* History */}
          <div>
            <div className="font-mono text-[10px] tracking-[0.18em] uppercase text-op-muted mb-2">
              {t("recentTickets")}
            </div>
            {history.length === 0 && (
              <div className="text-sm text-op-muted py-6 text-center border border-dashed border-op-border rounded-xl">
                {t("nothingPrinted")}
              </div>
            )}
            <ul className="space-y-1.5">
              {history.map((h) => (
                <li
                  key={h.id}
                  className="flex items-center justify-between bg-op-surface border border-op-border rounded-lg px-3 py-2 text-sm"
                >
                  <span className="font-mono" title={h.shortCode}>{displayOrderCode(h.shortCode)}</span>
                  <span className="text-op-muted">
                    {t("historyItemCount", { count: h.itemCount })} ·{" "}
                    {new Date(h.printedAt).toLocaleTimeString("es-CO", {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      {/* The actual print iframe — off-screen so it never shows. */}
      <iframe
        ref={iframeRef}
        title={t("iframeTitle")}
        aria-hidden
        className="fixed -left-[9999px] top-0 w-[400px] h-[800px] border-0"
      />
    </div>
  );
}

/**
 * Build the printable HTML for a thermal ticket. El <body> es el documento
 * imprimible (`data-print-document`, con el ancho del papel): antes de
 * imprimir, `fitPageToContent` pide una página de ese ancho y del alto
 * exacto de la comanda — `size: 80mm auto` no es CSS válido y el navegador
 * lo ignoraba, así que paginaba al largo del papel del driver.
 */
export function buildTicketHtml(ticket: Ticket, t: Tr, tk: Tr, cancelled?: string): string {
  const width = ticket.paperWidthMm;
  // Misma línea que imprime el agente ESC/POS (buildThermalTicket): los
  // dos caminos tienen que decir lo mismo.
  const placedBy = (() => {
    if (!ticket.placedBy) return null;
    const name = ticket.placedBy.name.toUpperCase();
    const roleKey = roleLabelKey(ticket.placedBy.role);
    return roleKey
      ? t("ticketPlacedBy", { name, role: tk(roleKey).toUpperCase() })
      : t("ticketPlacedByNoRole", { name });
  })();
  // Misma decisión que el agente ESC/POS (src/lib/print/ticketDestination.ts):
  // en una venta de caja la línea gigante lleva SÓLO el nombre del cliente y
  // «CAJA» baja a los metadatos. Nunca «Mesa -1000».
  const destination = ticketDestinationOf(ticket.order);
  const dest =
    destination.kind === "table"
      ? t("ticketTable", { number: destination.number })
      : destination.kind === "pickup"
        ? t("ticketPickup", { name: destination.name })
        : destination.name.toUpperCase();
  const counterTag = destination.kind === "counter" ? `${t("ticketCounterTag")} · ` : "";
  const stationName =
    ticket.station === "kitchen"
      ? t("ticketKitchen")
      : ticket.barSubStation
        ? t("ticketBarSub", { sub: ticket.barSubStation.toUpperCase() })
        : t("ticketBar");
  const time = new Date(ticket.placedAt).toLocaleTimeString("es-CO", {
    hour: "2-digit",
    minute: "2-digit",
  });

  // Inline styles + a small @page rule. The width is set on body so
  // browsers that don't respect @page still render at the right width.
  return `<!doctype html>
<html><head><meta charset="utf-8"/>
<title>${escapeHtml(t("ticketDocTitle"))}</title>
<style>
  @page { margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  /* Tamaños pensados para leer de lejos, con las manos ocupadas y bajo
     la luz de una cocina — no para ahorrar papel. Antes el cuerpo era de
     12px y los modificadores de 11px, y eran ilegibles a un brazo de
     distancia. El nombre del plato es lo más grande después del destino
     porque es lo único que el cocinero necesita ver de un vistazo. */
  body {
    width: ${width}mm;
    font-family: 'Menlo', 'Courier New', monospace;
    font-size: 15px;
    line-height: 1.3;
    color: #000;
    padding: 4mm 3mm;
  }
  .station {
    font-size: 23px;
    font-weight: 700;
    text-align: center;
    border-bottom: 1px dashed #000;
    padding-bottom: 4px;
    margin-bottom: 6px;
    letter-spacing: 0.04em;
  }
  .dest {
    font-size: 30px;
    font-weight: 700;
    text-align: center;
    margin-bottom: 4px;
    /* Un nombre largo sin espacios («Aaaaaa…») no cabe en 58 mm y, sin
       esto, se sale del papel en vez de partirse. El tope de 40 ya lo
       acota (src/lib/orders/customerName.ts); esto es el cinturón. */
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .meta {
    text-align: center;
    font-size: 13px;
    margin-bottom: 6px;
  }
  .placedby {
    text-align: center;
    font-size: 13px;
    font-weight: 700;
    margin-bottom: 6px;
  }
  hr {
    border: 0;
    border-top: 1px dashed #000;
    margin: 4px 0;
  }
  .item {
    margin: 5px 0;
  }
  .qty {
    font-weight: 700;
  }
  .name {
    font-size: 20px;
    font-weight: 700;
  }
  .modifiers, .notes {
    font-size: 15px;
    margin-left: 5mm;
  }
  .guest {
    font-size: 14px;
    margin-left: 5mm;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .ordernotes {
    margin-top: 6px;
    font-style: italic;
    font-size: 15px;
  }
  .foot {
    margin-top: 8px;
    text-align: center;
    font-size: 11px;
    color: #444;
  }
</style></head>
<body data-print-document="comanda" data-print-width-mm="${width}">
  <div class="station">${escapeHtml(cancelled ?? stationName)}</div>
  <div class="dest">${escapeHtml(dest)}</div>
  <div class="meta">${escapeHtml(counterTag)}${escapeHtml(displayOrderCode(ticket.order.shortCode))} · R${ticket.roundSeq} · ${time}${ticket.order.servingMode === "together" ? ` · ${escapeHtml(t("ticketMainsTogether"))}` : ""}</div>
  ${placedBy ? `<div class="placedby">${escapeHtml(placedBy)}</div>` : ""}
  <hr/>
  ${ticket.items
    .map(
      (i) => `
    <div class="item">
      <span class="name"><span class="qty">${i.qty}×</span> ${escapeHtml(i.name)}</span>
      ${i.modifiers.length ? i.modifiers.map((g) => `<div class="modifiers">- ${escapeHtml(g)}</div>`).join("") : ""}
      ${i.notes ? `<div class="notes">"${escapeHtml(i.notes)}"</div>` : ""}
      ${i.guestName ? `<div class="guest">${escapeHtml(i.guestName)}</div>` : ""}
    </div>
  `,
    )
    .join("")}
  ${ticket.order.notes ? `<hr/><div class="ordernotes">${escapeHtml(t("ticketTableNote"))}: ${escapeHtml(ticket.order.notes)}</div>` : ""}
  <hr/>
  <div class="foot">${escapeHtml(ticket.restaurantName)}</div>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildSampleTicket(
  station: Station,
  sub: string | null,
  paperWidth: number,
  tenantName: string,
  t: Tr,
): Ticket {
  return {
    restaurantName: tenantName,
    paperWidthMm: paperWidth,
    station,
    barSubStation: sub,
    roundSeq: 1,
    placedAt: new Date().toISOString(),
    placedBy: null,
    order: {
      shortCode: t("sampleShortCode"),
      orderType: "dineIn",
      tableNumber: 7,
      tableKind: "standard",
      pickupName: null,
      customerName: null,
      notes: null,
      servingMode: "asReady",
    },
    items: [
      {
        qty: 1,
        name: t("sampleItemName"),
        modifiers: [],
        notes: t("sampleItemNote"),
        guestName: null,
      },
    ],
  };
}
