"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { connectionPollMs } from "@/lib/whatsapp/panel/connectionState";
import { api, usePolling, type ConnectionView } from "./client";
import { ChatList } from "./ChatList";
import { ChatThread } from "./ChatThread";
import { ConnectionPanel } from "./ConnectionPanel";
import { ProposalsPanel } from "./ProposalsPanel";
import { SettingsPanel } from "./SettingsPanel";

export const VIEWS = ["chats", "propuestas", "conexion", "ajustes"] as const;
export type View = (typeof VIEWS)[number];

export function WhatsappWorkspace({ initialView, initialConnection }: { initialView: View; initialConnection: ConnectionView }) {
  const t = useTranslations("adminWhatsapp");
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const requested = params.get("vista");
  const view: View = VIEWS.includes(requested as View) ? requested as View : initialView;
  const chatId = view === "chats" ? params.get("chat") : null;
  const [connection, setConnection] = useState(initialConnection);
  const [proposals, setProposals] = useState<number | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const go = useCallback((next: View, chat?: string | null) => {
    const search = new URLSearchParams();
    search.set("vista", next);
    if (chat) search.set("chat", chat);
    router.replace(`${pathname}?${search.toString()}`, { scroll: false });
  }, [pathname, router]);
  usePolling(async () => setConnection(await api<ConnectionView>("connection")), connectionPollMs(connection.state));
  const onProposals = useCallback((count: number) => setProposals(count), []);
  const onChanged = useCallback(() => setRefreshKey(k => k + 1), []);

  return (
    <div className={`mp-page wa-page${view === "chats" ? " wa-page--chats" : ""}${chatId ? " wa-page--thread" : ""}`}>
      <header className="wa-header">
        <div className="min-w-0">
          <p className="mp-eyebrow">{t("eyebrow")}</p>
          <h1 className="mp-page-title mt-1">{t("title")}</h1>
        </div>
        <div className="wa-header-actions">
          <Link href="/admin/ayuda/whatsapp" prefetch={false} className="wa-link text-sm">{t("help")}</Link>
          <span className={`wa-dot wa-dot--${connection.state}`} title={t(`connection.state.${connection.state}`)}>
            <span className="sr-only">{t(`connection.state.${connection.state}`)}</span>
          </span>
        </div>
      </header>

      <nav className="wa-tabs" aria-label={t("tabsLabel")}>
        {VIEWS.map(item => (
          <button key={item} type="button" className="wa-tab" aria-current={view === item ? "page" : undefined} onClick={() => go(item)}>
            {t(`tabs.${item}`)}
            {item === "propuestas" && proposals ? <span className="wa-count" aria-label={t("tabs.pendingCount", { count: proposals })}>{proposals}</span> : null}
            {item === "conexion" && connection.state !== "open" ? <span className="wa-count wa-count--warn" aria-hidden="true">!</span> : null}
          </button>
        ))}
      </nav>

      {view === "chats" && (
        <div className={`wa-chats${chatId ? " wa-chats--thread" : ""}`}>
          <ChatList activeId={chatId} onOpen={id => go("chats", id)} onProposals={onProposals} refreshKey={refreshKey} />
          {chatId
            ? <ChatThread key={chatId} chatId={chatId} onBack={() => go("chats")} onChanged={onChanged} />
            : <div className="wa-thread wa-thread--placeholder"><p className="wa-empty">{t("thread.pick")}</p></div>}
        </div>
      )}
      {view === "propuestas" && <ProposalsPanel onOpenChat={id => go("chats", id)} onCount={onProposals} />}
      {view === "conexion" && <ConnectionPanel connection={connection} onChange={setConnection} />}
      {view === "ajustes" && <SettingsPanel connectionOpen={connection.state === "open"} onOpenConnection={() => go("conexion")} />}
    </div>
  );
}
