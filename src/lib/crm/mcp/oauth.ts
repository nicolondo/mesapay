import { defaultLocale, isLocale, type Locale } from "@/i18n/config";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { resolveCrmContext } from "@/lib/crm/access";
import {
  authorization,
  opaqueCredential,
  validRedirect,
  digest,
  resource,
  scope,
  secret,
  verifier,
} from "./protocol";
import { activeGrantWhere, retentionCutoff } from "./grant";
import { rateLimit } from "@/lib/rateLimit";

const accessSeconds = 3600;

export async function connectorContext(
  userId: string,
  client: Prisma.TransactionClient = db,
) {
  const ctx = await resolveCrmContext(userId, client);
  if (!ctx || ctx.role === "platform_admin") return ctx;
  const config = await client.platformConfig.findUnique({
    where: { id: "singleton" },
    select: { crmMcpSalesEnabled: true },
  });
  return config?.crmMcpSalesEnabled ? ctx : null;
}

export async function authorizationRequest(params: unknown) {
  const parsed = authorization.safeParse(params);
  if (!parsed.success) return null;
  const client = await db.crmMcpClient.findUnique({
    where: { id: parsed.data.client_id },
  });
  return client?.redirectUris.includes(parsed.data.redirect_uri)
    ? { client, params: parsed.data }
    : null;
}

export async function issueCode(
  userId: string,
  sessionVersion: number,
  params: unknown,
  locale: Locale,
) {
  const request = await authorizationRequest(params);
  if (!request) return null;
  const code = secret();
  return db.$transaction(async (tx) => {
    // Bind consent to the rendered session even if a password changes between
    // auth() and this transaction. The insert trigger takes the same row lock.
    const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User"
      WHERE id = ${userId} AND "sessionVersion" = ${sessionVersion} FOR NO KEY UPDATE`;
    if (!users.length || !(await connectorContext(userId, tx))) return null;
    await tx.crmMcpGrant.create({
      data: {
        userId,
        locale,
        clientId: request.client.id,
        authorizationExpiresAt: null,
        code: {
          create: {
            hash: digest(code),
            redirectUri: request.params.redirect_uri,
            challenge: request.params.code_challenge,
            expiresAt: new Date(Date.now() + 300_000),
          },
        },
      },
    });
    return code;
  });
}

export async function exchange(p: URLSearchParams) {
  const now = new Date();
  const clientId = p.get("client_id");
  if (
    !clientId ||
    (p.has("resource") && p.get("resource") !== resource()) ||
    (p.has("scope") && p.get("scope") !== scope)
  )
    return null;
  const codeFlow = p.get("grant_type") === "authorization_code";
  if (!codeFlow && p.get("grant_type") !== "refresh_token") return null;
  const credential = opaqueCredential.safeParse(
    p.get(codeFlow ? "code" : "refresh_token"),
  );
  if (!credential.success) return null;
  const hash = digest(credential.data);
  const redirectUri = p.get("redirect_uri") ?? "";
  const verified = verifier.safeParse(p.get("code_verifier"));
  if (codeFlow && (!verified.success || !validRedirect(redirectUri)))
    return null;
  const grantWhere = { clientId, ...activeGrantWhere(now) };
  const codeWhere = {
    hash,
    redirectUri,
    challenge: verified.success ? digest(verified.data) : "",
    expiresAt: { gt: now },
    grant: grantWhere,
  };
  const refreshWhere = {
    refreshHash: hash,
    grant: grantWhere,
    OR: [{ rotatedAt: null }, { rotatedAt: { gte: retentionCutoff(now) } }],
  };
  const select = {
    grant: {
      select: {
        id: true,
        userId: true,
        sessionVersion: true,
        user: { select: { sessionVersion: true } },
      },
    },
  } as const;
  // Unknown credentials only perform an indexed lookup. Reserve a transaction
  // connection only when there is an existing credential available to claim.
  const row = codeFlow
    ? await db.crmMcpCode.findFirst({ where: codeWhere, select })
    : await db.crmMcpToken.findFirst({ where: refreshWhere, select });
  if (!row) return null;
  if (row.grant.sessionVersion !== row.grant.user.sessionVersion) return null;
  const grantId = row.grant.id;
  const result = await db.$transaction(async (tx) => {
    if (!(await connectorContext(row.grant.userId, tx))) return null;
    const currentGrant = {
      ...grantWhere,
      user: { sessionVersion: row.grant.sessionVersion },
    };
    const claimed = codeFlow
      ? await tx.crmMcpCode.updateMany({
          where: { ...codeWhere, grant: currentGrant, usedAt: null },
          data: { usedAt: now },
        })
      : await tx.crmMcpToken.updateMany({
          where: { ...refreshWhere, grant: currentGrant, rotatedAt: null },
          data: { rotatedAt: now },
        });
    if (!claimed.count) {
      const revoked = await tx.crmMcpGrant.updateMany({
        where: { id: grantId, revokedAt: null },
        data: { revokedAt: now },
      });
      return !codeFlow && revoked.count > 0 ? "refresh_reuse" : null;
    }
    const access = secret(),
      refresh = secret();
    await tx.crmMcpToken.create({
      data: {
        grantId,
        accessHash: digest(access),
        refreshHash: digest(refresh),
        accessExpiresAt: new Date(now.getTime() + accessSeconds * 1000),
      },
    });
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: accessSeconds,
      scope,
    };
  });
  if (result === "refresh_reuse") {
    console.info("[crm-mcp] refresh_rejected", { grantId, reason: "refresh_reuse" });
    return null;
  }
  return result;
}

export async function authenticate(value: string) {
  const now = new Date();
  const token = await db.crmMcpToken.findFirst({
    where: {
      accessHash: digest(value),
      accessExpiresAt: { gt: now },
      grant: activeGrantWhere(now),
    },
    select: {
      grant: {
        select: {
          id: true,
          userId: true,
          locale: true,
          clientId: true,
          sessionVersion: true,
          user: { select: { email: true, sessionVersion: true } },
        },
      },
    },
  });
  if (!token || token.grant.sessionVersion !== token.grant.user.sessionVersion)
    return null;
  const ctx = await connectorContext(token.grant.userId);
  if (!ctx) return null;
  if (!(await rateLimit("crm-mcp:" + token.grant.id, 120, 60)))
    return "limited";
  const used = await db.crmMcpGrant.updateMany({
    where: {
      id: token.grant.id,
      revokedAt: null,
      user: { sessionVersion: token.grant.sessionVersion },
    },
    data: { lastUsedAt: now },
  });
  if (!used.count) return null;
  return {
    ctx,
    grantId: token.grant.id,
    locale: isLocale(token.grant.locale) ? token.grant.locale : defaultLocale,
    clientId: token.grant.clientId,
    email: token.grant.user.email,
  };
}
