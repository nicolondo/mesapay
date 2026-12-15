import { z } from "zod";
import { connectionView, requestLink, unlink } from "@/lib/whatsapp/panel/connection";
import { audit, fail, json, panelRoute, readJson } from "../guard";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link") }),
  // Desvincular borra la sesión: el cliente tiene que confirmarlo explícitamente.
  z.object({ action: z.literal("unlink"), confirm: z.literal(true) }),
]);

export const GET = panelRoute(async () => json(await connectionView()));

export const POST = panelRoute(async (actor, req) => {
  const parsed = actionSchema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  if (parsed.data.action === "link") {
    await requestLink(actor.userId);
    await audit(actor, "whatsapp.link", { type: "whatsapp_connection", id: "platform" });
  } else {
    await unlink();
    await audit(actor, "whatsapp.unlink", { type: "whatsapp_connection", id: "platform" });
  }
  return json(await connectionView());
});
