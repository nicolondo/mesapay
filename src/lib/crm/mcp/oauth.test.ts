import { beforeEach, it, vi, expect } from "vitest";
import { authorization, digest, secret, validRedirect } from "./protocol";
import {
  authorizationRequest,
  authenticate,
  connectorContext,
  exchange,
} from "./oauth";
import { POST as tokenEndpoint } from "@/app/api/crm-oauth/token/route";
import { POST as register } from "@/app/api/crm-oauth/register/route";
import { POST as revoke } from "@/app/api/crm-oauth/revoke/route";
import { GET, POST as mcp } from "@/app/api/mcp-crm/mcp/route";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
const { tables, transactionStarted } = vi.hoisted(() => ({
  transactionStarted: vi.fn(),
  tables: {
    rateLimitBucket: { upsert: vi.fn(async () => ({ hits: 1 })) },
    crmMcpToken: { updateMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    crmMcpCode: { findFirst: vi.fn(), updateMany: vi.fn() },
    crmMcpGrant: { updateMany: vi.fn(async () => ({ count: 1 })) },
    crmMcpClient: { create: vi.fn(), findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    platformConfig: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    ...tables,
    $transaction: (fn: (tx: typeof tables) => unknown) => {
      transactionStarted();
      return fn(tables);
    },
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
      ? {
          grantId: "grant",
          grant: {
            id: "grant",
            userId: "admin",
            sessionVersion: 1,
            user: { sessionVersion: 1 },
          },
        }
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
    grant: {
      id: "grant",
      userId: "admin",
      sessionVersion: 1,
      user: { sessionVersion: 1 },
    },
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
  expect(tables.crmMcpGrant.updateMany).toHaveBeenCalledOnce();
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

const post = (path: string, fields: Record<string, string>) =>
  new Request("https://example.invalid" + path, {
    method: "POST",
    body: new URLSearchParams(fields),
  });
it("rejects a valid code presented with a different redirect URI", async () => {
  tables.crmMcpCode.findFirst.mockImplementation(async ({ where }) =>
    where.redirectUri === redirectUri ? { grantId: "grant" } : null,
  );
  const response = await tokenEndpoint(
    post("/api/crm-oauth/token", {
      ...tokenParams,
      redirect_uri: redirectUri + "/other",
    }),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "invalid_grant" });
  expect(tables.crmMcpCode.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ redirectUri: redirectUri + "/other" }),
    }),
  );
  expect(tables.crmMcpToken.create).not.toHaveBeenCalled();
});
it.each([
  ["code", "invalid"],
  ["resource", "https://other.invalid/crm"],
])(
  "rejects invalid credential or audience before lookup",
  async (key, value) => {
    expect(
      (
        await tokenEndpoint(
          post("/api/crm-oauth/token", { ...tokenParams, [key]: value }),
        )
      ).status,
    ).toBe(400);
    expect(tables.crmMcpCode.findFirst).not.toHaveBeenCalled();
  },
);
it("logs refresh reuse once when it revokes a live grant", async ({ onTestFinished }) => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  onTestFinished(() => info.mockRestore());
  const fields = {
    grant_type: "refresh_token",
    client_id: "client",
    refresh_token: secret(),
  };
  tables.crmMcpToken.findFirst.mockResolvedValue({
    grantId: "grant",
    grant: {
      id: "grant",
      userId: "admin",
      sessionVersion: 1,
      user: { sessionVersion: 1 },
    },
  });
  tables.user.findUnique.mockResolvedValue({
    id: "admin",
    role: "platform_admin",
  });
  tables.crmMcpToken.updateMany
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValueOnce({ count: 0 });
  expect(await exchange(new URLSearchParams(fields))).toHaveProperty(
    "refresh_token",
  );
  expect(await exchange(new URLSearchParams(fields))).toBeNull();
  expect(tables.crmMcpGrant.updateMany).toHaveBeenCalledWith({
    where: { id: "grant", revokedAt: null },
    data: { revokedAt: expect.any(Date) },
  });
  // A concurrent rejection may still have found the grant before revocation.
  tables.crmMcpToken.updateMany.mockResolvedValue({ count: 0 });
  tables.crmMcpGrant.updateMany.mockResolvedValue({ count: 0 });
  expect(await exchange(new URLSearchParams(fields))).toBeNull();
  tables.crmMcpToken.findFirst.mockResolvedValue(null);
  expect(await exchange(new URLSearchParams(fields))).toBeNull();
  expect(info.mock.calls).toEqual([
    ["[crm-mcp] refresh_rejected", { grantId: "grant", reason: "refresh_reuse" }],
  ]);
});
it("rotates only the refresh credential and authenticates access independently until expiry", async () => {
  const grant = {
    id: "grant",
    userId: "admin",
    locale: "es",
    sessionVersion: 1,
    user: { email: "admin@example.invalid", sessionVersion: 1 },
  };
  const oldAccess = secret(),
    oldRefresh = secret();
  tables.user.findUnique.mockResolvedValue({
    id: grant.userId,
    role: "platform_admin",
  });
  tables.crmMcpToken.findFirst.mockResolvedValue({ grant });
  tables.crmMcpToken.updateMany.mockResolvedValue({ count: 1 });

  const pair = await exchange(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: "client",
      refresh_token: oldRefresh,
    }),
  );
  expect(pair).not.toBeNull();
  expect(tables.crmMcpToken.updateMany).toHaveBeenCalledWith({
    where: expect.objectContaining({
      refreshHash: digest(oldRefresh),
      rotatedAt: null,
    }),
    data: { rotatedAt: expect.any(Date) },
  });
  for (const access of [oldAccess, pair!.access_token]) {
    expect(await authenticate(access)).toMatchObject({ grantId: grant.id });
    expect(tables.crmMcpToken.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          accessHash: digest(access),
          accessExpiresAt: { gt: expect.any(Date) },
          grant: {
            revokedAt: null,
            OR: [
              { authorizationExpiresAt: null },
              { authorizationExpiresAt: { gt: expect.any(Date) } },
            ],
          },
        },
      }),
    );
  }
});
it("rejects cross-origin MCP before bearer lookup", async () => {
  const req = new Request("https://example.invalid/api/mcp-crm/mcp", {
    method: "POST",
    headers: {
      host: "example.invalid",
      origin: "https://other.invalid",
      authorization: "Bearer " + secret(),
    },
  });
  expect((await mcp(req)).status).toBe(403);
  expect(tables.crmMcpToken.findFirst).not.toHaveBeenCalled();
});
it("rejects invalid registration metadata and accepts exact public-client callbacks", async () => {
  const registerReq = (body: unknown) =>
    new Request("https://example.invalid/api/crm-oauth/register", {
      method: "POST",
      body: JSON.stringify(body),
    });
  for (const body of [
    { redirect_uris: [] },
    { redirect_uris: ["http://example.invalid/cb"] },
    { redirect_uris: [redirectUri], token_endpoint_auth_method: "unsupported" },
  ])
    expect((await register(registerReq(body))).status).toBe(400);
  expect(tables.crmMcpClient.create).not.toHaveBeenCalled();
  tables.crmMcpClient.create.mockResolvedValue({ id: "client" });
  expect(
    (await register(registerReq({ redirect_uris: [redirectUri] }))).status,
  ).toBe(201);
});
it("bounds OAuth endpoints and MCP discovery before CRM DB work", async () => {
  tables.rateLimitBucket.upsert.mockResolvedValue({ hits: 121 });
  expect(
    (await tokenEndpoint(post("/api/crm-oauth/token", tokenParams))).status,
  ).toBe(429);
  expect((await register(post("/api/crm-oauth/register", {}))).status).toBe(
    429,
  );
  expect(
    (
      await revoke(
        post("/api/crm-oauth/revoke", { client_id: "client", token: secret() }),
      )
    ).status,
  ).toBe(429);
  expect(
    (
      await GET(
        new Request("https://example.invalid/api/mcp-crm/mcp", {
          headers: { authorization: "Bearer " + secret() },
        }),
      )
    ).status,
  ).toBe(429);
  expect(tables.crmMcpGrant.updateMany).not.toHaveBeenCalled();
  expect(tables.crmMcpClient.create).not.toHaveBeenCalled();
  expect(tables.crmMcpCode.findFirst).not.toHaveBeenCalled();
  expect(tables.crmMcpToken.findFirst).not.toHaveBeenCalled();
});

it("performs a single lookup without opening a transaction for an unknown credential", async () => {
  tables.crmMcpCode.findFirst.mockResolvedValue(null);
  expect(await exchange(new URLSearchParams(tokenParams))).toBeNull();
  expect(tables.crmMcpCode.findFirst).toHaveBeenCalledTimes(1);
  expect(transactionStarted).not.toHaveBeenCalled();
});

it("rejects access and refresh with a stale session snapshot even when the grant looks live", async () => {
  const grant = {
    id: "grant",
    userId: "admin",
    sessionVersion: 1,
    user: { sessionVersion: 2, email: "admin@example.invalid" },
  };
  tables.crmMcpToken.findFirst.mockResolvedValue({ grant });
  expect(await authenticate(secret())).toBeNull();
  expect(
    await exchange(
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "client",
        refresh_token: secret(),
      }),
    ),
  ).toBeNull();
  expect(tables.crmMcpToken.create).not.toHaveBeenCalled();
});
