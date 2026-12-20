"use client";
import { usePathname } from "next/navigation";
import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { useBatchedRefresh } from "@/lib/useBatchedRefresh";
import { useVisibleEventSource } from "@/lib/useVisibleEventSource";
import { useNewOrderChime } from "@/lib/kitchen/useNewOrderChime";
import type { Item } from "@/lib/rappi/payload";

export type Order = {
  notice: "expired" | "accepted" | "rejected" | "cancelled" | null;
  cancelledAt: string | null; cancellation: string | null; decisionActor: string | null;
  takenAt: string | null; rejectedAt: string | null;
  id: string; storeId: string; externalId: string | null; state: string; firstName: string | null;
  orderId: string | null; actedBy: string | null; lastError: string | null; rejection: string | null;
  createdAt: string; updatedAt: string; deadlineAt: string | null; placeAt: string | null;
  defaultMinutes: number; minMinutes: number | null; maxMinutes: number | null; cookingMinutes: number | null;
  attempt: string | null; retryAt: string | null; readyAttempts: number;
  deliveryMethod: string | null; paymentMethod: string | null; restaurantCash: boolean;
  partialItems: string[]; items: Item[];
  totals: { total_order: number; total_discounts?: number; other_totals?: { tip?: number }; charges?: { shipping?: number } } | null;
};
export type Batch = { orders: Order[]; next: string | null; now: string; restaurantId: string };
export const endpoint = "/api/operator/rappi/orders";
// Identificador aleatorio por instalación y comercio. Sólo evita mostrar
// el aviso propio. Nunca interviene en permisos ni se escribe en la URL.
const devices = new Map<string,string>();
export function device(restaurantId: string) {
  const key="mesapay.rappi.device."+restaurantId;
  const known=devices.get(key);
  if(known) return known;
  let id=crypto.randomUUID() as string;
  try {
    id=localStorage.getItem(key) || id;
    localStorage.setItem(key,id);
  } catch { /* con almacenamiento restringido dura esta pestaña */ }
  devices.set(key,id);
  return id;
}
export const due = (o: Order) => ["pending","unreadable"].includes(o.state) && !!o.deadlineAt;
export const needsHelp = (o: Order) => o.state.endsWith("_review") || ["taken","ready_manual","unreadable"].includes(o.state);
export const remaining = (o: Order, now: number) => o.deadlineAt ? Math.max(0, Math.ceil((Date.parse(o.deadlineAt) - now) / 1000)) : Infinity;
export function clock(seconds: number) {
  return Math.floor(seconds/60) + ":" + String(seconds%60).padStart(2,"0");
}

type Feed = {
  orders: Order[]; now: number; loading: boolean; offline: boolean; restaurantId: string;
  refresh: () => Promise<void>; chime: ReturnType<typeof useNewOrderChime>; urgent: Order[];
};
const Context = createContext<Feed | null>(null);
export const useFeed = () => useContext(Context);

export function RappiProvider({ slug, restaurantId, children }: { slug: string; restaurantId: string; children: ReactNode }) {
  const [data, setData] = useState<Order[] | null>(null);
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(0);
  const [denied, setDenied] = useState(false);
  const drift = useRef(0);
  const request = useRef<AbortController | null>(null);
  // El SSE puede entregar varios cambios juntos al volver a primer plano.
  // Terminar la lectura actual y agrupar el resto en una única lectura posterior.
  // El servidor rota el SSE cada 55 s. Sólo bloquear tras 8 s sin
  // recuperar los datos por HTTP. El POST siempre comprueba la versión.
  const lastTry = useRef(0);
  const failure = useRef<number | null>(null);
  const dirty = useRef(false);
  const refresh = useCallback(async function reload() {
    if (request.current && !request.current.signal.aborted) { dirty.current=true; return; }
    dirty.current=false;
    const ac = new AbortController();
    request.current = ac;
    const timeout = window.setTimeout(()=>ac.abort("timeout"),8000);
    const started = Date.now();
    lastTry.current=started;
    const all: Order[] = [];
    try {
      const active=endpoint+"?notices=1";
      let url: string | null = active;
      while (url) {
        const res = await fetch(url, { cache: "no-store", signal: ac.signal, headers: {"X-Rappi-Device":device(restaurantId)} });
        if ([401,403,404].includes(res.status)) { setDenied(true); setData([]); return; }
        if (!res.ok) throw new Error();
        const batch: Batch = await res.json();
        if (batch.restaurantId !== restaurantId) { setDenied(true); setData([]); return; }
        all.push(...batch.orders);
        drift.current = Date.parse(batch.now) - Date.now();
        url = batch.next ? active + "&cursor=" + encodeURIComponent(batch.next) : null;
      }
      if (ac.signal.aborted) return;
      setNow(Date.now() + drift.current);
      setData(all);
      failure.current=null;
      setOffline(false);
    } catch {
      if (!ac.signal.aborted || ac.signal.reason==="timeout") {
        failure.current ??= started;
        if(Date.now()-failure.current>=8000) setOffline(true);
      }
    } finally {
      clearTimeout(timeout);
      if (request.current===ac) {
        request.current=null;
        if (!ac.signal.aborted && dirty.current) void reload();
      }
    }
  }, [restaurantId]);
  const batch = useBatchedRefresh(refresh,slug,!denied);
  useVisibleEventSource("/api/tenant/" + slug + "/events", es => {
    es.addEventListener("message", event => {
      try { if (JSON.parse(event.data).type === "rappi.updated") batch(); } catch { /* trama incompleta */ }
    });
    es.addEventListener("error", () => { failure.current ??= Date.now(); });
  }, () => {
    // Nunca rehabilitar el diálogo con un GET iniciado antes del corte.
    request.current?.abort();
    void refresh();
  }, { enabled: !denied });
  useEffect(() => {
    if (denied) return;
    const first = window.setTimeout(refresh, 0);
    const fallback = window.setInterval(() => { if (!document.hidden) void refresh(); }, 20000);
    const tick = window.setInterval(() => {
      setNow(Date.now()+drift.current);
      if (!document.hidden && failure.current!==null) {
        const elapsed=Date.now()-failure.current;
        if(elapsed>=8000) setOffline(true);
        if(elapsed>=5000 && Date.now()-lastTry.current>=5000 && !request.current) void refresh();
      }
    },1000);
    return () => { clearTimeout(first); clearInterval(fallback); clearInterval(tick); request.current?.abort(); };
  }, [refresh, denied]);
  useEffect(() => {
    // Una reserva abandonada puede pasar a revisión sin evento SSE.
    const now = Date.now() + drift.current;
    const next = Math.min(...(data ?? []).flatMap(o => {
      if (!["taking","rejecting","notifying"].includes(o.state)) return [];
      return [o.retryAt, o.state==="notifying" ? null : o.deadlineAt]
        .flatMap(value=>value && Date.parse(value)>now ? [Date.parse(value)] : []);
    }));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(refresh, next-now+100);
    return ()=>clearTimeout(timer);
  },[data,refresh]);
  const orders = useMemo(() => (data ?? []).map(o => due(o) && !remaining(o,now) ? { ...o, state:"expired", notice:"expired" as const } : o)
    .sort((a,b) => (due(a)?remaining(a,now):Infinity)-(due(b)?remaining(b,now):Infinity)), [data,now]);
  const urgent = orders.filter(o => due(o) || needsHelp(o) || o.notice);
  const chime = useNewOrderChime({ board: "rappi", scope: slug, itemIds: urgent.filter(o=>due(o) || needsHelp(o)).map(o => o.id) });
  return <Context.Provider value={denied ? null : { orders, now, urgent, offline, loading: !data, restaurantId, refresh, chime }}>
    {children}
  </Context.Provider>;
}

