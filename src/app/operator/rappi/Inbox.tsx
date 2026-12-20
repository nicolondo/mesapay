"use client";

import { useRef, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, formatMoney } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import type { Item } from "@/lib/rappi/payload";
import { Icon } from "@/components/ui/Icon";
import { useFeed, clock, remaining, due, needsHelp, endpoint, Sound, type Order, type Batch } from "./live";
import { Decision, type Choice } from "./Decision";

type Open = (order: Order, action: Choice) => void;

function Lines({ lines, money, multiplier=1, path="", history, id }: {
  lines: Item[]; money: (n: number) => string; multiplier?:number; path?:string; history: boolean; id:string;
}) {
  const t = useTranslations("rappi");
  return <ul className={path ? "rp-sub" : "rp-lines"}>{lines.map((item,i)=>
    <li key={i}>
      <div className="rp-row">
        <span><b>{multiplier * item.quantity} × </b>{item.name}</span>
        <span className="rp-money">{money(item.price * multiplier * item.quantity)}</span>
      </div>
      {item.comments && <p className="rp-note">{item.comments}</p>}
      {!item.mapped && !history && <Link prefetch={false} href={"/operator/rappi/equivalencias#"+id+":"+path+i} className="rp-unmapped">{t("unmapped")} ↗</Link>}
      {!!item.subitems.length && <Lines lines={item.subitems} id={id} path={path+i+"."} multiplier={multiplier*item.quantity} money={money} history={history}/>}
    </li>)}</ul>;
}

const cancelReason: Record<string,string> = {
  cancel_by_user:"noticeUser", cancel_by_application_user:"noticeUser",
  canceled_with_charge:"noticeCharge", cancel_by_support_with_charge:"noticeCharge", cancel_by_sk_with_charge:"noticeCharge",
  cancel_without_charges:"noticeNoCharge", cancel_by_support:"noticeSupport",
  canceled_by_fraud_automation:"noticeFraud", canceled_store_closed:"STORE_CLOSED",
};

