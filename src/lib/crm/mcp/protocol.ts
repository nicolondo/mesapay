import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { appOrigin } from "@/lib/http/publicOrigin";

export const scope = "crm";
export const resourcePath = "/api/mcp-crm/mcp";
export const metadataPath =
  "/.well-known/oauth-protected-resource" + resourcePath;
export const resource = () => appOrigin() + resourcePath;
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
export const opaqueCredential = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const secret = () => randomBytes(32).toString("base64url");
export const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
export function validRedirect(raw: string) {
  try {
    const url = new URL(raw);
    return (
      /^https?:\/\//i.test(raw) &&
      !url.username &&
      !url.password &&
      !raw.includes("#") &&
      !/[\\\s]/.test(raw) &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
export const registration = z.object({
  client_name: z.string().trim().min(1).max(120).default("MCP"),
  redirect_uris: z
    .array(z.string().max(2048).refine(validRedirect))
    .min(1)
    .max(10),
  token_endpoint_auth_method: z.literal("none").optional(),
});
export const authorization = z.object({
  client_id: z.string().min(1).max(128),
  redirect_uri: z.string().max(2048).refine(validRedirect),
  response_type: z.literal("code"),
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().min(1).max(2048),
  scope: z.literal(scope).optional(),
  // A missing resource indicates the single CRM audience. Any explicit value must match exactly.
  resource: z
    .string()
    .refine((value) => value === resource())
    .optional(),
});
export const verifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