export function RappiBadge() {
  const feed = useFeed();
  return feed?.urgent.length ? <span className="rp-badge">{feed.urgent.length}</span> : null;
}

export function Sound() {
  const t = useTranslations("rappi");
  const chime = useFeed()?.chime;
  const k = useTranslations("kitchen");
  if (!chime) return null;
  if (!chime.supported) return <span>{k("soundUnsupported")}</span>;
  const label = t(chime.needsUnlock ? "soundBlocked" : chime.enabled ? "soundOn" : "soundOff");
  return <button type="button" className={"rp-sound"+(chime.needsUnlock?" locked":"")} aria-label={label} title={label} aria-pressed={chime.enabled && !chime.needsUnlock}
    onClick={chime.needsUnlock ? chime.unlock : chime.toggle}>
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path d="M3 9h4l5-4v14l-5-4H3z" strokeLinejoin="round"/>
      <path d={chime.enabled && !chime.needsUnlock ? "M16 8q4 4 0 8M19 5q7 7 0 14" : "M16 9l6 6m0-6-6 6"}/>
    </svg>
    <span>{chime.needsUnlock ? label : k(chime.enabled ? "soundOn" : "soundOff")}</span>
  </button>;
}

export function RappiBanner() {
  const station=["/operator/kitchen","/operator/bar"].includes(usePathname());
  const feed = useFeed();
  const t = useTranslations("rappi");
  if (!feed || (!feed.urgent.length && !feed.offline)) return null;
  const changes = feed.urgent.filter(o=>o.notice);
  const first = feed.urgent.find(o=>due(o) || needsHelp(o));
  const latest = changes[0];
  const title = latest?.notice==="cancelled" ? t("noticeCancelled") : latest?.notice==="expired" ? t("noticeExpired") :
    latest ? t(latest.notice==="accepted"?"noticeAccepted":"noticeRejected",{name:latest.decisionActor ?? t("automatic")}) : "";
  const seconds = first && due(first) ? remaining(first, feed.now) : null;
  const soon = seconds !== null && seconds <= 60;
  return <aside className={"rp-banner print:hidden" + (soon ? " is-late" : "")} data-testid="rappi-alert">
    <Link href="/operator/rappi" prefetch={false} onClick={()=>window.dispatchEvent(new Event("rappi.inbox"))}>
      <strong role="status">{feed.offline ? t("offline") : first ? t("new",{n:feed.urgent.filter(o=>due(o)||needsHelp(o)).length}) : t("brand")}
        {soon && <span> · {t("soon")}</span>}</strong>
      {seconds !== null && <time>{clock(seconds)}</time>}
      {latest && <span role="status" className="rp-update">
        {latest.externalId && "#"+latest.externalId+" · "}{title}
        {changes.length>1 && " · "+t("noticeCount",{n:changes.length})}
      </span>}
      <span className="rp-banner-open">{t("open")}</span><span aria-hidden>→</span>
    </Link>
    {feed.offline ? <button type="button" className="rp-sound" onClick={feed.refresh}>{t("retry")}</button> : !station && <Sound />}
  </aside>;
}
