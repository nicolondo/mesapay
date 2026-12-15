import { z } from "zod";
import { resumeFollowUps } from "@/lib/whatsapp/panel/settings";
import { audit, fail, json, panelRoute, readJson } from "../../guard";

// Reanudar los seguimientos detenidos por errores permanentes del servicio
// de IA. Acción explícita y aparte: guardar los ajustes no la dispara.
const schema = z.object({ action: z.literal("resume") }).strict();

export const POST = panelRoute(async (actor, req) => {
  if (!schema.safeParse(await readJson(req)).success) return fail("invalid", 400);
  const { resumed, settings } = await resumeFollowUps();
  if (resumed) await audit(actor, "whatsapp.followup.resume", { type: "whatsapp_settings", id: "platform" });
  return json(settings);
});
