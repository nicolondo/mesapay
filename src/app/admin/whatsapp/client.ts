"use client";

import { useEffect, useRef } from "react";
import type { ChatSummary } from "@/lib/whatsapp/panel/chats";
import type { ConnectionView } from "@/lib/whatsapp/panel/connection";
import type { Proposal } from "@/lib/whatsapp/panel/proposals";
import type { AgentSettings } from "@/lib/whatsapp/panel/settings";
import type { AgentSummary, AgentUsage } from "@/lib/whatsapp/panel/agent";
import type { PendingSend, ThreadMessage } from "@/lib/whatsapp/panel/thread";

export type { AgentSettings, AgentSummary, AgentUsage, ChatSummary, ConnectionView, PendingSend, Proposal, ThreadMessage };
export type ThreadPage = { messages: ThreadMessage[]; pending: PendingSend[]; hasMore: boolean };
export type ChatPage = { chats: ChatSummary[]; nextCursor: string | null; proposals: number };

/** Error de la API: sólo el código, que la pantalla traduce. */
export class ApiError extends Error {
  constructor(readonly code: string, readonly fields?: string[]) { super(code); this.name = "ApiError"; }
}

const KNOWN = new Set([
  "forbidden", "invalid", "not_found", "version_conflict", "chat_unavailable", "opted_out", "identity_conflict",
  "key_conflict", "not_retryable", "owner_taken", "disconnect_pending", "not_connected", "agent_unavailable", "settings_conflict", "rate_limited", "network",
  "unsupported_media", "media_unavailable", "no_phone",
]);

export function errorCode(error: unknown): string {
  const code = error instanceof ApiError ? error.code : "network";
  return KNOWN.has(code) ? code : "unknown";
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/admin/whatsapp/${path}`, {
      method: init?.method ?? "GET",
      cache: "no-store",
      signal: init?.signal,
      headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("network");
  }
  const data = await response.json().catch(() => null) as { error?: unknown; fields?: unknown } | null;
  if (!response.ok) {
    const fields = Array.isArray(data?.fields) ? data.fields.filter((f): f is string => typeof f === "string") : undefined;
    throw new ApiError(typeof data?.error === "string" ? data.error : "unknown", fields);
  }
  return data as T;
}

/**
 * Sondeo moderado: vuelve a llamar `tick` cada `ms` mientras la pestaña está
 * visible. Al volver a la pestaña refresca de inmediato.
 */
export function usePolling(tick: () => Promise<unknown> | void, ms: number | null) {
  const latest = useRef(tick);
  useEffect(() => { latest.current = tick; }, [tick]);
  useEffect(() => {
    if (ms === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && document.visibilityState === "visible") timer = setTimeout(run, ms);
    };
    const run = async () => {
      try { await latest.current(); } catch { /* cada vista muestra su propio error */ }
      schedule();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void run();
      else clearTimeout(timer);
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVisibility); };
  }, [ms]);
}

/** Teléfono legible: «+57 300 123 4567» para Colombia; el resto en bloques. */
export function displayPhone(e164: string | null): string | null {
  if (!e164) return null;
  const digits = e164.replace(/^\+/, "");
  if (digits.startsWith("57") && digits.length === 12) {
    return `+57 ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
  }
  return "+" + digits.replace(/(\d{3})(?=\d)/g, "$1 ");
}

export function newKey(): string {
  return crypto.randomUUID();
}
