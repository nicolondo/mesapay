import { z } from "zod";
import { connectionView, requestLink, unlink } from "@/lib/whatsapp/panel/connection";
import { audit, fail, json, panelRoute, readJson } from "../guard";

const actionSchema = z.discriminatedUnion("action", [
  // Vincular y reintentar tras un estado terminal son la misma orden.
  z.object({ action: z.literal("link") }).strict(),
  // Desvincular borra la sesión: el cliente tiene que confirmarlo explícitamente.
  z.object({ action: z.literal("unlink"), confirm: z.literal(true) }).strict(),
]);

export const GET = panelRoute(async () => json(await connectionView()));

export const POST = panelRoute(async (actor, req) => {
  const parsed = actionSchema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  const target = { type: "whatsapp_connection", id: "platform" };
  if (parsed.data.action === "link") {
    const result = await requestLink(actor.userId);
    await audit(actor, "whatsapp.link", target, { result });
  } else {
    const result = await unlink();
    await audit(actor, "whatsapp.unlink", target, { result });
  }
  return json(await connectionView());
});
