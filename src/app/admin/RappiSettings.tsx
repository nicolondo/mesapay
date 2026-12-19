"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

const events = ["NEW_ORDER","ORDER_EVENT_CANCEL","NEW_ORDER_SCHEDULED","NEW_ORDER_SCHEDULED_CANCELLED","PING"];
const flags = ["enabled","autoAccept","consumeStock","pollEnabled"] as const;
type Store = Record<typeof flags[number],boolean> & {
  storeId: string; hasSecret: boolean; configuredEvents: string[]; cookingMinutes: number; deadlineMinutes: number;
};
type Settings = { stores?: Store[]; platformEvents?: string[]; configuredEvents?: string[]; mode?: string; paused?: boolean };

function Switch({ field, checked }: { field: string; checked?: boolean }) {
  const t = useTranslations("rappi");
  return <label className="rp-check"><input name={field} type="checkbox" defaultChecked={checked}/>
    <span>{t(field)}<small>{t(field+"Hint")}</small></span>
  </label>;
}

function Secret({ field, configured, inherited }: { field: string; configured?: boolean; inherited?: boolean }) {
  const [remove,setRemove] = useState(false);
  const t = useTranslations("rappi");
  return <div>
    <label>{t(field)}<small>{t(configured?"configured":inherited?"globalKey":"missing")}</small>
      <input disabled={remove} type="password" name={field} maxLength={2048} autoComplete="new-password"/>
    </label>
    {configured && <label className="rp-check"><input type="checkbox" name={"remove-"+field} checked={remove}
      onChange={e=>setRemove(e.target.checked)}/>{t("removeSecret")}</label>}
  </div>;
}

export function RappiSettings({ restaurantId }: { restaurantId?: string }) {
  const t = useTranslations("rappi");
  const url = restaurantId ? "/api/admin/restaurants/"+restaurantId+"/rappi" : "/api/admin/rappi";
  const [settings,setSettings] = useState<Settings>();
  const [selected,setSelected] = useState("");
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState("");
  const load = useCallback(async (signal?: AbortSignal, storeId?: string)=>{
    const res = await fetch(url,{signal,cache:"no-store"});
    if (!res.ok) throw new Error();
    const data: Settings = await res.json();
    if (signal?.aborted) return;
    setSettings(data);
    setSelected(storeId ?? data.stores?.[0]?.storeId ?? "");
  },[url]);
  useEffect(()=>{
    const ac = new AbortController();
    const timer = setTimeout(()=>void load(ac.signal).catch(()=>{if (!ac.signal.aborted) setMessage("error");}),0);
    return ()=>{clearTimeout(timer);ac.abort();};
  },[load]);
  const store = settings?.stores?.find(s=>s.storeId===selected);
  async function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const secret = (field:string) => data.has("remove-"+field) ? null : data.get(field) || undefined;
    const eventSecrets = Object.fromEntries(events.map(e=>[e,secret(e)]));
    const storeId = String(data.get("storeId") ?? "");
    if (!selected && settings?.stores?.some(s=>s.storeId===storeId)) {setMessage("store_conflict");return;}
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(url,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(restaurantId ? {
        storeId, webhookSecret: secret("general"), eventSecrets,
        cookingMinutes: Number(data.get("cookingMinutes")), deadlineMinutes: Number(data.get("deadlineMinutes")),
        ...Object.fromEntries(flags.map(f=>[f,data.has(f)])),
      } : {eventSecrets,paused:data.has("paused")})});
      if (!res.ok) {
        const {error} = await res.json();
        setMessage(["secret_required","store_conflict","invalid"].includes(error)?error:"error");
        return;
      }
      for (const field of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) field.value="";
      await load(undefined,storeId);
      setMessage("saved");
    } catch {setMessage("error");} finally {setBusy(false);}
  }
  return <section id="rappi" className="rp-admin">
    <h2>{t(restaurantId?"stores":"brand")}</h2>
    {restaurantId && <p>{t("storeSetup")}</p>}
    {settings ? <>
      {!!settings.stores?.length && <div className="rp-actions">
        {settings.stores.map(s=><button className="rp-btn" key={s.storeId} disabled={busy} aria-pressed={selected===s.storeId}
          onClick={()=>{setSelected(s.storeId);setMessage("");}}>{t("store",{id:s.storeId})}</button>)}
        <button className="rp-btn" disabled={busy} aria-pressed={!selected} onClick={()=>{setSelected("");setMessage("");}}>{t("addStore")}</button>
      </div>}
      <form key={selected} onSubmit={e=>{e.preventDefault();if (!busy) void save(e.currentTarget);}}>
        <fieldset disabled={busy} className="grid min-w-0 gap-4">
          {restaurantId ? <>
            <div className="rp-fields">
              <label>{t("storeId")}<input name="storeId" pattern="[0-9]{1,40}" inputMode="numeric" required readOnly={!!store} defaultValue={selected}/></label>
              <label>{t("prep")}<input name="cookingMinutes" type="number" required min={1} max={360} defaultValue={store?.cookingMinutes ?? 15}/></label>
              <label>{t("deadline")}<input name="deadlineMinutes" type="number" required min={1} max={6} defaultValue={store?.deadlineMinutes ?? 4}/></label>
            </div>
            <div className="rp-fields switches">{flags.map(f=><Switch key={f} field={f} checked={store?.[f]}/>)}</div>
          </> : <>
            <strong>{t("mode")} · {t(settings.mode ?? "off")}</strong>
            <Switch field="paused" checked={settings.paused}/>
          </>}
          <details open={!restaurantId || !store}>
            <summary>{t("secrets")}</summary><p className="mb-3">{t("secretsHint")}</p>
            <div className="rp-fields">
              {restaurantId && <Secret key={"general"+!!store?.hasSecret} field="general" configured={store?.hasSecret}/>}
              {events.map(e=>{
                const configured = (store?.configuredEvents ?? settings.configuredEvents)?.includes(e);
                return <Secret key={e+!!configured} field={e} configured={configured} inherited={settings.platformEvents?.includes(e)}/>;
              })}
            </div>
          </details>
          <div className="rp-actions"><button type="submit" className="rp-btn primary">{t(busy?"checking":"save")}</button></div>
        </fieldset>
      </form>
    </> : !message && <p>{t("loading")}</p>}
    {message && <p role="status" className={message==="saved"?"rp-message":"rp-warning"}>{t(message)}</p>}
  </section>;
}
