import { z } from "zod";
import { MAX_TEXT, retrySend, sendFromPanel } from "@/lib/whatsapp/panel/actions";
import { threadPage } from "@/lib/whatsapp/panel/thread";
import { fail, json, limit, panelRoute, readJson } from "../../../guard";

type Params = { id: string };

// La clave de idempotencia la genera el cliente una vez por mensaje: un
// doble clic o un reintento de red producen un solo envío.
const key = z.string().uuid();
const postSchema = z.union([
  z.object({ idempotencyKey: key, text: z.string().trim().min(1).max(MAX_TEXT) }).strict(),
  z.object({ idempotencyKey: key, retryOf: z.string().min(1).max(64) }).strict(),
]);

export const GET = panelRoute<Params>(async (_actor, req, { id }) => {
  const before = new URL(req.url).searchParams.get("before") ?? undefined;
  if (before !== undefined && (!before || before.length > 64)) return fail("invalid", 400);
  return json(await threadPage(id, before));
});

export const POST = panelRoute<Params>(async (actor, req, { id }) => {
  const parsed = postSchema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  await limit(actor, "send");
  const body = parsed.data;
  const sent = "retryOf" in body
    ? await retrySend(id, body.retryOf, body.idempotencyKey)
    : await sendFromPanel(id, body.idempotencyKey, body.text);
  return json({ outbox: sent }, 201);
});
