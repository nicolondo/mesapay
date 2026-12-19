"use client";
import { useState } from "react";
import { useTranslations } from "next-intl";
import type { Item } from "@/lib/rappi/payload";
import { Dialog } from "./Dialog";
import { device, useFeed, due, clock, remaining, endpoint, type Order } from "./live";

export type Choice = "accept"|"reject"|"ready"|"check"|"discard"|"sync"|"yesTake"|"noTake"|"yesReject"|"noReject"|"yesReady"|"noReady";
export const reasons = ["ITEM_STOCKOUT","ITEM_NOT_FOUND","STORE_CLOSED","POS_OFFLINE","POS_INTERNAL_ERROR",
  "INTEGRATOR_ERROR","ORDER_CHARGES_INCORRECT","ORDER_DISCOUNTS_INCORRECT","OUTSIDE_DELIVERY_AREA",
  "CUSTOMER_INFO_INCORRECT","DELIVERY_METHOD_NOT_SUPPORTED","ORDER_TOTAL_INCORRECT","ITEM_PRICE_INCORRECT"];

function flatten(items: Item[]): Item[] {
  return items.flatMap(i => [i,...flatten(i.subitems)]);
}
function amounts(form: FormData, suffix = "") {
  return { received_value: Number(form.get("received"+suffix)), expected_value: Number(form.get("expected"+suffix)) };
}
function rejection(form: FormData, lines: Item[]) {
  const reason = String(form.get("reason"));
  const picked = form.getAll("line").map(index => ({ line: lines[Number(index)], index: String(index) }));
  let additional_info: object = {};
  if (reason.startsWith("ITEM_")) {
    if (!picked.length) return null;
    if (reason === "ITEM_PRICE_INCORRECT") {
      additional_info = { offending_items: picked.map(({line,index}) => ({
        identifier: line.id || line.sku, identity_type: line.id ? "RAPPI" : "SKU", ...amounts(form,index),
      })) };
    } else {
      const byId = picked.every(p => p.line.id);
      if (!byId && !picked.every(p => p.line.sku)) return null;
      additional_info = { items: picked.map(({line}) => byId ? line.id : line.sku), identity_type: byId ? "RAPPI" : "SKU" };
    }
  } else if (reason === "ORDER_TOTAL_INCORRECT") additional_info = amounts(form);
  else if (reason === "DELIVERY_METHOD_NOT_SUPPORTED") additional_info = {
    received_value: form.get("method"), available_options: String(form.get("available")).split(",").map(x=>x.trim()).filter(Boolean),
  };
  return { reason, additional_info };
}

