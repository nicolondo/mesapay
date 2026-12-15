import { z } from "zod";
import { MAX_TEXT } from "@/lib/whatsapp/panel/actions";
import { approveProposal, rejectProposal } from "@/lib/whatsapp/panel/proposals";
import { audit, fail, json, panelRoute, readJson } from "../../guard";

type Params = { id: string };

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), text: z.string().max(MAX_TEXT).optional() }).strict(),
  z.object({ action: z.literal("reject") }).strict(),
]);

export const POST = panelRoute<Params>(async (actor, req, { id }) => {
  const parsed = schema.safeParse(await readJson(req));
  if (!parsed.success) return fail("invalid", 400);
  if (parsed.data.action === "approve") {
    const { chatId, edited } = await approveProposal(id, parsed.data.text);
    await audit(actor, "whatsapp.proposal.approve", { type: "whatsapp_outbox", id }, { chatId, edited });
  } else {
    const { chatId } = await rejectProposal(id);
    await audit(actor, "whatsapp.proposal.reject", { type: "whatsapp_outbox", id }, { chatId });
  }
  return json({ ok: true });
});
