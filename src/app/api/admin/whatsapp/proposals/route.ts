import { listProposals } from "@/lib/whatsapp/panel/proposals";
import { json, panelRoute } from "../guard";

export const GET = panelRoute(async () => json({ proposals: await listProposals() }));
