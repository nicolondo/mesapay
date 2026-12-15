import { z } from "zod";
import { allowContact, excludeOne, includeOne, resumeChat, reviewIdentity, setChatMode } from "@/lib/whatsapp/panel/actions";
import { chatAgent } from "@/lib/whatsapp/panel/agent";
import { chatSummary } from "@/lib/whatsapp/panel/chats";
import { threadPage } from "@/lib/whatsapp/panel/thread";
import { audit, fail, json, panelRoute, readJson } from "../../guard";

type Params = { id: string };

const patchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mode"), version: z.number().int().min(0), mode: z.enum(["off", "sales", "support"]) }).strict(),
  z.object({ action: z.literal("resume"), version: z.number().int().min(0) }).strict(),
  // Levantar un «no contactar» es explícito y con confirmación.
  z.object({ action: z.literal("allow_contact"), version: z.number().int().min(0), confirm: z.literal(true) }).strict(),
  // Excluir borra el contenido guardado: exige confirmación explícita.
  z.object({ action: z.literal("exclude"), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal("include") }).strict(),
  // Dar por revisado el cambio de identidad del número (con confirmación).
  z.object({ action: z.literal("clear_identity"), version: z.number().int().min(0), confirm: z.literal(true) }).strict(),
]);

export const GET = panelRoute<Params>(async (_actor, _req, { id }) => {
  const chat = await chatSummary(id);
  const [thread, agent] = await Promise.all([threadPage(id), chatAgent(id)]);
  return json({ chat, thread, agent });
});

export const PATCH = panelRoute<Params>(async (actor, req, { id }) => {
  const parsed = patchSchema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  const body = parsed.data;
  const target = { type: "whatsapp_chat", id };
  if (body.action === "mode") {
    const change = await setChatMode(id, body.version, body.mode);
    await audit(actor, "whatsapp.chat.mode", target, change);
  } else if (body.action === "resume") {
    const change = await resumeChat(id, body.version);
    await audit(actor, "whatsapp.chat.resume", target, change);
  } else if (body.action === "allow_contact") {
    await allowContact(id, body.version);
    await audit(actor, "whatsapp.chat.allow_contact", target);
  } else if (body.action === "exclude") {
    await excludeOne(id);
    await audit(actor, "whatsapp.chat.exclude", target);
  } else if (body.action === "include") {
    await includeOne(id);
    await audit(actor, "whatsapp.chat.include", target);
  } else {
    await reviewIdentity(id, body.version);
    await audit(actor, "whatsapp.chat.identity_reviewed", target);
  }
  return json({ chat: await chatSummary(id) });
});
