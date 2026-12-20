"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Dialog } from "../Dialog";
import { useFeed } from "../live";

type By = "id" | "sku" | "name";
type Kind = "product" | "topping";
type Suggestion = { key: string; kind: Kind; id?: string; sku?: string; name: string; parent?: string; menuItemId?: string };
type Mapping = { id: string; kind: Kind; by: By; value: string; menuItemId: string; modifierId?: string; optionLabel?: string };
type Menu = { id: string; name: string; modifiers: { id: string; label: string; opts: { label: string }[] }[] };
type Data = { selected: string|null; requiresParent:boolean; mappings: Mapping[]; menu: Menu[]; pending: Suggestion[] };
type Selection = { requiresParent?:boolean; item?: Suggestion; current?: Mapping; remove?: boolean };
const url = "/api/operator/rappi/mappings";
const keys: By[] = ["id","sku","name"];

function normalize(value:string) {
  return value.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase().trim();
}

function DishPicker({menu,selected,choose,locked}:{menu:Menu[];selected?:Menu;choose:(id:string)=>void;locked:boolean}) {
  const t=useTranslations("rappi");
  const [query,setQuery]=useState("");
  const [limit,setLimit]=useState(8);
  const matches=menu.filter(m=>normalize(m.name).includes(normalize(query)));
  if(selected) return <div className="rp-picker">
    <small>{t("menu")}</small>
    <strong>{selected.name}</strong>
    {!locked && <button type="button" className="rp-link" onClick={()=>choose("")}>{t("differentDish")}</button>}
  </div>;
  return <div className="rp-picker">
    <label>{t("menu")}<input type="search" placeholder={t("searchDish")} value={query}
      onChange={e=>{setQuery(e.target.value);setLimit(8);}}/></label>
    <div className="rp-results">
      {matches.slice(0,limit).map(m=>
        <button key={m.id} type="button" onClick={()=>choose(m.id)}>{m.name}</button>)}
      {!matches.length && <p role="status">{t("noResults")}</p>}
      {matches.length>limit && <button className="rp-link" type="button" onClick={()=>setLimit(n=>n+8)}>{t("nextDishes")}</button>}
    </div>
  </div>;
}

function Editor({ data, selection: { item, current, remove, requiresParent }, close, saved }: {
  data: Data; selection: Selection; close: () => void; saved: () => void;
}) {
  const t = useTranslations("rappi");
  const [kind, setKind] = useState<Kind>(current?.kind ?? item?.kind ?? "product");
  const [by, setBy] = useState<By>(current?.by ?? keys.find(k=>item?.[k]) ?? "id");
  const [target, setTarget] = useState(current?.menuItemId ?? item?.menuItemId ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const topping = kind==="topping";
  const menu = data.menu.find(m=>m.id===target);
  const opts = menu?.modifiers.flatMap(m=>m.opts.map(o=>({
    value: JSON.stringify([m.id,o.label]), label: m.label+" · "+o.label,
  }))) ?? [];
  async function submit(form: FormData) {
    if (!remove && !menu) return;
    const value = String(form.get("value") ?? "").trim();
    if (!current && data.mappings.some(m=>m.kind===kind && m.by===by && m.value===value && (!topping || m.menuItemId===target))) {
      setError(t("exists")); return;
    }
    setBusy(true);
    try {
      const [modifierId,optionLabel] = JSON.parse(String(form.get("opt") || "[]"));
      const result = remove && current ? await fetch(url+"?id="+encodeURIComponent(current.id), { method:"DELETE" }) :
        await fetch(url,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({
          kind, by, value, menuItemId:target, modifierId, optionLabel,
        })});
      if (!result.ok) throw new Error();
      saved();
    } catch { setBusy(false); setError(t("error")); }
  }
  return <Dialog title={t(remove?"removeMap":current?"edit":"newMap")} busy={busy} close={close} submit={submit}
    footer={<><button type="button" className="rp-btn" disabled={busy} onClick={close}>{t("cancel")}</button>
      <button type="submit" className={"rp-btn "+(remove?"danger":"primary")} disabled={busy || (!remove && !menu)}>{t(remove?"remove":"save")}</button></>}>
    {remove ? <><strong>{current?.value} → {menu?.name} {current?.optionLabel}</strong><p>{t("removeHint")}</p></> :
      <>
        {requiresParent && <p className="rp-warning">{t("firstMap")}</p>}
        {item && <strong>{item.name}</strong>}
        {item || current ? <p>{t(kind)}</p> : <div className="rp-actions">{(["product","topping"] as const).map(k=>
          <button type="button" className="rp-btn" key={k} aria-pressed={kind===k} onClick={()=>setKind(k)}>{t(k)}</button>)}</div>}
        <label>{t("source")}<select disabled={!!current} value={by} onChange={e=>setBy(e.target.value as By)}>
          {keys.filter(k=>!item || item[k]).map(k=><option value={k} key={k}>{t(k)}</option>)}
        </select></label>
        <label>{t("value")}<input required key={by} name="value" defaultValue={current?.value ?? item?.[by]} readOnly={!!current || !!item}/></label>
        <DishPicker menu={data.menu} selected={menu} locked={topping && (!!current || !!item)} choose={setTarget}/>
        {topping && <label>{t("modifier")}<select required key={target} name="opt" defaultValue={current?JSON.stringify([current.modifierId,current.optionLabel]):""}>
          <option value="">{t("choose")}</option>{opts.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}
        </select></label>}
      </>}
    {error && <p role="alert" className="rp-warning">{error}</p>}
  </Dialog>;
}

