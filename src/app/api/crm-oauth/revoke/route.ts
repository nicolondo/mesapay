import { secureApi } from "@/lib/secureApi";
import { oauthForm } from "@/lib/crm/mcp/requestBody";
import { db } from "@/lib/db";
import { digest, json, opaqueCredential } from "@/lib/crm/mcp/protocol";
async function handle(req: Request) {
  const p = await oauthForm(req);
  if (!p) return json({ error: "invalid_request" }, 400);
  const token = opaqueCredential.safeParse(p.get("token"));
  if (!token.success || !p.get("client_id")) return json({});
  const hash = digest(token.data);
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

export const POST = secureApi(handle);
