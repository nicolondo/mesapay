import { beforeEach, it, vi, expect } from "vitest";
import { authorization, digest, secret, validRedirect } from "./protocol";
import {
  authorizationRequest,
  authenticate,
  connectorContext,
  exchange,
} from "./oauth";
import { GET } from "@/app/api/mcp-crm/mcp/route";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
const { tables } = vi.hoisted(() => ({
  tables: {
    crmMcpToken: { findFirst: vi.fn(), create: vi.fn() },
    crmMcpCode: { findFirst: vi.fn(), updateMany: vi.fn() },
    crmMcpGrant: { update: vi.fn() },
    crmMcpClient: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    platformConfig: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    ...tables,
    $transaction: (fn: (tx: typeof tables) => unknown) => fn(tables),
  },
}));
const verifier = secret();
const redirectUri = "https://example.invalid/callback";
const request = {
  client_id: "client",
  redirect_uri: redirectUri,
  state: "state",
  response_type: "code",
  code_challenge: digest(verifier),
  code_challenge_method: "S256",
};
const tokenParams = {
  grant_type: "authorization_code",
  client_id: "client",
  redirect_uri: redirectUri,
  code: secret(),
  code_verifier: verifier,
};
beforeEach(() => {
  vi.resetAllMocks();
});
it("requires state, S256 and an exact registered redirect", async () => {
  expect(authorization.safeParse({ ...request, state: "" }).success).toBe(
    false,
  );
  expect(
    authorization.safeParse({ ...request, code_challenge_method: "plain" })
      .success,
  ).toBe(false);
  tables.crmMcpClient.findUnique.mockResolvedValue({
    redirectUris: [redirectUri],
  });
  expect(
    await authorizationRequest({
      ...request,
      redirect_uri: redirectUri + "/other",
    }),
  ).toBeNull();
  for (const uri of [
    "ftp://localhost/cb",
    "http://example.invalid/cb",
    "https://example.invalid/#fragment",
  ])
    expect(validRedirect(uri)).toBe(false);
});
it("PKCE rejects a different verifier", async () => {
  tables.crmMcpCode.findFirst.mockImplementation(async ({ where }) =>
    where.challenge === request.code_challenge
      ? { grantId: "grant", grant: { userId: "admin" } }
      : null,
  );
  expect(
    await exchange(
      new URLSearchParams({ ...tokenParams, code_verifier: secret() }),
    ),
  ).toBeNull();
  expect(tables.crmMcpToken.create).not.toHaveBeenCalled();
});
it("rejects reuse after the atomic code claim and revokes the grant", async () => {
  tables.crmMcpCode.findFirst.mockResolvedValue({
    grantId: "grant",
    grant: { userId: "admin" },
  });
  tables.user.findUnique.mockResolvedValue({
    id: "admin",
    role: "platform_admin",
  });
  tables.crmMcpCode.updateMany
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValueOnce({ count: 0 });
  expect(await exchange(new URLSearchParams(tokenParams))).toHaveProperty(
    "token_type",
    "Bearer",
  );
  expect(await exchange(new URLSearchParams(tokenParams))).toBeNull();
  expect(tables.crmMcpToken.create).toHaveBeenCalledTimes(1);
  expect(tables.crmMcpGrant.update).toHaveBeenCalledOnce();
});
it("rejects disabled users and CRM sales roles when the platform flag is off", async () => {
  tables.user.findUnique
    .mockResolvedValueOnce({ role: "platform_admin", disabledAt: new Date() })
    .mockResolvedValueOnce({ role: "comercial", id: "seller" })
    .mockResolvedValueOnce({ role: "operator" });
  tables.platformConfig.findUnique.mockResolvedValue({
    crmMcpSalesEnabled: false,
  });
  for (const user of ["disabled", "seller", "operator"])
    expect(await connectorContext(user)).toBeNull();
});
it("returns the discovery challenge for a revoked token", async () => {
  tables.crmMcpToken.findFirst.mockResolvedValue(null);
  expect(await authenticate(verifier)).toBeNull();
  expect(tables.crmMcpToken.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        grant: expect.objectContaining({ revokedAt: null }),
      }),
    }),
  );
  const response = await GET(
    new Request("https://example.invalid/api/mcp-crm/mcp", {
      headers: { Authorization: "Bearer " + verifier },
    }),
  );
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain(
    "resource_metadata",
  );
});
