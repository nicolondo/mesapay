import { appOrigin } from "@/lib/http/publicOrigin";
import { json, resource, scope } from "@/lib/crm/mcp/protocol";
export function GET() {
  return json({
    resource: resource(),
    authorization_servers: [appOrigin()],
    scopes_supported: [scope],
    bearer_methods_supported: ["header"],
  });
}