function Notice({order:o,history}:{order:Order;history:boolean}) {
  const feed=useFeed()!;
  const t=useTranslations("rappi");
  const locale=useLocale() as Locale;
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const kind=history ? o.state : o.notice;
  const name=o.decisionActor || o.actedBy || t("automatic");
  const [title,reason,at] = kind==="cancelled" ? [t("noticeCancelled"),t(cancelReason[o.cancellation ?? ""] ?? "noticeOther"),o.cancelledAt]
    : kind==="expired" ? [t("noticeExpired"),t(!o.items?.length?"noticeBroken":"noticeExpiry"),o.deadlineAt]
    : kind==="rejected" ? [t("noticeRejected",{name}),o.rejection && t(o.rejection),o.rejectedAt]
    : kind==="accepted" ? [t("noticeAccepted",{name}),t(o.state==="ready"?"noticeReady":"noticeTake"),o.takenAt]
    : [];
  if (!title) return null;

  async function ack() {
    setBusy(true);
    try {
      const result=await fetch(endpoint+"/"+o.id,{method:"POST",headers:{
        "Content-Type":"application/json","X-Rappi-Version":o.updatedAt,
      },body:JSON.stringify({action:"ack",notice:kind})});
      if(!result.ok) setError(t(result.status===409?"conflict":"error"));
    } catch {setError(t("error"));}
    finally {await feed.refresh();setBusy(false);}
  }
  return <div className={"rp-notice"+(kind==="accepted"?" taken":"")}>
    <strong>{title}</strong>
    <p>{reason}</p>
    <div className="rp-row">
      {at && <time dateTime={at}>{formatDate(at,{locale,dateStyle:"short",timeStyle:"short"})}</time>}
      {!history && <button type="button" className="rp-btn" title={t("ackHint")} disabled={busy || feed.offline} onClick={ack}>{t("ack")}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function OrderCard({ order:o, currency, history, open }: { order: Order; currency: string; history: boolean; open: Open }) {
  const t = useTranslations("rappi");
  const locale = useLocale() as Locale;
  const feed = useFeed()!;
  const [code,setCode] = useState("");
  const [failed,setFailed] = useState(false);
  const [loading,setLoading] = useState(false);
  const money = (n: number) => formatMoney(Math.round(n*100),{ locale,currency,fractionDigits:"auto" });
  const seconds = remaining(o,feed.now);
  const state = o.state;
  const kind = state === "take_review" ? "Take" : state === "reject_review" ? "Reject" : "Ready";
  const review = state.endsWith("_review") || state==="ready_manual";
  const hint = state==="unreadable" ? (o.externalId ? "brokenHint" : "missingHint") :
    state==="taken" ? "takenHint" : state==="ready_manual" ? "manualHint" : review ? "reviewHint" : null;
  const name = (key:string|null) => key && (["cash","cc","pickup","delivery","marketplace"].includes(key) ? t(key) : key);
  const button = (action: Choice, variant="") => <button type="button" className={"rp-btn "+variant} disabled={feed.offline}
    onClick={()=>open(o,action)}>{t(action)}</button>;
  const extras = [["shipping",o.totals?.charges?.shipping],["tip",o.totals?.other_totals?.tip]] as const;
  const [expanded,setExpanded]=useState(true);
  async function handoff() {
    setLoading(true);
    try {
      const r = await fetch(endpoint+"/"+o.id,{cache:"no-store"});
      if(!r.ok) throw new Error();
      setCode((await r.json()).code); setFailed(false);
    } catch {setFailed(true);} finally {setLoading(false);}
  }
  return <article data-testid="rappi-order" data-state={state} className={"rp-card " + (due(o) && seconds<=60 ? "late" : needsHelp(o) ? "review" : "")}>
    <header>
      <div className="rp-row">
        <strong className="rp-code">{o.externalId ? "#"+o.externalId : t("noId")}</strong>
        {!history && due(o) ? <time className="rp-time" aria-label={t("remaining")}>{clock(seconds)}</time> :
          <span className="rp-state">{t(state)}</span>}
      </div>
      <div className="rp-meta">{[o.firstName,t("store",{id:o.storeId})].filter(Boolean).join(" · ")} ·{" "}
        <time className="whitespace-nowrap">{formatDate(o.createdAt,{locale,dateStyle:history?"short":undefined,timeStyle:"short"})}</time></div>
      {o.placeAt && state==="scheduled" && <strong>{o.placeAt}</strong>}
      <div className="rp-method">{[name(o.deliveryMethod),name(o.paymentMethod)].filter(Boolean).join(" · ")}</div>
    </header>
    <Notice order={o} history={history}/>
    {state==="unreadable" && !history && <strong>{t("unreadable")}</strong>}
    {hint && !history && <p className="rp-warning">{t(hint)}</p>}
    {o.restaurantCash && !["cancelled","expired","rejected"].includes(state) && <p className="rp-warning">{t("restaurantCash")}</p>}
    {o.partialItems.map((s,i)=><p key={i}>{s}</p>)}
    {!history && state==="pending" && <button className="rp-link rp-detail" type="button" aria-expanded={expanded}
      onClick={()=>setExpanded(!expanded)}>{t("lineDetails")} <span aria-hidden>{expanded?"−":"+"}</span></button>}
    {(state!=="pending" || expanded) && <Lines id={o.id} lines={o.items ?? []} money={money} history={history}/>}
    {o.totals && <div className="rp-totals">
      {typeof o.totals.total_discounts==="number" && o.totals.total_discounts>0 && <div className="rp-row">
        <small>{t("discountInfo")}</small><span className="rp-money">{money(o.totals.total_discounts)}</span>
      </div>}
      <div className="rp-row"><strong>{t("total")}</strong><strong className="rp-money">{money(o.totals.total_order)}</strong></div>
    </div>}
    {expanded && extras.some(([,n])=>typeof n==="number" && n>0) && <div className="rp-extras">
      <strong>{t(o.deliveryMethod==="marketplace" ? "insideTotal":"outsideTotal")}</strong>
      {extras.map(([label,n])=>typeof n==="number" && n>0 ? <div className="rp-row" key={label}>
        <span>{t(label)}</span><span className="rp-money">{money(n)}</span>
      </div>:null)}
    </div>}
    {history && (o.actedBy || o.orderId) && <small>{t("actor",{name:o.actedBy || t("automatic")})}</small>}
    {["accepted","ready"].includes(state) && <div>
      {code ? <strong>{t("code")} · {code}</strong> :
        <button type="button" disabled={loading} onClick={handoff} className="rp-link">{t("handoff")}</button>}
      {failed && <p role="alert">{t("error")}</p>}
    </div>}
    {!history && <div className="rp-actions rp-decide">
      {state==="pending" && <>{button("reject","negative")}{button("accept","primary")}</>}
      {state==="accepted" && button("ready","primary")}
      {state==="taken" && button("sync","primary")}
      {state==="unreadable" && !!o.deadlineAt && (o.externalId ? button("reject","negative") : button("discard"))}
      {review && <>{button("check","primary")}{button(("yes"+kind) as Choice)}
        {state!=="ready_manual" && button(("no"+kind) as Choice)}</>}
    </div>}
  </article>;
}

function History({currency,open,tenant}:{currency:string; open:Open; tenant:string}) {
  const t = useTranslations("rappi");
  const locale = useLocale() as Locale;
  const feed=useFeed()!;
  const version=feed.loading ? null : feed.orders.map(o=>o.id+o.updatedAt+o.state).join();
  const [pages,setPages]=useState(1);
  const [retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(true);
  const [failed,setFailed]=useState(false);
  const [result,setResult]=useState<{rows:Order[];next:string|null}>({rows:[],next:null});
  const loaded=useRef<{version:string;rows:Order[];next:string|null;pages:number}|null>(null);

  // Mantener la profundidad de lectura ante rappi.updated, aun cuando la
  // primera consulta de pedidos activos termina después del historial.
  useEffect(()=>{
    if(version===null) return;
    const ac=new AbortController();
    async function read() {
      setBusy(true);
      try {
        const prev=loaded.current;
        const append=prev && prev.version===version;
        const rows=append ? [...prev.rows] : [];
        let cursor=append ? prev.next : "";
        let count=append ? prev.pages : 0;
        while(cursor!==null && count<pages) {
          const res=await fetch(endpoint+"?history=1&cursor="+encodeURIComponent(cursor),{cache:"no-store",signal:ac.signal});
          if(!res.ok) throw new Error();
          const batch:Batch=await res.json();
          if(batch.restaurantId!==tenant || batch.next===cursor) throw new Error();
          rows.push(...batch.orders);
          cursor=batch.next;
          count++;
        }
        if(ac.signal.aborted || version===null) return;
        loaded.current={version,rows,next:cursor,pages:count};
        setResult(loaded.current);
        setFailed(false);
      } catch {if(!ac.signal.aborted) setFailed(true);}
      finally {if(!ac.signal.aborted) setBusy(false);}
    }
    const timer=setTimeout(()=>void read(),0);
    return ()=>{ clearTimeout(timer); ac.abort(); };
  },[pages,tenant,version,retry]);
  const {rows,next}=result;
  const date = (value:string|number) => formatDate(value,{locale,dateStyle:"medium",timeStyle:undefined});
  const today = date(feed.now);
  const groups = new Map<string, Order[]>();
  for (const row of rows) {
    const day = date(row.createdAt);
    const group = groups.get(day) ?? [];
    group.push(row);
    groups.set(day, group);
  }
  return <>
    {Array.from(groups).map(([day,orders])=>
      <section key={day}><h2>{day===today?t("today"):day}</h2>
        <div className="rp-grid">{orders?.map(o=><OrderCard key={o.id} order={o} open={open} history currency={currency}/>)}</div>
      </section>)}
    {failed && <p role="alert">{t("error")}</p>}
    {(failed || next!==null) && <button className="rp-btn" disabled={busy} onClick={()=>failed?setRetry(n=>n+1):setPages(n=>n+1)}>{t(busy?"checking":failed?"retry":"more")}</button>}
    {!busy && next===null && !rows.length && <p>{t("noHistory")}</p>}
  </>;
}

export function Inbox({ currency }: { currency:string }) {
  const t = useTranslations("rappi");
  const feed = useFeed();
  const k=useTranslations("kitchen");
  const [history,setHistory] = useState(false);
  const [dialog,setDialog] = useState<{order:Order; choice:Choice}|null>(null);
  const [message,setMessage] = useState("");
  const [warning,setWarning] = useState(false);
  useEffect(()=>{
    function showCurrent() {
      setHistory(false);
      setMessage("");
      document.querySelector(".rp-inbox-head")?.scrollIntoView({block:"start"});
    }
    window.addEventListener("rappi.inbox",showCurrent);
    return ()=>window.removeEventListener("rappi.inbox",showCurrent);
  },[]);
  if (!feed) return <p className="p-5">{t("noAccess")}</p>;
  const open: Open = (order,choice)=>{setMessage(""); setDialog({order,choice});};
  const group = (o:Order) => needsHelp(o) ? "attention" : o.notice ? "notices" : o.state==="pending" ? "waiting" : o.state==="scheduled" ? "scheduled" : "preparing";
  return <div className="rp-page">
    <header className="rp-row rp-head rp-inbox-head">
      <h1>{t("inbox")}</h1>
      <div className="rp-actions">{!feed.urgent.length && !feed.offline && <Sound/>}
        {feed.chime.supported && <button type="button" className="rp-btn" onClick={feed.chime.test}>{k("soundTest")}</button>}
        <Link className="rp-btn" prefetch={false} href="/operator/rappi/equivalencias"><Icon name="menu"/>{t("map")}</Link></div>
    </header>
    <nav className="rp-tabs">
      <button aria-pressed={!history} onClick={()=>setHistory(false)}>{t("active")} <b>{feed.orders.length}</b></button>
      <button aria-pressed={history} onClick={()=>setHistory(true)}>{t("history")}</button>
    </nav>
    {message && <div role={warning?"alert":"status"} className={"rp-message rp-row"+(warning?" issue":"")}>{message}<button type="button" aria-label={t("close")} onClick={()=>setMessage("")}><Icon name="close"/></button></div>}
    {feed.offline && <p role="alert" className="rp-warning">{t("offline")} <button className="rp-link" onClick={feed.refresh}>{t("retry")}</button></p>}
    {history ? <History key={feed.restaurantId} currency={currency} open={open} tenant={feed.restaurantId}/> : <>
      {["waiting","attention","notices","preparing","scheduled"].map(key=>{
        const orders = feed.orders.filter(o=>group(o)===key);
        return orders.length ? <section key={key}>
          <h2>{t(key)} <span>{orders.length}</span></h2>
          <div className="rp-grid">{orders.map(o=><OrderCard key={o.id} order={o} open={open} currency={currency} history={false}/>)}</div>
        </section> : null;
      })}
      {!feed.orders.length && <div className="rp-empty"><Icon name="orders" width={36} height={36}/>
        <h2>{t(feed.loading?"loading":"empty")}</h2><p>{t("wait")}</p></div>}
    </>}
    {dialog && <Decision {...dialog} close={()=>setDialog(null)} report={(text,warn)=>{setMessage(text);setWarning(warn);}}/>}
  </div>;
}
