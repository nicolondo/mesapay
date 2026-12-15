import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { getMenuAiClient, MenuAiError } from "@/lib/menuAiConfig";
import { usages, type Usage } from "./catalog";
import { optionalClient } from "./client";
import { resolveUses, scopeFor } from "./store";
import { deliverAlerts } from "./notify";

export type Group = { client: Anthropic; uses: Usage[] };

export async function credentials() {
  const groups = new Map<string, Group>();
  const platform = optionalClient();
  if (platform) groups.set(scopeFor(platform), { client: platform, uses: usages.filter(u => u !== "menu") });
  let menuFailed = false;
  try {
    const client = await getMenuAiClient();
    const key = scopeFor(client);
    const shared = groups.get(key);
    if (shared) shared.uses.push("menu");
    else groups.set(key, { client, uses: ["menu"] });
  } catch (error) {
    menuFailed = !(error instanceof MenuAiError) || error.code === "ai_failed";
  }
  return { groups, menuFailed };
}

export async function reviewModels(force = false) {
  const { groups, menuFailed } = await credentials();
  const results = await Promise.allSettled(Array.from(groups.values(), ({ client, uses }) =>
    resolveUses(client, uses, { force })));
  const failed = results.filter(r => r.status === "rejected").length + Number(menuFailed);
  if (failed) console.error("ai_model_review_failed");
  await deliverAlerts().catch(() => console.warn("ai_model_alert_pending"));
  return {
    checked: results.filter(r => r.status === "fulfilled").length,
    failed,
  };
}
