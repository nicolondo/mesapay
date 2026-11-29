import { oauthForm } from "@/lib/crm/mcp/requestBody";
import { exchange } from "@/lib/crm/mcp/oauth";
import { json } from "@/lib/crm/mcp/protocol";
export async function POST(req: Request) {
  const params = await oauthForm(req);
  if (!params) return json({ error: "invalid_request" }, 400);
  if (
    !["authorization_code", "refresh_token"].includes(
      params.get("grant_type") ?? "",
    )
  )
    return json({ error: "unsupported_grant_type" }, 400);
  const result = await exchange(params);
  return result ? json(result) : json({ error: "invalid_grant" }, 400);
}
