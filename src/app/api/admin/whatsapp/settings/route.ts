import { agentUsage } from "@/lib/whatsapp/panel/agent";
import { readSettings, updateSettings } from "@/lib/whatsapp/panel/settings";
import { audit, json, panelRoute, readJson } from "../guard";

export const GET = panelRoute(async () => {
  const [settings, usage] = await Promise.all([readSettings(), agentUsage()]);
  return json({ ...settings, usage });
});

export const PUT = panelRoute(async (actor, req) => {
  const { changed, settings } = await updateSettings(await readJson(req));
  // Sólo los nombres de los campos: los datos aprobados pueden ser sensibles.
  if (changed.length) await audit(actor, "whatsapp.settings.update", { type: "whatsapp_settings", id: "platform" }, { fields: changed });
  return json(settings);
});
