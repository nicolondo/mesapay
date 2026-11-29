import { secureApi } from "@/lib/secureApi";
import { requestJson } from "@/lib/crm/mcp/requestBody";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rateLimit";
import { json, registration } from "@/lib/crm/mcp/protocol";
async function handle(req: Request) {
  const input = registration.safeParse(await requestJson(req));
  if (!input.success) return json({ error: "invalid_client_metadata" }, 400);
  const ip = req.headers.get("x-real-ip") ?? "unattributed";
  if (
    !(await rateLimit("crm-registration:" + ip, 30, 3600)) ||
    !(await rateLimit("crm-registration-global", 3000, 3600))
  ) {
    return json({ error: "temporarily_unavailable" }, 429);
  }
  const { client_name, redirect_uris } = input.data;
  const client = await db.crmMcpClient.create({
    data: { name: client_name, redirectUris: redirect_uris },
  });
  return json(
    {
      client_id: client.id,
      client_name,
      redirect_uris,
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

export const POST = secureApi(handle);
