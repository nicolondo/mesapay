"use client";

import { MoneyInput } from "@/components/MoneyInput";
import { scrollDialogStickyHeaderCrm } from "@/components/ui/scrollDialogStickyHeader";
import { startTransition } from "react";
import { useLockBodyScroll } from "@/lib/useLockBodyScroll";

import Link from "next/link";
import { LeadOriginBadge, OriginFilter, originQueryParams, setOriginParam } from "./CrmLeadOrigin";
import { parseLeadOrigin, type LeadOrigin, type LeadProvenance } from "@/lib/crm/leadOrigin";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useTranslations, useFormatter } from "next-intl";
import { openWhatsApp } from "@/lib/crm/openWhatsApp";
import { applyDrop, applyDropCounts } from "@/lib/crm/kanbanDnd";
import { navigateToLead } from "@/lib/crm/leadNavigation";
import { leadListChanged } from "@/lib/crm/leadListDiff";
import { closedListRequests, createListRequests, createRefreshGate, estadoDelListado, ocultarFilas, origenAlMontar, sameListFilters, type ListRequest, type ListRequests } from "@/lib/crm/pipelineRequests";
import { CrmNewLeadSheet } from "./CrmNewLeadSheet";
import { InstallCrmApp } from "../InstallCrmApp";

// ── Types ──────────────────────────────────────────────────────────────────

export type LeadCard = LeadProvenance & {
  id: string;
  name: string;
  countryCode: string;
  stage: string;
  priority: string;
  lastActivityAt: Date | string | null;
  nextActionAt: Date | string | null;
  createdAt: Date | string;
  unitsCount: number | null;
  unitNames: string[];
  city: { id: string; name: string } | null;
  assignedTo: { id: string; name: string | null } | null;
  contacts: { id: string; name: string; phone: string | null; email: string | null }[];
};

type StageCounts = Record<string, number>;

/** La tupla COMPLETA por la que se filtra el listado. Toda lectura sale para
 *  una de éstas y toda respuesta se aplica con la suya. */
type Filters = { stage: Stage | "all"; q: string; assignedTo: string; origin?: LeadOrigin };

type TeamMember = { id: string; name: string | null; email: string };

const STAGES = [
  "nuevo",
  "contactado",
  "demo_agendada",
  "demo_realizada",
  "propuesta_enviada",
  "negociacion",
  "ganado",
  "perdido",
] as const;

type Stage = (typeof STAGES)[number];

/** La ruta del listado. Una escritura de URL sólo vale si la ventana sigue
 *  aquí: durante `popstate` el pipeline puede estar montado con la URL ya
 *  cambiada. */
const PIPELINE_PATH = "/comercial/crm";

/**
 * ¿La última navegación de historial —atrás, adelante, `history.go`— aterrizó
 * en el pipeline y nadie la ha atendido todavía? De eso depende si la entrada
 * que se monta es RECIÉN CREADA (un push: el enlace del shell, un «Volver al
 * pipeline» que empuja) o YA VISITADA, que es lo que decide si la caché puede
 * devolverle su origen a la URL.
 *
 * No se usa una marca en `history.state`: durante un `popstate`, el router
 * reescribe la URL un instante a la de la pantalla anterior, y el estado que
 * se lee en ese momento puede ser de otra entrada —medido en Chromium, y era
 * justo lo que volvía a escribir Manual en la entrada de «Todos»—. El evento,
 * en cambio, llega con la URL del destino ya puesta.
 *
 * Se escribe en el propio `popstate` (en captura, antes que el router) y la
 * consume quien la atiende: el montaje del listado, o su manejador de
 * `popstate` cuando el salto es entre dos entradas del pipeline y no remonta.
 */
let volvimosPorHistorial = false;
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    volvimosPorHistorial = new URL(window.location.href).pathname === PIPELINE_PATH;
  }, true);
}

// ── Persistencia de filtros del pipeline (sessionStorage) ──────────────────
// Al entrar a un lead y volver, la página se remonta y el estado en memoria
// se pierde — guardamos etapa/búsqueda/comercial para restaurarlos al montar.
const FILTERS_KEY = "crm.pipeline.filters";

type StoredFilters = { stage?: string; q?: string; assignedTo?: string };

function readStoredFilters(): StoredFilters {
  try {
    return JSON.parse(sessionStorage.getItem(FILTERS_KEY) ?? "{}") as StoredFilters;
  } catch {
    return {};
  }
}

// Cache en memoria del último estado del pipeline. El módulo no se descarga
// al navegar lead ↔ pipeline, así que al volver el primer pintado ya muestra
// la lista final (sin el parpadeo SSR → kanban completo → filtros del
// remount). La revalidación llega en silencio justo después.
//
// La POSICIÓN de scroll no se guarda acá: la restaura ScrollerNavigationReset
// (src/components/ScrollerNavigationReset.tsx) por entrada del historial, ANTES
// del primer pintado. Tener dos restauradores sobre el mismo <main> era el
// motivo de la "animación" al volver de un lead: la lista aparecía arriba y
// después viajaba hasta su sitio. Lo único que este cache tiene que garantizar
// es que la lista esté completa en ese primer pintado, para que la posición
// guardada sea alcanzable.
type PipelineFilters = {
  stage: Stage | "all";
  q: string;
  assignedTo: string;
  origin?: LeadOrigin;
};

/** ¿Son los mismos filtros? (`origin` sin valor y `undefined` son lo mismo.) */
function sameFilters(a: PipelineFilters, b: PipelineFilters): boolean {
  return a.stage === b.stage && a.q === b.q && a.assignedTo === b.assignedTo
    && (a.origin ?? "") === (b.origin ?? "");
}

let pipelineCache: ({
  leads: LeadCard[];
  counts: StageCounts;
  cursor: string | undefined;
  hasMore: boolean;
  /** Los filtros con los que se pidieron ESTAS filas. Mientras una carga está
   *  en vuelo, los filtros de la pantalla ya cambiaron pero las filas son las
   *  de antes: guardar sólo los de la pantalla hacía que al volver se vieran,
   *  p. ej., leads importados con «Manual» ya seleccionado. */
  rowFilters: PipelineFilters;
} & PipelineFilters) | null = null;

/** Une páginas de leads sin duplicar ids. Cargas concurrentes (mount +
 *  clear + búsqueda) pueden traer la misma página dos veces, y las keys
 *  duplicadas corrompen la reconciliación de React (tarjetas fantasma). */
function mergeLeads(prev: LeadCard[], incoming: LeadCard[]): LeadCard[] {
  const ids = new Set(prev.map((l) => l.id));
  return [...prev, ...incoming.filter((l) => !ids.has(l.id))];
}

function persistFilters(patch: StoredFilters) {
  try {
    sessionStorage.setItem(FILTERS_KEY, JSON.stringify({ ...readStoredFilters(), ...patch }));
  } catch {
    // sessionStorage no disponible — seguimos sin persistencia.
  }
}

const LOST_REASONS = [
  "Precio",
  "No ve valor",
  "Ya tiene proveedor",
  "Cerró",
  "Quedó frío",
  "Otro",
] as const;

// ── Stage helpers ──────────────────────────────────────────────────────────

function stageColor(stage: string): string {
  const map: Record<string, string> = {
    nuevo: "bg-slate-100 text-slate-700",
    contactado: "bg-blue-100 text-blue-700",
    // Demo agendada vs. realizada: hues bien separados (teal ≠ fucsia) para
    // que las dos columnas no se confundan; antes eran violeta/púrpura casi
    // idénticos.
    demo_agendada: "bg-teal-100 text-teal-700",
    demo_realizada: "bg-fuchsia-100 text-fuchsia-700",
    propuesta_enviada: "bg-amber-100 text-amber-700",
    negociacion: "bg-orange-100 text-orange-700",
    ganado: "bg-green-100 text-green-700",
    perdido: "bg-rose-100 text-rose-600",
  };
  return map[stage] ?? "bg-op-bg text-op-muted";
}

function priorityDot(priority: string): string {
  return priority === "a"
    ? "bg-rose-500"
    : priority === "b"
      ? "bg-amber-400"
      : "bg-slate-300";
}

// ── Relative time helper ───────────────────────────────────────────────────

function useRelTime() {
  const fmt = useFormatter();
  return useCallback(
    (date: Date | string | null): string => {
      if (!date) return "";
      const d = typeof date === "string" ? new Date(date) : date;
      return fmt.relativeTime(d, new Date());
    },
    [fmt],
  );
}

// ── Sheet primitives (needed for DnD sheets) ───────────────────────────────

function Overlay({ children }: { children: React.ReactNode }) {
  // position: fixed en el body: `overflow: hidden` no frena el scroll
  // táctil en iOS y el dedo sobre el panel movía la página de atrás.
  useLockBodyScroll(true);
  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end lg:items-center lg:justify-center" role="dialog" aria-modal="true">
      {/* Sin cierre al tocar afuera: son formularios, y un clic perdido borraba lo digitado. */}
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" aria-hidden="true" />
      {children}
    </div>
  );
}

