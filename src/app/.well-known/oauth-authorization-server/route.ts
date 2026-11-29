import { appOrigin } from "@/lib/http/publicOrigin";
import { json, scope } from "@/lib/crm/mcp/protocol";
export function GET() {
  const issuer = appOrigin();
  return json({
    issuer,
    authorization_endpoint: issuer + "/crm-connector/authorize",
    registration_endpoint: issuer + "/api/crm-oauth/register",
    token_endpoint: issuer + "/api/crm-oauth/token",
    revocation_endpoint: issuer + "/api/crm-oauth/revoke",
    scopes_supported: [scope],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  });
}