export function Decision({ order: o, choice, close, report }: {
  order: Order; choice: Choice; close: () => void; report: (message: string, warning: boolean) => void;
}) {
  const feed = useFeed()!;
  const t = useTranslations("rappi");
  const min = o.minMinutes || 1, max = o.maxMinutes || 360;
  const [minutes, setMinutes] = useState(String(Math.max(min,Math.min(max,o.defaultMinutes))));
  const [reason,setReason] = useState("");
  const [selected,setSelected] = useState<number[]>([]);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const lines = flatten(o.items);
  const expired = due(o) && !remaining(o,feed.now);
  const changed = feed.orders.find(row => row.id === o.id)?.updatedAt !== o.updatedAt;
  const resolving = choice.startsWith("yes") || choice.startsWith("no");
  const label = choice === "accept" ? "confirmAccept" : choice === "reject" ? "confirmReject" : resolving ? "confirm" : choice;
  async function submit(form: FormData) {
    if (changed || expired || feed.offline) return;
    const rejected = choice === "reject" && rejection(form, lines);
    if (rejected === null) { setError("selectItem"); return; }
    const body = resolving ? { action: "resolve", attempt: o.attempt, confirmed: choice.startsWith("yes") }
      : { action: choice, minutes: Number(minutes), rejection: rejected, attempt: o.attempt };
    setBusy(true);
    try {
      const res = await fetch(endpoint + "/" + o.id, { method: "POST", headers: {
        "content-type":"application/json","X-Rappi-Version":o.updatedAt,"X-Rappi-Device":device(feed.restaurantId),
      }, body: JSON.stringify(body) });
      const data = await res.json();
      if (res.ok) report(t(data.state), false);
      else if (res.status === 400) { setError("invalid"); return; }
      else report(t(["inconclusive","rappi_not_configured","conflict","expired","in_flight"].includes(data.error) ? data.error : "error"), true);
      close();
    } catch { setError("error"); }
    finally { setBusy(false); await feed.refresh(); }
  }
  function prices(value?: number, suffix="") {
    return <div className="rp-pair">
      <label>{t("received")}<input name={"received"+suffix} type="number" step="0.01" required min="0" defaultValue={value}/></label>
      <label>{t("expected")}<input name={"expected"+suffix} type="number" step="0.01" required min="0" /></label>
    </div>;
  }
  return <Dialog title={t(choice)} close={close} busy={busy} submit={submit} footer={<>
    <button type="button" className="rp-btn" disabled={busy} onClick={close}>{t("cancel")}</button>
    <button type="submit" className={"rp-btn " + (choice==="reject"||choice==="discard" ? "danger" : "primary")}
      disabled={busy || changed || expired || feed.offline || (choice==="reject" && !reason)}>{t(busy ? "checking" : label)}</button>
  </>}>
    <div className="rp-row"><b>{o.externalId ? t("brand")+" #"+o.externalId : t("noId")}</b>
      {due(o) && <time className="rp-time">{clock(remaining(o,feed.now))}</time>}</div>
    {choice === "accept" && <>
      <p>{t("acceptHint")}</p>
      <label>{t("prepare")}<input type="number" inputMode="numeric" className="rp-min" required value={minutes}
        min={min} max={max} onChange={e=>setMinutes(e.target.value)}/></label>
      <div className="rp-quick">{[...new Set([min,10,15,20,30,45,max].filter(n=>n>=min && n<=max && n<=60))].sort((a,b)=>a-b)
        .map(n=><button type="button" aria-pressed={Number(minutes)===n} className="rp-btn" key={n} onClick={()=>setMinutes(String(n))}>{t("minutes",{n})}</button>)}</div>
      <small>{t("limits",{min,max})}</small>
    </>}
    {choice==="reject" && <>
      <label>{t("reason")}<select name="reason" value={reason} required onChange={e=>{setReason(e.target.value); setError("");}}>
        <option value="">{t("choose")}</option>{reasons.map(r=><option key={r} value={r} disabled={r.startsWith("ITEM_") && !lines.some(item=>item.sku || item.id)}>{t(r)}</option>)}
      </select></label>
      {reason.startsWith("ITEM_") && <fieldset><legend>{t("affected")}</legend>
        {lines.map((line,index)=><div key={index}><label className="rp-check">
          <input type="checkbox" name="line" value={index} disabled={!line.id && !line.sku} checked={selected.includes(index)}
            onChange={e=>setSelected(e.target.checked ? [...selected,index] : selected.filter(i=>i!==index))}/>
          {line.name}</label>
          {selected.includes(index) && reason==="ITEM_PRICE_INCORRECT" && prices(line.price,String(index))}
        </div>)}
        {!lines.length && <p>{t("noItems")}</p>}
      </fieldset>}
      {reason==="ORDER_TOTAL_INCORRECT" && prices(o.totals?.total_order)}
      {reason==="DELIVERY_METHOD_NOT_SUPPORTED" && <>
        <label>{t("received")}<input name="method" required defaultValue={o.deliveryMethod ?? ""}/></label>
        <label>{t("available")}<input name="available" required /></label>
      </>}
    </>}
    {resolving && <p>{t("auditWarning")}</p>}
    {choice==="ready" && <p>{t("readyHint")}</p>}
    {choice==="discard" && <p>{t("missingHint")}</p>}
    {choice==="sync" && <p>{t("takenHint")}</p>}
    {choice==="check" && <p>{t("reviewHint")}</p>}
    {!busy && (expired || changed || error || feed.offline) && <p className="rp-warning" role="alert">{t(expired ? "expired" : changed ? "conflict" : error || "offline")}
      {feed.offline && <button type="button" className="rp-link" onClick={feed.refresh}>{t("retry")}</button>}</p>}
  </Dialog>;
}
