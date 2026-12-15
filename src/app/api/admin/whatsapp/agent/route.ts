import { z } from "zod";
import { setAgentEnabled } from "@/lib/whatsapp/panel/settings";
import { audit, fail, json, panelRoute, readJson } from "../guard";

// Encender pide confirmación explícita; apagar se puede siempre.
const schema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(true), confirm: z.literal(true) }).strict(),
  z.object({ enabled: z.literal(false) }).strict(),
]);

export const POST = panelRoute(async (actor, req) => {
  const parsed = schema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  const settings = await setAgentEnabled(parsed.data.enabled);
  await audit(actor, parsed.data.enabled ? "whatsapp.agent.enable" : "whatsapp.agent.disable", { type: "whatsapp_connection", id: "platform" });
  return json(settings);
});
