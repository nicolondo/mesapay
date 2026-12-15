import { agentUsage } from "@/lib/whatsapp/panel/agent";
import { readSettings, updateSettings } from "@/lib/whatsapp/panel/settings";
import { mediaStorage } from "@/lib/whatsapp/store/media";
import { audit, json, panelRoute, readJson } from "../guard";

export const GET = panelRoute(async () => {
  const [settings, usage, media] = await Promise.all([readSettings(), agentUsage(), mediaStorage()]);
  return json({ ...settings, usage, media });
});

export const PUT = panelRoute(async (actor, req) => {
  const { changed, settings } = await updateSettings(await readJson(req));
  // Sólo los nombres de los campos: los datos aprobados pueden ser sensibles.
  if (changed.length) await audit(actor, "whatsapp.settings.update", { type: "whatsapp_settings", id: "platform" }, { fields: changed });
  return json(settings);
});