function SheetContent({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="relative z-10 bg-op-surface rounded-t-2xl max-h-[90dvh] flex flex-col shadow-xl overflow-y-auto lg:rounded-2xl lg:max-w-lg lg:w-full lg:max-h-[85vh]"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {children}
    </div>
  );
}

function SheetHandle() {
  return (
    <div className="flex justify-center pt-3 pb-1 shrink-0 lg:hidden">
      <div className="w-10 h-1 rounded-full bg-op-border" />
    </div>
  );
}

function SheetHeader({ title, onClose }: { title: string; onClose: () => void }) {
  const t = useTranslations("crm");
  return (
    <div className={scrollDialogStickyHeaderCrm}>
      <div className="font-display text-xl">{title}</div>
      <button onClick={onClose} aria-label={t("close")} className="p-2 rounded-lg text-op-muted hover:text-op-text min-h-[44px] min-w-[44px] flex items-center justify-center">
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5">
          <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
        </svg>
      </button>
    </div>
  );
}

function FieldLabel({ children, required }: { children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
      {children}
      {required && <span className="text-terracotta ml-0.5">{"*"}</span>}
    </label>
  );
}

// ── DndConvertSheet ────────────────────────────────────────────────────────

function DndConvertSheet({
  lead,
  role,
  onConverted,
  onClose,
}: {
  lead: LeadCard;
  role: string;
  onConverted: (restaurantId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("crm");

  function suggestSlug(name: string) {
    return name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
  }

  const [name, setName] = useState(lead.name);
  const [slug, setSlug] = useState(() => suggestSlug(lead.name));
  const [plan, setPlan] = useState<"trial" | "basic" | "pro">("trial");
  const [monthlyPrice, setMonthlyPrice] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<{ restaurantId: string } | null>(null);

  function handleNameChange(v: string) {
    setName(v);
    setSlug(suggestSlug(v));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/crm/leads/${lead.id}/convert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          slug: slug.trim(),
          plan,
          monthlyPriceCents: monthlyPrice ? parseInt(monthlyPrice, 10) : 0,
        }),
      });
      const json = await res.json();
      if (res.status === 409) {
        setError(t("convertAlreadyConverted"));
        setSaving(false);
        return;
      }
      if (!res.ok) {
        setError(t("convertError", { detail: json.error ?? "error" }));
        setSaving(false);
        return;
      }
      setSuccess({ restaurantId: json.restaurantId });
      onConverted(json.restaurantId);
    } catch {
      setError(t("convertError", { detail: "network error" }));
      setSaving(false);
    }
  }

  const PLANS = [
    { value: "trial" as const, label: t("convertPlanTrial") },
    { value: "basic" as const, label: t("convertPlanBasic") },
    { value: "pro" as const, label: t("convertPlanPro") },
  ];

  return (
    <Overlay>
      <SheetContent>
        <SheetHandle />
        <SheetHeader title={t("dndConvertTitle")} onClose={onClose} />
        {success ? (
          <div className="px-4 py-6 space-y-4">
            <p className="text-sm text-green-600 font-medium">{t("dndConvertSuccess")}</p>
            {role === "platform_admin" && (
              <a
                href={`/admin/restaurants/${success.restaurantId}`}
                className="block w-full py-3.5 rounded-xl bg-terracotta text-white text-sm font-medium text-center min-h-[44px]"
              >
                {t("convertViewAdmin")}
              </a>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="overflow-y-auto flex-1 px-4 py-4 space-y-4">
            <div>
              <FieldLabel required>{t("convertFieldName")}</FieldLabel>
              <input
                type="text" required value={name} onChange={(e) => handleNameChange(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-op-border bg-op-bg text-sm focus:outline-none focus:ring-1 focus:ring-terracotta min-h-[44px]"
              />
            </div>
            <div>
              <FieldLabel required>{t("convertFieldSlug")}</FieldLabel>
              <input
                type="text" required value={slug} onChange={(e) => setSlug(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-op-border bg-op-bg text-sm font-mono focus:outline-none focus:ring-1 focus:ring-terracotta min-h-[44px]"
              />
              <p className="text-xs text-op-muted mt-1">{"app.mesapay.co/t/" + (slug || "…")}</p>
            </div>
            <div>
              <FieldLabel required>{t("convertFieldPlan")}</FieldLabel>
              <div className="flex gap-2">
                {PLANS.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setPlan(value)}
                    className={
                      "flex-1 py-2.5 rounded-xl border-2 text-sm font-medium min-h-[44px] transition-all " +
                      (plan === value
                        ? "border-terracotta bg-terracotta/5 text-terracotta"
                        : "border-op-border text-op-muted hover:border-op-text")
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <FieldLabel>{t("convertFieldMonthly")}</FieldLabel>
              <MoneyInput
                value={monthlyPrice}
                onChange={(raw) => setMonthlyPrice(raw)}
                className="w-full px-3 py-2.5 rounded-xl border border-op-border bg-op-bg text-sm focus:outline-none focus:ring-1 focus:ring-terracotta min-h-[44px]"
              />
            </div>
            {error && <p className="text-sm text-terracotta">{error}</p>}
            <button
              type="submit"
              disabled={saving || !name.trim() || !slug.trim()}
              className="w-full py-3.5 rounded-xl bg-terracotta text-white font-medium disabled:opacity-50 min-h-[44px]"
            >
              {saving ? <span className="flex justify-center"><Spinner /></span> : t("convertSubmit")}
            </button>
          </form>
        )}
      </SheetContent>
    </Overlay>
  );
}

// ── DndLostReasonSheet ─────────────────────────────────────────────────────

function DndLostReasonSheet({
  lead,
  onConfirmed,
  onClose,
}: {
  lead: LeadCard;
  onConfirmed: (lostReason: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("crm");
  const [lostReason, setLostReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    if (!lostReason) { setError(t("lostReasonRequired")); return; }
    setSaving(true);
    const res = await fetch(`/api/crm/leads/${lead.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stage: "perdido", lostReason }),
    });
    if (res.ok) {
      onConfirmed(lostReason);
    } else {
      setError(t("dndErrorStage"));
      setSaving(false);
    }
  }

  return (
    <Overlay>
      <SheetContent>
        <SheetHandle />
        <SheetHeader title={t("dndLostTitle")} onClose={onClose} />
        <div className="px-4 py-4 space-y-4">
          <FieldLabel required>{t("lostReasonLabel")}</FieldLabel>
          <select
            value={lostReason}
            onChange={(e) => { setLostReason(e.target.value); setError(null); }}
            className="w-full px-3 py-2.5 rounded-xl border border-op-border bg-op-bg text-sm focus:outline-none focus:ring-1 focus:ring-terracotta min-h-[44px]"
          >
            <option value="">{"—"}</option>
            {LOST_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          {error && <p className="text-sm text-terracotta">{error}</p>}
          <div className="flex gap-3">
            <button
              onClick={onClose}
              className="flex-1 py-3 rounded-xl border border-op-border text-sm font-medium min-h-[44px] text-op-muted"
            >
              {t("dupesCancel")}
            </button>
            <button
              onClick={handleConfirm}
              disabled={saving}
              className="flex-1 py-3.5 rounded-xl bg-terracotta text-white font-medium disabled:opacity-50 min-h-[44px]"
            >
              {saving ? <span className="flex justify-center"><Spinner /></span> : t("dndLostConfirm")}
            </button>
          </div>
        </div>
      </SheetContent>
    </Overlay>
  );
}

// ── Main component ─────────────────────────────────────────────────────────

export function CrmPipelineClient({
  initialLeads,
  nextCursor: initialCursor,
  stageCounts: initialStageCounts,
  role,
  userId,
  userCountryCode,
  teamMembers,
  showConfigHint,
  configHintText,
  initialAssignedTo,
  appliedOrigin,
}: {
  initialLeads: LeadCard[];
  nextCursor: string | undefined;
  stageCounts: StageCounts;
  role: string;
  /** The current user's own ID — used so "Yo" option sends the right id. */
  userId: string;
  userCountryCode: string | null;
  teamMembers: TeamMember[];
  showConfigHint: boolean;
  configHintText: string;
  /** Pre-selected assignedTo value from query param (e.g. from /equipo link). */
  initialAssignedTo?: string;
  /** Origen con el que el server filtró ESTAS filas (puede no ser el de la URL). */
  appliedOrigin?: LeadOrigin;
}) {
  const t = useTranslations("crm");
  const relTime = useRelTime();

  const searchParams = useSearchParams();
  const origin = parseLeadOrigin(searchParams.get("origin"));
  /** La query tal como la ve el router. Sólo se usa como DISPARADOR de la
   *  reconciliación de abajo; el valor que manda es el de la URL viva. */
  const cadenaDeLaQuery = searchParams.toString();

  // Si volvemos de un lead, el cache del módulo ya tiene la lista final: se usa
  // como estado INICIAL para que el primer pintado tenga ya su altura
  // definitiva. Así ScrollerNavigationReset deja el scroll donde estaba de una
  // sola vez; sembrándolo en un efecto, la lista se pintaba corta y el scroll
  // quedaba recortado y después saltaba.
  // El cache sólo vale si (a) su origen es el de la URL —con otro filtro la
  // lista sería distinta, guarda de #665— y (b) sus filas se pidieron con los
  // mismos filtros con los que se van a pintar. Sin (b), tocar un lead
  // mientras vuela el fetch del filtro nuevo dejaba guardadas las filas VIEJAS
  // bajo el filtro NUEVO, y al volver se veían leads de otro origen con
  // «Manual» ya seleccionado hasta que terminara el refresco.
  // Si la URL perdió el origen y el cache lo tiene, el efecto de abajo se lo
  // devuelve a la URL.
  // En el server NO se lee: es una variable de módulo compartida entre
  // peticiones (y en una carga completa de la página siempre arranca vacía,
  // así que no hay desajuste de hidratación).
  // ¿Se llegó a esta entrada por el historial? Si sí, la entrada ya se había
  // visitado: una URL sin query significa «Todos». Si se llegó por un push,
  // la ausencia de query es falta de información y la caché recupera el filtro.
  const entradaYaVisitada = volvimosPorHistorial;
  // La caché sólo vale si sus filas se pidieron con los mismos filtros con los
  // que se van a pintar: sin eso, tocar un lead mientras vuela el fetch del
  // filtro nuevo dejaba guardadas las filas VIEJAS bajo el filtro NUEVO.
  const cacheCoherente = typeof window === "undefined" || !pipelineCache
    || !sameFilters(pipelineCache.rowFilters, pipelineCache) ? null : pipelineCache;
  const alMontar = origenAlMontar({
    origenUrl: origin,
    entradaYaVisitada,
    cache: cacheCoherente ? { origen: cacheCoherente.origin } : null,
  });
  const restored = alMontar.usarCache ? cacheCoherente : null;

  // Las props tampoco son de fiar por sí solas: el selector de origen sólo
  // reescribe la query, así que una entrada del historial puede llevar
  // `?origin=manual` y un payload calculado SIN filtro — y al volver atrás el
  // router lo reproduce tal cual. Si el server dice que filtró por otro
  // origen, se arranca en blanco y cargando hasta que llegue el fetch: mejor
  // un instante vacío que una lista de otro origen con el filtro puesto.
  const serverRowsMatch = (appliedOrigin ?? "") === (alMontar.origen ?? "");
  const awaitingRows = !restored && !serverRowsMatch;

  // ── Filtros: uno PEDIDO y uno APLICADO ───────────────────────────────────
  // «Pedido» es lo que el comercial eligió y muestran los controles.
  // «Aplicado» es lo que describen las filas que hay en pantalla, la URL y la
  // caché. Se separan porque un filtro tarda en traer sus filas: hasta que
  // llegan, la URL y la caché siguen hablando de lo que SÍ se está viendo.
  const [requested, setRequested] = useState<Filters>(restored
    ? { stage: restored.stage, q: restored.q, assignedTo: restored.assignedTo, origin: restored.origin }
    : { stage: "all", q: "", assignedTo: initialAssignedTo ?? "", origin: alMontar.origen });
  // «Aplicado» sólo existe si hay una respuesta VÁLIDA detrás: las filas del
  // cache (que salieron de una) o las del server. Al montar esperando filas es
  // `null`, y entonces no hay nada asentado que pintar — dar por aplicado lo
  // pedido sin respuesta hacía que un fallo de esa primera lectura se leyera
  // como «no hay leads en este filtro».
  const [applied, setApplied] = useState<Filters | null>(awaitingRows ? null : requested);
  // Alias para el render: los controles enseñan lo pedido.
  const { stage: activeStage, q, assignedTo } = requested;
  /** Hay una elección cuyas filas todavía no llegaron. */
  const settling = !applied || !sameListFilters(requested, applied);

  const [leads, setLeads] = useState<LeadCard[]>(restored?.leads ?? (awaitingRows ? [] : initialLeads));
  const [counts, setCounts] = useState<StageCounts>(restored?.counts ?? (awaitingRows ? {} : initialStageCounts));
  const [cursor, setCursor] = useState<string | undefined>(restored ? restored.cursor : awaitingRows ? undefined : initialCursor);
  const [hasMore, setHasMore] = useState(restored ? !!restored.cursor && restored.hasMore : !awaitingRows && !!initialCursor);
  // El indicador NO es un booleano que cada camino enciende y apaga: se deriva
  // de la lectura vigente. Así una lectura que sustituye a otra no deja el
  // spinner colgado ni lo apaga antes de tiempo.
  const [reading, setReading] = useState<{ seq: number; silent: boolean } | null>(
    awaitingRows ? { seq: 0, silent: false } : null);
  const loading = reading !== null && !reading.silent;
  const kanbanLoadingAll = reading !== null;
  const [showNewLead, setShowNewLead] = useState(false);

  // ── DnD state (desktop kanban only)
  const dragRef = useRef<{ leadId: string; fromStage: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  type DndSheet =
    | { kind: "convert"; lead: LeadCard }
    | { kind: "lost"; lead: LeadCard }
    | null;
  const [dndSheet, setDndSheet] = useState<DndSheet>(null);
  const [dndToast, setDndToast] = useState<{ msg: string; ok: boolean } | null>(null);
  /** ¿Están ocultas las filas aplicadas? Es la regla general, no un registro
   *  de qué tupla falló (con dos orígenes fallidos, el último borraba al
   *  anterior y las filas del origen aplicado volvían a pantalla debajo del
   *  filtro nuevo). Sus transiciones son puras: `ocultarFilas`. Lo que se
   *  pinta se deriva de esto con `estadoDelListado`. */
  const [ocultas, setOcultas] = useState(false);

  // ── Kanban full-load state (desktop only)
  const KANBAN_CAP = 500;
  /** El aviso «Mostrando los primeros N leads» NO es una marca que cada camino
   *  enciende y apaga: se DERIVA de la lectura aplicada —hay filas de sobra y
   *  quedó cursor—. Encendiéndola a mano, un «Cargar más» (que empieza
   *  apagándola y termina sin volver a encenderla) dejaba al kanban sin avisar
   *  de los leads que faltaban. */

  // true cuando el estado inicial salió de pipelineCache: los efectos de mount
  // y de restauración se saltan (el cache ya trae datos + filtros correctos).
  const cacheAppliedRef = useRef(restored !== null);

  // Últimos valores, para que los manejadores no trabajen con copias viejas.
  const requestedRef = useRef(requested);
  const appliedRef = useRef<Filters | null>(applied);
  useEffect(() => { requestedRef.current = requested; }, [requested]);
  useEffect(() => { appliedRef.current = applied; }, [applied]);
  const ocultasRef = useRef(ocultas);
  useEffect(() => { ocultasRef.current = ocultas; }, [ocultas]);
  const readingRef = useRef(reading);
  useEffect(() => { readingRef.current = reading; }, [reading]);
  const leadsRef = useRef<LeadCard[]>(leads);
  useEffect(() => { leadsRef.current = leads; }, [leads]);

  /** La URL representa el origen PEDIDO y se escribe SÓLO de forma síncrona,
   *  desde exactamente DOS puntos (ninguna respuesta la toca, nunca):
   *   (1) el manejador del selector, dentro del gesto del comercial;
   *   (2) el montaje, si la URL no trae `origin` y la caché restaurada sí.
   *  No hay un tercer punto: el fallo de una lectura ya no deshace nada en la
   *  URL (reescribía la entrada del historial a la que el comercial acababa de
   *  volver). */
  const escribirOrigenEnLaUrl = useCallback((valor?: LeadOrigin) => {
    const enLaUrl = parseLeadOrigin(new URL(window.location.href).searchParams.get("origin"));
    if ((enLaUrl ?? "") === (valor ?? "")) return;
    setOriginParam(valor);
  }, []);

  function showToast(msg: string, ok: boolean) {
    setDndToast({ msg, ok });
    setTimeout(() => setDndToast(null), 3500);
  }

  // Debounce ref for search
  const searchRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // El debounce no puede sobrevivir a la pantalla: si no, el componente ya
  // desmontado lanzaba una lectura que, al llegar, escribía el filtro en la
  // URL de la FICHA.
  useEffect(() => () => { if (searchRef.current) clearTimeout(searchRef.current); }, []);
  const [, startTransition] = useTransition();

  // ── Lecturas del listado ────────────────────────────────────────────────
  // Una sola noción de «última petición»: cada lectura sale para una tupla
  // COMPLETA de filtros y lleva su número. Sólo la última lanzada puede
  // aplicarse; las demás se abortan y, si aun así llegan, se descartan. Al
  // aplicarse se escriben JUNTAS las filas, la tupla aplicada, la URL y la
  // caché, todas de esa misma respuesta: así nunca se confirma un origen con
  // filas que salieron pidiendo otro.
  const requestsRef = useRef<ListRequests<Filters> | null>(null);
  const [muerto] = useState(() => closedListRequests<Filters>());
  /** CONSULTA el control vigente; nunca abre ni reabre. Sin pantalla montada
   *  devuelve uno cerrado, así que la lectura nace muerta: una respuesta
   *  tardía de un POST no puede resucitar nada ni escribir en la pantalla que
   *  haya ahora. Abrir es cosa del efecto de montaje, y de nadie más. */
  const listRequests = useCallback(() => requestsRef.current ?? muerto, [muerto]);
  useEffect(() => {
    // ABRIR: sólo acá. En dev (Strict Mode) el remontaje abre uno nuevo.
    const alive = createListRequests<Filters>();
    requestsRef.current = alive;
    return () => {
      alive.abort();
      if (requestsRef.current === alive) requestsRef.current = null;
    };
  }, []);

  const readPage = useCallback(async (request: ListRequest<Filters>, cursor?: string, withCounts?: boolean) => {
    const params = originQueryParams(request.filters.origin ?? null);
    if (request.filters.stage !== "all") params.set("stage", request.filters.stage);
    if (request.filters.q) params.set("q", request.filters.q);
    if (request.filters.assignedTo) params.set("assignedTo", request.filters.assignedTo);
    if (cursor) params.set("cursor", cursor);
    if (withCounts) params.set("counts", "1");
    const res = await fetch(`/api/crm/leads?${params.toString()}`, { signal: request.signal });
    if (!res.ok) throw new Error(`crm/leads ${res.status}`);
    const json = await res.json();
    return {
      leads: (json.leads ?? []) as LeadCard[],
      nextCursor: json.nextCursor as string | undefined,
      stageCounts: json.stageCounts as StageCounts | undefined,
    };
  }, []);

  /** ÚNICO punto que escribe filas, tupla aplicada, URL y sessionStorage —
   *  la caché del módulo sale de la tupla aplicada, en su efecto. Exige una
   *  lectura VIGENTE de un control abierto: ninguna otra ruta de código
   *  escribe nada de esto.
   *
   *  Tiene DOS partes:
   *   (1) pintar filas (`mode: "sin-filas"` la salta, cuando la respuesta trae
   *       exactamente lo que ya hay: así no se re-renderiza ni se mueve el
   *       scroll recién restaurado), y
   *   (2) confirmar la tupla —conteos, tupla aplicada, etiqueta de la caché y
   *       sessionStorage—, que se ejecuta SIEMPRE que una lectura vigente
   *       termina bien (la caché sale de la tupla aplicada, en su efecto). Es
   *       idempotente: confirmar lo ya confirmado no re-renderiza.
   *
   *  La URL NO se escribe acá. Una respuesta llega cuando quiere, y en WebKit
   *  puede llegar con el pipeline todavía montado pero la URL ya cambiada
   *  (durante `popstate`): escribir entonces le metía `?origin=…` a la FICHA y
   *  le borraba la marca de procedencia del scroll. La URL se escribe sólo de
   *  forma síncrona, en los DOS puntos de `escribirOrigenEnLaUrl`. */
  const apply = useCallback((request: ListRequest<Filters>, page: {
    leads: LeadCard[]; nextCursor?: string; stageCounts?: StageCounts;
  }, mode: "reset" | "append" | "sin-filas") => {
    if (!request.isCurrent()) return;
    const filters = request.filters;
    startTransition(() => {
      // (1) Filas.
      if (mode !== "sin-filas") {
        setLeads(prev => (mode === "reset" ? page.leads : mergeLeads(prev, page.leads)));
        setCursor(page.nextCursor);
        setHasMore(!!page.nextCursor);
      }
      // (2) Tupla. Idempotente: confirmar lo que ya estaba confirmado no
      //     re-renderiza (y así no mueve nada mientras se restaura el scroll).
      if (page.stageCounts) setCounts(page.stageCounts);
      setApplied(prev => (prev && sameListFilters(prev, filters) ? prev : filters));
      // Hay filas nuevas: ya no hay nada que ocultar.
      setOcultas(prev => ocultarFilas({ ocultas: prev, aplicado: null }, { tipo: "aplicada", filtros: filters }));
    });
    // Se guarda lo CONFIRMADO: un filtro que falló no debe volver a pedirse
    // en la siguiente carga.
    persistFilters({ stage: filters.stage, q: filters.q, assignedTo: filters.assignedTo });
  }, []);

  /** Carga el listado para una tupla. `silent` es la revalidación de fondo:
   *  junta todas las páginas y cambia el estado una sola vez (un reset por
   *  página dejaría la lista corta un instante y el navegador recortaría el
   *  scroll recién restaurado), y no repinta si nada cambió. */
  const loadList = useCallback(async (next: Filters, opts?: { silent?: boolean; desdeCursor?: string }) => {
    const silent = !!opts?.silent;
    const request = listRequests().start(next);
    // Nace muerta: no hay pantalla montada (una respuesta tardía de un POST,
    // un callback olvidado). Ni se pide ni se escribe nada.
    if (!request.isCurrent()) return;
    setReading({ seq: request.seq, silent });
    // Que las filas estén ocultas NO se toca acá: lanzar una lectura —un
    // reintento, el refoco— no destapa nada, y que no se muestre «error»
    // mientras vuela ya lo decide la derivación.
    try {
      // «Cargar más» es una lectura de primer plano más: misma tupla, una
      // página añadida. Así un refresco de fondo no la sustituye y su fallo
      // avisa igual que el resto.
      if (opts?.desdeCursor) {
        const page = await readPage(request, opts.desdeCursor);
        apply(request, page, "append");
        return;
      }

      const first = await readPage(request, undefined, true);
      if (!request.isCurrent()) return;

      if (silent) {
        const all = [...first.leads];
        let cursor = first.nextCursor;
        while (cursor && all.length < KANBAN_CAP) {
          const page = await readPage(request, cursor);
          if (!request.isCurrent()) return;
          all.push(...page.leads);
          cursor = page.nextCursor;
        }
        if (!request.isCurrent()) return;
        // Aunque las filas sean las mismas, la tupla se confirma: es el caso
        // normal al volver al listado sin ediciones, y es ahí donde la URL
        // recupera su `?origin=…`.
        const yaAplicado = appliedRef.current;
        const iguales = !leadListChanged(leadsRef.current, all)
          && !!yaAplicado && sameListFilters(yaAplicado, next);
        apply(request, { leads: all, nextCursor: cursor, stageCounts: first.stageCounts },
          iguales ? "sin-filas" : "reset");
        return;
      }

      apply(request, first, "reset");
      let cursor = first.nextCursor;
      let total = first.leads.length;
      while (cursor && total < KANBAN_CAP) {
        const page = await readPage(request, cursor);
        if (!request.isCurrent()) return;
        apply(request, page, "append");
        total += page.leads.length;
        cursor = page.nextCursor;
      }
    } catch (error) {
      // Abortada (otra lectura la sustituyó, o se salió del listado): nada que
      // aplicar.
      if (error instanceof DOMException && error.name === "AbortError") return;
      // Una lectura ya descartada que falla tampoco toca nada.
      if (!request.isCurrent()) return;
      const applied = appliedRef.current;
      const ahora = requestedRef.current;
      // Transición pura: un fallo de un origen distinto del aplicado esconde
      // sus filas, y siguen ocultas hasta que haya filas nuevas o el origen
      // pedido vuelva a ser el aplicado.
      setOcultas(prev => ocultarFilas({ ocultas: prev, aplicado: applied },
        { tipo: "fallo", filtros: request.filters }));
      if (!applied || (request.filters.origin ?? "") !== (applied.origin ?? "")) {
        // Sin nada aplicado (montaje esperando filas), o con un origen que no
        // es el de las filas que hay: no se revierte nada —el selector y la
        // URL se quedan en lo pedido— y el listado queda en error, con su
        // aviso y «Reintentar». Revertir el origen significaba reescribir la
        // URL, y eso podía caer sobre la entrada del historial a la que el
        // comercial acababa de volver. El aviso lo da el propio estado de
        // error, así que acá no se saca además el toast: un solo anuncio.
        return;
      }
      // Mismo origen (una búsqueda, una etapa, un comercial, un refresco): se
      // vuelve a lo aplicado, pero SÓLO en los filtros con los que esa lectura
      // salió: lo que el comercial haya tocado después —el texto que está
      // escribiendo y aún no se ha lanzado— es suyo y se conserva; su lectura
      // saldrá luego, ya con el filtro revertido. Nada de esto vive en la URL.
      const back: Filters = {
        stage: ahora.stage === request.filters.stage ? applied.stage : ahora.stage,
        q: ahora.q === request.filters.q ? applied.q : ahora.q,
        assignedTo: ahora.assignedTo === request.filters.assignedTo ? applied.assignedTo : ahora.assignedTo,
        origin: ahora.origin,
      };
      requestedRef.current = back;
      setRequested(back);
      if (!silent) showToast(t("loadError"), false);
    } finally {
      // Sólo apaga el indicador quien lo encendió, y sólo si nadie lo
      // sustituyó: si otra lectura está en curso, es la suya la que manda.
      setReading(current => (current?.seq === request.seq ? null : current));
    }
  }, [apply, listRequests, readPage, t]);

  /** Lo PEDIDO cambió: si vuelve al origen de las filas que hay, se destapan.
   *  (Las transiciones viven en `ocultarFilas`, que es pura.) */
  const pedir = useCallback((pedido: Filters) => {
    setOcultas(prev => ocultarFilas({ ocultas: prev, aplicado: appliedRef.current },
      { tipo: "pedir", pedido }));
  }, []);

  /** Cambia lo PEDIDO y lanza su lectura. */
  const requestFilters = useCallback((patch: Partial<Filters>) => {
    // Un callback que llega tarde (la respuesta de un alta, p. ej.) no mueve
    // los controles de una pantalla que ya no está.
    if (listRequests().closed()) return;
    const next = { ...requestedRef.current, ...patch };
    requestedRef.current = next;
    setRequested(next);
    pedir(next);
    void loadList(next);
  }, [listRequests, loadList, pedir]);

  // ── Revalidación de fondo (cubre props viejas del router al volver atrás)
  // Como mucho una cada 60 s; se salta con una hoja de dnd abierta, con un
  // arrastre en curso o mientras hay una elección sin confirmar.
  const [refreshGate] = useState(() => createRefreshGate(60_000));

  const refreshAll = useCallback(() => {
    if (dndSheet !== null || dragRef.current !== null) return;
    // Una elección pendiente, o una lectura de primer plano en vuelo, ya
    // están trayendo filas: el refresco de fondo no las sustituye. Y al
    // saltarse NO consume la ventana, para que el siguiente refoco sí lea.
    if (readingRef.current !== null && !readingRef.current.silent) return;
    // Si la lectura del origen pedido falló, el refoco la REINTENTA (es lo
    // único que hay que traer; las filas de antes están escondidas).
    const pedido = requestedRef.current;
    const aplicado = appliedRef.current;
    // Si lo pedido no está asentado —nunca llegó, o su lectura falló— el
    // refoco REINTENTA esa tupla; si está asentado, la refresca.
    const asentado = !!aplicado && sameListFilters(pedido, aplicado);
    const reintentable = !asentado && (ocultasRef.current || !aplicado);
    if (!asentado && !reintentable) return;
    if (!refreshGate.take(Date.now())) return;
    void loadList(asentado ? aplicado! : pedido, { silent: true });
  }, [dndSheet, loadList, refreshGate]);

  // Escribe el cache en cada cambio — asignación barata a una variable de módulo.
  // Filas y tupla van siempre juntas: `rowFilters` es la tupla con la que se
  // pidieron esas filas, que es exactamente la aplicada.
  useEffect(() => {
    // Sin tupla aplicada no hay nada que guardar: la caché sólo contiene
    // combinaciones que una respuesta válida respaldó. Tampoco se borra la que
    // haya —es de otra entrada y sus filas eran buenas para su etiqueta.
    if (!applied) return;
    pipelineCache = { leads, counts, cursor, hasMore, ...applied, rowFilters: applied };
  }, [leads, counts, cursor, hasMore, applied]);

  // Al montar: si el estado inicial no sirve (filas de otro origen) se piden
  // las de la URL; si viene del cache o del server, se revalida en silencio.
  useEffect(() => {
    // (2) En una entrada RECIÉN CREADA sin query, la caché recupera el filtro
    // que el comercial tenía y se le devuelve a la URL, de forma síncrona: es
    // el caso de volver al pipeline por la navegación del shell. En una
    // entrada ya visitada esto NO corre: ahí la ausencia de query significa
    // «Todos» y escribir el origen de la caché se lo llevaba por delante.
    if (alMontar.escribirEnLaUrl) escribirOrigenEnLaUrl(alMontar.origen);
    // Señal consumida: la atendió este montaje.
    volvimosPorHistorial = false;
    // En un timeout para no cambiar estado dentro del propio efecto.
    const pending = setTimeout(() => {
      void loadList(requestedRef.current, { silent: !awaitingRows });
    }, 0);
    return () => clearTimeout(pending);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restaura los filtros guardados (etapa / búsqueda / comercial) al montar —
  // p. ej. al volver de un lead. Su lectura sustituye a la de arriba.
  // El query param (?assignedTo= desde Equipo) tiene prioridad.
  useEffect(() => {
    if (cacheAppliedRef.current) return; // el cache ya trae filtros + datos
    const f = readStoredFilters();
    const stage: Stage | "all" =
      f.stage === "all" || (STAGES as readonly string[]).includes(f.stage ?? "")
        ? (f.stage as Stage | "all")
        : "all";
    const storedQ = f.q ?? "";
    const storedAssigned = initialAssignedTo ?? f.assignedTo ?? "";
    if (stage === "all" && storedQ === "" && storedAssigned === (initialAssignedTo ?? "")) return;
    const tid = setTimeout(() => requestFilters({ stage, q: storedQ, assignedTo: storedAssigned }), 0);
    return () => clearTimeout(tid);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // MANDA LA URL cuando cambia por NAVEGACIÓN con el componente montado: dos
  // entradas del mismo pathname no remontan nada, así que el estado en memoria
  // se quedaba con el origen de la entrada anterior.
  //
  // Se adopta por SEÑAL DE NAVEGACIÓN, no mirando la URL: `popstate` (atrás,
  // adelante, `history.go`) y un payload nuevo del server con otro origen (un
  // enlace que lleve al pipeline con otra query). Así la escritura propia no
  // puede adoptarse jamás, porque no es una navegación.
  // Vigilar la URL no servía ni registrando lo escrito: tras dos elecciones
  // rápidas, el router reescribe la URL a la del gesto ANTERIOR antes de
  // asentarla en la del último (medido en WebKit), y ese valor es
  // indistinguible de una navegación hacia él. El efecto adoptaba esa URL
  // intermedia, pedía una tercera lectura y el selector se quedaba en el
  // origen viejo con la URL en el nuevo.
  //
  // Se lee la URL viva: durante `popstate` el pipeline puede seguir montado
  // con la URL ya cambiada, y entonces no es asunto suyo.
  const adoptarElOrigenDeLaUrl = useCallback(() => {
    const url = new URL(window.location.href);
    if (url.pathname !== PIPELINE_PATH) return;
    const enLaUrl = parseLeadOrigin(url.searchParams.get("origin"));
    if ((enLaUrl ?? "") === (requestedRef.current.origin ?? "")) return;
    requestFilters({ origin: enLaUrl });
  }, [requestFilters]);

  // `popstate` adopta en el acto: atrás, adelante y `history.go`. Y consume la
  // señal: este salto ya lo atendió la pantalla montada, así que no puede
  // confundir a un montaje posterior que venga de un push.
  useEffect(() => {
    const atender = () => {
      volvimosPorHistorial = false;
      adoptarElOrigenDeLaUrl();
    };
    window.addEventListener("popstate", atender);
    return () => window.removeEventListener("popstate", atender);
  }, [adoptarElOrigenDeLaUrl]);

  // Y una RECONCILIACIÓN ASENTADA para las navegaciones que no disparan
  // `popstate`: el enlace «Pipeline» del propio shell estando ya en el
  // pipeline, que lleva a `/comercial/crm` sin query sin remontar nada ni
  // cambiar el payload del server (el efecto anterior, que esperaba a que
  // cambiara `appliedOrigin`, no se enteraba: la URL perdía el filtro y el
  // listado seguía mostrando el anterior, hasta que una recarga lo delataba).
  //
  // El disparador es la query del router, pero la decisión se toma al
  // ASENTARSE, leyendo la URL viva y comparándola con lo pedido en ESE
  // momento: así las reescrituras transitorias del router durante los propios
  // gestos (medidas en WebKit) se asientan en el valor del último gesto y no
  // disparan ninguna lectura de más.
  useEffect(() => {
    const pendiente = setTimeout(adoptarElOrigenDeLaUrl, 150);
    return () => clearTimeout(pendiente);
  }, [cadenaDeLaQuery, adoptarElOrigenDeLaUrl]);

  // On window focus / visibilitychange (covers returning to tab/PWA)
  useEffect(() => {
    function handleFocus() { refreshAll(); }
    function handleVisibility() {
      if (!document.hidden) refreshAll();
    }
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [refreshAll]);

  function handleStageClick(stage: Stage | "all") {
    requestFilters({ stage });
  }

  /** (1) Elegir un origen escribe la URL en el acto —dentro del gesto— y
   *  lanza su lectura. Las filas, la tupla aplicada y la caché siguen
   *  esperando a la respuesta: hasta que llegue, lo que se ve es lo de antes.
   *  Si el comercial entra a un lead antes de que carguen, al volver manda la
   *  URL (su elección) y el listado arranca vacío y arriba: la caché del
   *  origen anterior se descarta por la guarda de #665. Se conserva la
   *  elección; la posición no está garantizada en ese caso, aunque el
   *  restaurador compartido la suele alcanzar al llegar las filas. */
  function handleOriginChange(chosen?: LeadOrigin) {
    escribirOrigenEnLaUrl(chosen);
    requestFilters({ origin: chosen });
  }

  // Search input
  function handleSearchChange(val: string) {
    // El input responde ya; la lectura va con debounce y lleva el origen
    // PEDIDO, no el aplicado: si hay una elección sin confirmar, manda ésa.
    const next = { ...requestedRef.current, q: val };
    requestedRef.current = next;
    setRequested(next);
    pedir(next);
    if (searchRef.current) clearTimeout(searchRef.current);
    searchRef.current = setTimeout(() => {
      void loadList(requestedRef.current);
    }, 350);
  }

  // Assigned-to selector (gerente)
  // selector value "" = "Todo mi equipo" → omit param → full visible scope
  // selector value userId = "Yo" → restrict to own leads
  // selector value = specific member id → restrict to that member
  function handleAssignedToChange(val: string) {
    requestFilters({ assignedTo: val });
  }

  /** «Reintentar»: relanza la tupla PEDIDA (la que está en el selector y en la
   *  URL), no la que falló, por si el comercial cambió algo mientras tanto. */
  function handleRetry() {
    void loadList(requestedRef.current);
  }

  // Load more
  function handleLoadMore() {
    if (!cursor) return;
    const aplicado = appliedRef.current;
    if (!aplicado || settling) return; // hay una elección cargando: su lectura manda
    void loadList(aplicado, { desdeCursor: cursor });
  }

  // New lead created callback
  function onLeadCreated() {
    setShowNewLead(false);
    requestFilters({});
  }

  // ── DnD drop handler (desktop only)
  function handleDrop(toStage: string) {
    const drag = dragRef.current;
    if (!drag) return;
    const { leadId, fromStage } = drag;
    dragRef.current = null;
    setDropTarget(null);

    if (fromStage === toStage) return; // no-op

    const lead = leads.find((l) => l.id === leadId);
    if (!lead) return;

    if (toStage === "ganado") {
      setDndSheet({ kind: "convert", lead });
      return;
    }

    if (toStage === "perdido") {
      setDndSheet({ kind: "lost", lead });
      return;
    }

    // Optimistic update for all other stages
    const prevLeads = leads;
    const prevCounts = counts;
    setLeads(applyDrop(leads, leadId, fromStage, toStage));
    setCounts(applyDropCounts(counts, fromStage, toStage));

    fetch(`/api/crm/leads/${leadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stage: toStage }),
    })
      .then((res) => {
        if (res.ok) {
          showToast(t("dndToastMoved", { stage: stageLabel[toStage] ?? toStage }), true);
        } else {
          setLeads(prevLeads);
          setCounts(prevCounts);
          showToast(t("dndErrorStage"), false);
        }
      })
      .catch(() => {
        setLeads(prevLeads);
        setCounts(prevCounts);
        showToast(t("dndErrorStage"), false);
      });
  }

  // ── Stage label map
  const stageLabel: Record<string, string> = {
    nuevo: t("stageNuevo"),
    contactado: t("stageContactado"),
    demo_agendada: t("stageDemoAgendada"),
    demo_realizada: t("stageDemoRealizada"),
    propuesta_enviada: t("stagePropuestaEnviada"),
    negociacion: t("stageNegociacion"),
    ganado: t("stageGanado"),
    perdido: t("stagePerdido"),
  };

  // ── Render ─────────────────────────────────────────────────────────────

  // Qué pinta el listado: se DERIVA de lo pedido, lo aplicado (que sólo existe
  // con una respuesta válida detrás), la tupla que falló y la lectura en
  // vuelo. Ver `estadoDelListado` y su tabla completa en
  // src/lib/crm/pipelineRequests.test.ts.
  const modo = estadoDelListado({
    pedido: requested, aplicado: applied, ocultas, enVuelo: reading !== null,
  });
  /** Ni una fila del origen anterior: en error, y también mientras se recupera
   *  de un fallo de ese origen —el reintento, el refoco o una búsqueda tecleada
   *  desde el error—. Si no, al refocar reaparecían las 48 manuales debajo de
   *  «Importado», clicables. */
  const sinFilas = modo === "error" || modo === "cargando-sin-filas";
  // Sin filas tampoco se muestran contadores ni paginación del filtro
  // anterior: son de otra tupla.
  const countsVisibles = sinFilas ? {} : counts;
  const kanbanHitCap = !sinFilas && hasMore && leads.length >= KANBAN_CAP;
  /** El indicador de carga del listado. La recuperación la puede haber lanzado
   *  el refoco, pero para el comercial es una carga de primer plano: la lista
   *  está vacía mientras llega. */
  const mostrarCargando = loading || modo === "cargando-sin-filas";

  // Defensa en profundidad para la búsqueda y el render:
  // 1. DEDUPE por id — las cargas concurrentes (mount + clear + búsqueda)
  //    pueden dejar el mismo lead repetido en `leads`; con keys duplicadas
  //    la reconciliación de React queda corrupta y deja TARJETAS FANTASMA
  //    en el DOM que ningún re-render limpia (bug reproducido en vivo:
  //    buscar "blue" mostraba leads viejos triplicados).
  // 2. El server es la fuente de verdad de la búsqueda (matchea por nombre
  //    del lead, nombre de contacto Y teléfono). Acá NO re-filtramos por q
  //    —solo dedupe por id (la paginación puede repetir)— para que las
  //    columnas coincidan exactamente con los conteos del server. Antes
  //    filtrábamos por l.name, lo que escondía los matches por contacto/tel.
  const seenIds = new Set<string>();
  // Con el listado en error no se pinta ninguna fila: son del origen anterior
  // y el filtro que se ve es otro. El estado `leads` NO se toca, así la caché
  // sigue guardando la última tupla aplicada con las suyas.
  const visibleLeads = (sinFilas ? [] : leads).filter((l) => {
    if (seenIds.has(l.id)) return false;
    seenIds.add(l.id);
    return true;
  });

  return (
    // id: marca de que el listado ya está montado — ScrollerNavigationReset
    // restaura el scroll del <main> compartido y e2e/crm-lead-return.spec.ts
    // mide el primer frame pintado del pipeline por acá.
    <div id="crm-pipeline" className="flex-1 flex flex-col">
      {/* Config hint */}
      {showConfigHint && (
        <div className="mx-4 mt-4 p-3 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800">
          {configHintText}
        </div>
      )}

      {/* Invitación a instalar la app "MP CRM": sólo móvil, descartable
          (localStorage) y nunca en standalone. */}
      <InstallCrmApp mode="banner" />

      {/* Título — NO sticky: en móvil se va con el scroll, solo el buscador
          queda fijo arriba. */}
      <div className="px-4 pt-4 pb-1 lg:max-w-screen-2xl lg:mx-auto lg:w-full">
        <div className="font-display text-xl">{t("pageTitle")}</div>
      </div>

      {/* Buscador + selector. Sticky SOLO en móvil (en desktop el header ya
          es sticky; lg:static evita que se solapen). */}
      <div className="px-4 pt-2 pb-3 space-y-3 lg:max-w-screen-2xl lg:mx-auto lg:w-full sticky top-0 z-20 bg-op-bg lg:static">
        {/* Search — en desktop no ocupa todo el ancho de la pantalla */}
        <div className="relative lg:max-w-md">
          <svg
            viewBox="0 0 20 20"
            fill="currentColor"
            className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-op-muted pointer-events-none"
          >
            <path
              fillRule="evenodd"
              d="M8 4a4 4 0 100 8 4 4 0 000-8zM2 8a6 6 0 1110.89 3.476l4.817 4.817a1 1 0 01-1.414 1.414l-4.816-4.816A6 6 0 012 8z"
              clipRule="evenodd"
            />
          </svg>
          <input
            type="search"
            value={q}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="w-full pl-9 pr-11 py-2 rounded-xl border border-op-border bg-op-bg text-sm focus:outline-none focus:ring-1 focus:ring-terracotta min-h-[44px] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
          />
          {/* ✕ propio: el botón nativo de type=search no se ve en móvil. */}
          {q !== "" && (
            <button
              type="button"
              onClick={() => handleSearchChange("")}
              aria-label={t("clearSearch")}
              title={t("clearSearch")}
              className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center rounded-full text-op-muted hover:text-op-text"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          )}
        </div>

        {/* El indicador se deriva de que haya una lectura de primer plano en
            vuelo, no de que falte confirmar: con una elección que falló,
            `settling` se quedaba en true y el selector seguía anunciándose
            ocupado con el aspa girando para siempre. */}
        <OriginFilter value={requested.origin} loading={mostrarCargando} onChange={handleOriginChange} />

        {/* Gerente: view selector */}
        {(role === "gerente_comercial" || role === "platform_admin") &&
          teamMembers.length > 0 && (
            <select
              value={assignedTo}
              onChange={(e) => handleAssignedToChange(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-op-border bg-op-bg text-sm focus:outline-none min-h-[44px]"
            >
              {/* "" = omit assignedTo param → server returns full visible scope */}
              <option value={""}>{t("viewSelectorTeam")}</option>
              {/* Own id → restrict to current user's leads only */}
              <option value={userId}>{t("viewSelectorMe")}</option>
              {teamMembers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name ?? m.email}
                </option>
              ))}
            </select>
          )}
      </div>

      {/* Stage chips — horizontal scroll */}
      <div className="overflow-x-auto scrollbar-none px-4 pb-3 lg:max-w-screen-2xl lg:mx-auto lg:w-full">
        <div className="flex gap-2 min-w-max">
          <StageChip
            label={t("stageAll")}
            count={counts.total ?? 0}
            active={activeStage === "all"}
            onClick={() => handleStageClick("all")}
          />
          {STAGES.map((s) => (
            <StageChip
              key={s}
              label={stageLabel[s] ?? s}
              count={countsVisibles[s] ?? 0}
              active={activeStage === s}
              onClick={() => handleStageClick(s)}
            />
          ))}
        </div>
      </div>

      {/* Listado en error: el aviso y «Reintentar» viven en la misma región
          `status`, para que el lector de pantalla lea el problema y la salida
          juntos. Vale para la lista móvil y para el kanban. */}
      {modo === "error" && (
        <div
          role="status"
          aria-live="polite"
          className="mx-4 mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-sm text-rose-800 flex items-center justify-between gap-3"
        >
          <span>{t("loadError")}</span>
          <button
            type="button"
            onClick={handleRetry}
            className="shrink-0 min-h-[44px] px-3 rounded-xl border border-rose-300 font-medium hover:bg-rose-100"
          >
            {t("retryLoad")}
          </button>
        </div>
      )}

      {/* MOBILE: List view (<lg) */}
      <div className="lg:hidden flex-1 px-4 pb-4 space-y-3">
        {/* «No hay leads» SÓLO con una respuesta válida y vacía para la tupla
            pedida: cargando o en error, no se afirma que no haya nada. */}
        {visibleLeads.length === 0 && modo === "filas" ? (
          <p className="text-sm text-op-muted py-6 text-center">
            {t("emptyLeads")}
          </p>
        ) : (
          visibleLeads.map((lead) => (
            <LeadListCard
              key={lead.id}
              lead={lead}
              relTime={relTime}
              stageLabel={stageLabel}
              t={t}
            />
          ))
        )}

        {mostrarCargando && (
          <div className="flex justify-center py-4" data-testid="crm-cargando">
            <Spinner />
          </div>
        )}

        {modo === "filas" && hasMore && !loading && (
          <button
            onClick={handleLoadMore}
            className="w-full py-3 text-sm text-op-muted hover:text-op-text border border-op-border rounded-xl min-h-[44px]"
          >
            {t("loadMore")}
          </button>
        )}
      </div>

      {/* DESKTOP: Kanban view (lg+) */}
      <div className="hidden lg:flex flex-1 overflow-x-auto px-4 pb-4 gap-3 items-stretch">
        {STAGES.map((s) => {
          const colLeads = visibleLeads.filter((l) => l.stage === s);
          return (
            <KanbanColumn
              key={s}
              stage={s}
              label={stageLabel[s] ?? s}
              leads={colLeads}
              relTime={relTime}
              t={t}
              kanbanColumnHeader={t("kanbanColumnHeader", { count: countsVisibles[s] ?? 0 })}
              vacioConfirmado={modo === "filas"}
              isDragOver={dropTarget === s}
              onDragOverColumn={(e) => { e.preventDefault(); setDropTarget(s); }}
              onDragLeaveColumn={() => setDropTarget(null)}
              onDropColumn={() => handleDrop(s)}
              onCardDragStart={(leadId) => { dragRef.current = { leadId, fromStage: s }; }}
              onCardDragEnd={() => { dragRef.current = null; setDropTarget(null); }}
            />
          );
        })}
      </div>

      {/* Kanban: subtle loading + cap note (desktop only) */}
      {(kanbanLoadingAll || kanbanHitCap) && (
        <div className="hidden lg:flex justify-center pb-3">
          {kanbanLoadingAll && (
            <span className="flex items-center gap-2 text-xs text-op-muted" data-testid="crm-cargando">
              <Spinner />
              {t("kanbanLoadingAll")}
            </span>
          )}
          {kanbanHitCap && !kanbanLoadingAll && (
            <span className="text-xs text-op-muted">{t("kanbanCap")}</span>
          )}
        </div>
      )}

      {/* FAB */}
      <button
        onClick={() => setShowNewLead(true)}
        aria-label={t("newLeadTitle")}
        className="fixed bottom-[calc(env(safe-area-inset-bottom,0px)+4.5rem)] right-4 lg:bottom-6 z-30 w-14 h-14 rounded-full bg-terracotta text-white shadow-lg flex items-center justify-center hover:opacity-90 active:scale-95 transition-all"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-6 h-6">
          <path
            fillRule="evenodd"
            d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z"
            clipRule="evenodd"
          />
        </svg>
      </button>

      {/* New Lead bottom sheet */}
      {showNewLead && (
        <CrmNewLeadSheet
          userCountryCode={userCountryCode}
          onClose={() => setShowNewLead(false)}
          onCreated={onLeadCreated}
        />
      )}

      {/* DnD toast */}
      {dndToast && (
        <div
          role="status"
          aria-live="polite"
          className={
            "fixed bottom-24 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl shadow-lg text-sm font-medium whitespace-nowrap " +
            (dndToast.ok ? "bg-green-600 text-white" : "bg-rose-600 text-white")
          }
        >
          {dndToast.msg}
        </div>
      )}

      {/* DnD sheets */}
      {dndSheet?.kind === "convert" && (
        <DndConvertSheet
          lead={dndSheet.lead}
          role={role}
          onClose={() => setDndSheet(null)}
          onConverted={(_restaurantId) => {
            const fromStage = dndSheet.lead.stage;
            setLeads((prev) =>
              prev.map((l) =>
                l.id === dndSheet.lead.id
                  ? { ...l, stage: "ganado" }
                  : l,
              ),
            );
            setCounts((prev) => applyDropCounts(prev, fromStage, "ganado"));
            setDndSheet(null);
            showToast(t("dndToastMoved", { stage: stageLabel["ganado"] ?? "ganado" }), true);
          }}
        />
      )}
      {dndSheet?.kind === "lost" && (
        <DndLostReasonSheet
          lead={dndSheet.lead}
          onClose={() => setDndSheet(null)}
          onConfirmed={(lostReason) => {
            const fromStage = dndSheet.lead.stage;
            setLeads((prev) =>
              prev.map((l) =>
                l.id === dndSheet.lead.id
                  ? { ...l, stage: "perdido", lostReason }
                  : l,
              ),
            );
            setCounts((prev) => applyDropCounts(prev, fromStage, "perdido"));
            setDndSheet(null);
            showToast(
              t("dndToastMoved", { stage: stageLabel["perdido"] ?? "perdido" }),
              true,
            );
          }}
        />
      )}
    </div>
  );
}

// ── Sub-components ─────────────────────────────────────────────────────────

function StageChip({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={
        "flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors min-h-[36px] whitespace-nowrap " +
        (active
          ? "bg-terracotta text-white border-terracotta"
          : "bg-op-surface text-op-muted border-op-border hover:border-terracotta hover:text-op-text")
      }
    >
      {label}
      <span
        className={
          "font-mono tabular-nums " + (active ? "opacity-80" : "text-op-muted")
        }
      >
        {count}
      </span>
    </button>
  );
}

function GroupUnitsBadge({
  lead,
  t,
}: {
  lead: LeadCard;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: (key: string, vars?: Record<string, any>) => string;
}) {
  if (lead.unitNames.length > 0) {
    const first2 = lead.unitNames.slice(0, 2).join(", ");
    const rest = lead.unitNames.length - 2;
    const summary =
      rest > 0
        ? t("groupUnitsSummary", { first: first2, rest })
        : first2;
    const count = lead.unitNames.length;
    return (
      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
        <span className="text-xs text-op-muted truncate max-w-[140px]">{summary}</span>
        <span className="font-mono text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap">
          {t("groupUnitsCount", { count })}
        </span>
      </div>
    );
  }
  if (lead.unitsCount && lead.unitsCount > 1) {
    return (
      <span className="font-mono text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap">
        {t("groupUnitsCount", { count: lead.unitsCount })}
      </span>
    );
  }
  return null;
}

function LeadListCard({
  lead,
  relTime,
  stageLabel,
  t,
}: {
  lead: LeadCard;
  relTime: (d: Date | string | null) => string;
  stageLabel: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: (key: string, vars?: Record<string, any>) => string;
}) {
  const router = useRouter();
  const primaryContact = lead.contacts[0] ?? null;

  // Todo el card navega al lead — salvo que el toque haya sido en un
  // botón o link (WhatsApp, Llamar), que manejan lo suyo.
  function handleCardClick(e: React.MouseEvent) {
    if ((e.target as HTMLElement).closest("a,button")) return;
    navigateToLead(e.currentTarget as HTMLElement, lead.id, href => router.push(href));
  }

  function handleWhatsApp(e: React.MouseEvent) {
    e.preventDefault();
    if (!primaryContact?.phone) return;
    // Fire-and-forget: record activity
    fetch(`/api/crm/leads/${lead.id}/activities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "whatsapp", content: "WhatsApp tap" }),
    }).catch(() => {});
    openWhatsApp(primaryContact.phone);
  }

  return (
    <div data-testid="crm-lead-card" onClick={handleCardClick}
      className="rounded-2xl border border-op-border bg-op-surface p-4 space-y-3 cursor-pointer">
      {/* Header: name + priority dot + stage */}
      <div className="flex items-start justify-between gap-2">
        <Link
          href={`/comercial/crm/${lead.id}`}
          className="font-medium text-sm flex-1 min-w-0 hover:text-terracotta"
        >
          <span className="flex items-center gap-1.5">
            <span
              className={"w-2 h-2 rounded-full shrink-0 mt-0.5 " + priorityDot(lead.priority)}
              aria-hidden
            />
            <span className="truncate">{lead.name}</span>
          </span>
        </Link>
        <span
          className={
            "font-mono text-[10px] tracking-wide uppercase px-1.5 py-0.5 rounded shrink-0 " +
            stageColor(lead.stage)
          }
        >
          {stageLabel[lead.stage] ?? lead.stage}
        </span>
      </div>

      {/* Group units summary */}
      <LeadOriginBadge lead={lead} />
      <GroupUnitsBadge lead={lead} t={t} />

      {/* City + last activity time */}
      <div className="flex items-center justify-between text-xs text-op-muted">
        {lead.city ? (
          <span>{lead.city.name}</span>
        ) : (
          <span>{lead.countryCode}</span>
        )}
        <span>
          {lead.lastActivityAt
            ? relTime(lead.lastActivityAt)
            : t("lastActivityNever")}
        </span>
      </div>

      {/* Action buttons */}
      {primaryContact && (
        <div className="flex gap-2">
          {primaryContact.phone && (
            <button
              onClick={handleWhatsApp}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#25D366]/10 text-[#128C7E] text-xs font-medium min-h-[44px] min-w-[44px] hover:bg-[#25D366]/20 transition-colors"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4">
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z" />
              </svg>
              {t("whatsappLabel")}
            </button>
          )}
          {primaryContact.phone && (
            <a
              href={`tel:${primaryContact.phone}`}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-op-bg border border-op-border text-xs font-medium min-h-[44px] min-w-[44px] hover:bg-op-surface transition-colors"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                <path d="M2 3a1 1 0 011-1h2.153a1 1 0 01.986.836l.74 4.435a1 1 0 01-.54 1.06l-1.548.773a11.037 11.037 0 006.105 6.105l.774-1.548a1 1 0 011.059-.54l4.435.74a1 1 0 01.836.986V17a1 1 0 01-1 1h-2C7.82 18 2 12.18 2 5V3z" />
              </svg>
              {t("callLabel")}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function KanbanColumn({
  stage,
  label,
  leads,
  relTime,
  t,
  kanbanColumnHeader,
  vacioConfirmado,
  isDragOver,
  onDragOverColumn,
  onDragLeaveColumn,
  onDropColumn,
  onCardDragStart,
  onCardDragEnd,
}: {
  stage: string;
  label: string;
  leads: LeadCard[];
  relTime: (d: Date | string | null) => string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: (key: string, vars?: Record<string, any>) => string;
  kanbanColumnHeader: string;
  /** ¿Hay una respuesta válida y vacía para el filtro? Sólo entonces se puede
   *  decir «no hay leads»; cargando o en error, la columna se queda callada. */
  vacioConfirmado: boolean;
  isDragOver: boolean;
  onDragOverColumn: (e: React.DragEvent) => void;
  onDragLeaveColumn: () => void;
  onDropColumn: () => void;
  onCardDragStart: (leadId: string) => void;
  onCardDragEnd: () => void;
}) {
  const router = useRouter();
  // Evita navegar cuando el click llega justo después de soltar un drag
  // (la mayoría de navegadores lo suprimen, pero no todos).
  const justDraggedRef = useRef(false);

  function handleCardClick(e: React.MouseEvent, leadId: string) {
    if (justDraggedRef.current) return;
    if ((e.target as HTMLElement).closest("a,button")) return;
    navigateToLead(e.currentTarget as HTMLElement, leadId, href => router.push(href));
  }

  return (
    <div
      className={
        "w-64 shrink-0 flex flex-col gap-2 rounded-xl p-1 transition-colors self-stretch min-h-[200px] " +
        (isDragOver ? "ring-2 ring-terracotta bg-terracotta/5" : "")
      }
      onDragOver={(e) => { e.preventDefault(); onDragOverColumn(e); }}
      onDragLeave={onDragLeaveColumn}
      onDrop={(e) => { e.preventDefault(); onDropColumn(); }}
    >
      {/* Column header */}
      <div
        className={
          "flex items-center justify-between px-3 py-2 rounded-xl shrink-0 " +
          stageColor(stage)
        }
      >
        <span className="text-xs font-semibold uppercase tracking-wide">
          {label}
        </span>
        <span className="font-mono text-xs">{kanbanColumnHeader}</span>
      </div>

      {/* Cards */}
      {leads.length === 0 ? (
        <div className="flex-1 text-xs text-op-muted text-center py-4">
          {vacioConfirmado ? t("emptyLeads") : ""}
        </div>
      ) : (
        leads.map((lead) => (
          <div
            key={lead.id}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              justDraggedRef.current = true;
              onCardDragStart(lead.id);
            }}
            onDragEnd={() => {
              // El click fantasma post-drag llega en el mismo tick — soltar el flag después.
              setTimeout(() => { justDraggedRef.current = false; }, 0);
              onCardDragEnd();
            }}
            onDragOver={(e) => e.preventDefault()}
            data-testid="crm-lead-card"
            onClick={(e) => handleCardClick(e, lead.id)}
            className="rounded-xl border border-op-border bg-op-surface p-3 space-y-2 cursor-grab active:cursor-grabbing active:opacity-50 select-none transition-opacity"
          >
            <Link
              href={`/comercial/crm/${lead.id}`}
              className="font-medium text-sm hover:text-terracotta flex items-center gap-1.5"
            >
              <span
                className={"w-2 h-2 rounded-full shrink-0 " + priorityDot(lead.priority)}
                aria-hidden
              />
              <span className="truncate">{lead.name}</span>
            </Link>
            <LeadOriginBadge lead={lead} />
            <GroupUnitsBadge lead={lead} t={t} />
            {lead.city && (
              <div className="text-xs text-op-muted">{lead.city.name}</div>
            )}
            <div className="text-xs text-op-muted">
              {lead.lastActivityAt
                ? relTime(lead.lastActivityAt)
                : t("lastActivityNever")}
            </div>
            {lead.contacts[0]?.phone && (
              <div className="flex gap-1.5">
                <KanbanWaButton
                  leadId={lead.id}
                  phone={lead.contacts[0].phone}
                  label={t("whatsappLabel")}
                />
                <a
                  href={`tel:${lead.contacts[0].phone}`}
                  className="px-2 py-1.5 rounded-lg bg-op-bg border border-op-border text-xs min-h-[44px] flex items-center"
                >
                  {t("callLabel")}
                </a>
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

function KanbanWaButton({
  leadId,
  phone,
  label,
}: {
  leadId: string;
  phone: string;
  label: string;
}) {
  function handleClick() {
    fetch(`/api/crm/leads/${leadId}/activities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "whatsapp", content: "WhatsApp tap" }),
    }).catch(() => {});
    openWhatsApp(phone);
  }

  return (
    <button
      onClick={handleClick}
      className="px-2 py-1.5 rounded-lg bg-[#25D366]/10 text-[#128C7E] text-xs min-h-[44px] flex items-center gap-1"
    >
      {label}
    </button>
  );
}

function Spinner() {
  return (
    <svg
      className="w-5 h-5 animate-spin text-op-muted"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
      />
    </svg>
  );
}
