import { z } from "zod";
import { BULK_LIMIT, bulkChats } from "@/lib/whatsapp/panel/actions";
import { parseChatFilters } from "@/lib/whatsapp/panel/chatFilters";
import { listChats, pendingProposalCount } from "@/lib/whatsapp/panel/chats";
import { audit, fail, json, limit, panelRoute, readJson } from "../guard";

const bulkSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_LIMIT),
  action: z.enum(["sales", "support", "off", "exclude"]),
}).strict();

export const GET = panelRoute(async (_actor, req) => {
  const filters = parseChatFilters(new URL(req.url).searchParams);
  if (!filters) return fail("invalid", 400);
  const [page, proposals] = await Promise.all([listChats(filters), pendingProposalCount()]);
  return json({ ...page, proposals });
});

export const POST = panelRoute(async (actor, req) => {
  const parsed = bulkSchema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  await limit(actor, "bulk");
  const result = await bulkChats(parsed.data.ids, parsed.data.action);
  // Un solo evento con el recuento; ni nombres ni números de los chats.
  await audit(actor, "whatsapp.chat.bulk", { type: "whatsapp_chat" }, {
    action: parsed.data.action, requested: parsed.data.ids.length, ...result,
  });
  return json(result);
});
