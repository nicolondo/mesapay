"use client";
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";

type Notice = {
  externalId: string; orderId: string; cancelledAt: string;
  order: { items: { station: string; barSubStation: string | null; nameSnapshot: string; qty: number }[] };
};

export function RappiCancellations({ slug, station, sub }: { slug: string; station: string; sub: string | null }) {
  const t = useTranslations("rappi");
  const locale = useLocale() as Locale;
  const [rows,setRows] = useState<Notice[]>([]);
  const [offline,setOffline] = useState(false);
  const key = ["rappi.cancelled",slug,station,sub].join(":");
  useEffect(()=>{
    let active: AbortController | undefined;
    async function load() {
      active?.abort();
      const ac = active = new AbortController();
      try {
        const res = await fetch("/api/operator/rappi/cancellations",{cache:"no-store",signal:ac.signal});
        if (!res.ok) throw new Error();
        const { now,cancellations }: { now:string; cancellations:Notice[] } = await res.json();
        if (ac.signal.aborted) return;
        let seen: string[] = [];
        try { seen = JSON.parse(localStorage.getItem(key) || "[]"); } catch { /* privado */ }
        setOffline(false);
        setRows(cancellations.filter(c=>Date.parse(now)-Date.parse(c.cancelledAt)<43200000 && !seen.includes(c.orderId)));
      } catch { if (!ac.signal.aborted) setOffline(true); }
    }
    void load();
    window.addEventListener("rappi.cancelled",load);
    const timer = window.setInterval(()=>{ if (!document.hidden) void load(); },30000);
    return ()=>{ active?.abort(); window.removeEventListener("rappi.cancelled",load); clearInterval(timer); };
  },[key]);
  function ack(id: string) {
    setRows(prev=>prev.filter(c=>c.orderId!==id));
    try {
      const seen: string[] = JSON.parse(localStorage.getItem(key) || "[]");
      localStorage.setItem(key,JSON.stringify([id,...seen.slice(0,49)]));
    } catch { /* privado */ }
  }
  return <>
    {offline && <p role="alert" className="p-3 font-bold text-red-700">{t("offline")}</p>}
    <div className="sticky top-0 z-30 shrink-0 max-h-[50dvh] overflow-y-auto empty:hidden">{rows.map(c=>{
      const items = c.order.items.filter(i=>i.station===station && (!sub || sub===i.barSubStation));
      return items.length ? <aside key={c.orderId} role="alert" className="m-3 flex flex-wrap items-center justify-between gap-4 rounded-xl bg-red-800 p-5 text-white">
        <div>
          <strong className="text-xl">{t("cancelledTitle",{id:c.externalId})}</strong>{" "}
          <time className="whitespace-nowrap">{formatDate(c.cancelledAt,{locale,dateStyle:undefined,timeStyle:"short"})}</time>
          <p className="font-bold">{t("stopPrep")}</p>
          <p>{items.map(i=>i.qty+" × "+i.nameSnapshot).join(" · ")}</p>
        </div>
        <button onClick={()=>ack(c.orderId)} className="rounded-lg border border-white px-4 py-3 font-semibold">{t("ack")}</button>
      </aside>:null;
    })}</div>
  </>;
}
