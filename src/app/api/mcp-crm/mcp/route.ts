import { secureApi } from "@/lib/secureApi";
import { requestJson } from "@/lib/crm/mcp/requestBody";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticate } from "@/lib/crm/mcp/oauth";
import { metadataPath, scope } from "@/lib/crm/mcp/protocol";
import { crmServer } from "@/lib/crm/mcp/tools";
import { appOrigin } from "@/lib/http/publicOrigin";

async function handle(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin())
    return new Response(null, { status: 403 });
  const bearer = /^Bearer ([\w-]{43})$/i.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  const actor = bearer ? await authenticate(bearer) : null;
  if (!actor)
    return new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${appOrigin()}${metadataPath}", scope="${scope}"`,
        "Cache-Control": "no-store",
      },
    });
  if (actor === "limited")
    return new Response(null, {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  if (req.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const parsedBody = await requestJson(req, 131072);
  if (!parsedBody)
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "invalid_request" },
      },
      { status: 400 },
    );
  const server = await crmServer(actor);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req, { parsedBody });
  } finally {
    await server.close();
  }
}
const guarded = secureApi(handle);
export { guarded as POST, guarded as GET, guarded as DELETE };