export default function Equivalencias() {
  const t = useTranslations("rappi");
  const feed = useFeed();
  const [data,setData] = useState<Data>();
  const [selection,setSelection] = useState<Selection>();
  const [query,setQuery] = useState("");
  const [error,setError] = useState(false);
  const [saved,setSaved] = useState(false);
  const [missing,setMissing] = useState(false);
  const load = useCallback(async (signal?: AbortSignal)=>{
    try {
      const source=/^#([a-z0-9]+):([0-9.]+)$/i.exec(location.hash);
      const path=source ? url+"?order="+source[1]+"&line="+source[2] : url;
      const res = await fetch(path,{signal,cache:"no-store"});
      if (!res.ok) throw new Error();
      const next:Data = await res.json();
      if(signal?.aborted) return;
      setData(next);
      setError(false);
      if(source) {
        const item=next.pending.find(i=>i.key===next.selected);
        if(item) setSelection({item,requiresParent:next.requiresParent});
        setMissing(!item);
        window.history.replaceState(null,"",location.pathname);
      }
    } catch { if (!signal?.aborted) setError(true); }
  },[]);
  const version = feed?.orders.map(o=>o.updatedAt).join();
  useEffect(()=>{ const ac=new AbortController(); const timer=setTimeout(()=>void load(ac.signal),0); return ()=>{clearTimeout(timer);ac.abort();}; },[load,version]);
  const search = (...args: unknown[])=>normalize(args.join(" ")).includes(normalize(query));
  const menu = new Map(data?.menu.map(m=>[m.id,m.name]));
  const pending = data?.pending.filter(i=>search(i.name,i.sku,i.id,i.parent)) ?? [];
  const mapped = data?.mappings.filter(m=>search(m.value,menu.get(m.menuItemId),m.optionLabel)) ?? [];
  if (!feed) return null;
  return <main className="rp-page">
    <Link href="/operator/rappi" className="rp-link">← {t("inbox")}</Link>
    <header className="rp-head rp-row"><h1>{t("map")}</h1><button className="rp-btn primary" onClick={()=>setSelection({})}>{t("newMap")}</button></header>
    <p>{t("mapHint")}</p><p className="rp-meta">{t("mapWindow")}</p>
    <input type="search" className="mt-4" aria-label={t("search")} placeholder={t("search")} value={query} onChange={e=>setQuery(e.target.value)}/>
    {missing && <p className="rp-warning" role="status">{t("mappedElsewhere")}</p>}
    {error ? <button className="rp-btn" onClick={()=>load()}>{t("retry")}</button> : saved && <p role="status" className="rp-message">{t("saved")}</p>}
    {!data ? <p>{t("loading")}</p> : <>
      <section><h2>{t("unmapped")} <span>{pending.length}</span></h2>
        {!pending.length && <p className="rp-meta">{t(query?"noResults":"noMatches")}</p>}
        <div className="rp-grid">{pending.map(item=>{
          const locked = item.kind==="topping" && !item.menuItemId;
          return <article className="rp-card" key={item.key}>
            <small>{t(item.kind)} {item.parent && "· "+item.parent}</small><strong>{item.name}</strong>
            <small>{[item.id && "#"+item.id,item.sku].filter(Boolean).join(" · ")}</small>
            {locked ? <p className="rp-warning">{t("firstMap")}</p> :
              <button className="rp-btn" onClick={()=>setSelection({item})}>{t("mapLine")}</button>}
          </article>;
        })}</div>
      </section>
      <section><h2>{t("mapped")} <span>{mapped.length}</span></h2>
        <div className="rp-grid">{mapped.map(current=><article className="rp-card" key={current.id}>
          <small>{t(current.kind)} · {t(current.by)}</small><strong>{current.value} → {menu.get(current.menuItemId)} {current.optionLabel}</strong>
          <div className="rp-actions"><button className="rp-btn" onClick={()=>setSelection({current})}>{t("edit")}</button>
            <button className="rp-btn negative" onClick={()=>setSelection({current,remove:true})}>{t("remove")}</button></div>
        </article>)}</div>
      </section>
      {selection && <Editor data={data} selection={selection} close={()=>setSelection(undefined)} saved={()=>{setSelection(undefined); setSaved(true); void load();}}/>}
    </>}
  </main>;
}
