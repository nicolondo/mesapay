import { oauthForm } from "@/lib/crm/mcp/requestBody";
import { db } from "@/lib/db";
import { digest, json } from "@/lib/crm/mcp/protocol";
export async function POST(req: Request) {
  const p = await oauthForm(req);
  if (!p) return json({ error: "invalid_request" }, 400);
  const hash = digest(p.get("token") ?? "");
  await db.crmMcpGrant.updateMany({
    where: {
      clientId: p.get("client_id") ?? "",
      revokedAt: null,
      tokens: { some: { OR: [{ accessHash: hash }, { refreshHash: hash }] } },
    },
    data: { revokedAt: new Date() },
  });
  return json({});
}
