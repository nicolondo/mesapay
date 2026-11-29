import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { resolveCrmContext } from "@/lib/crm/access";
import {
  authorization,
  digest,
  resource,
  scope,
  secret,
  verifier,
} from "./protocol";
import { rateLimit } from "@/lib/rateLimit";

const accessSeconds = 3600;
const lifetime = 30 * 86400_000;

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

export async function issueCode(userId: string, params: unknown) {
  const request = await authorizationRequest(params);
  if (!request || !(await connectorContext(userId))) return null;
  const code = secret();
  await db.crmMcpGrant.create({
    data: {
      userId,
      clientId: request.client.id,
      expiresAt: new Date(Date.now() + lifetime),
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
  const grantWhere = { clientId, revokedAt: null, expiresAt: { gt: now } };
  return db.$transaction(async (tx) => {
    let grantId: string;
    if (p.get("grant_type") === "authorization_code") {
      const v = verifier.safeParse(p.get("code_verifier"));
      if (!v.success) return null;
      const where = {
        hash: digest(p.get("code") ?? ""),
        redirectUri: p.get("redirect_uri") ?? "",
        challenge: digest(v.data),
        expiresAt: { gt: now },
        grant: grantWhere,
      };
      const row = await tx.crmMcpCode.findFirst({
        where,
        include: { grant: true },
      });
      if (!row || !(await connectorContext(row.grant.userId, tx))) return null;
      if (
        !(
          await tx.crmMcpCode.updateMany({
            where: { ...where, usedAt: null },
            data: { usedAt: now },
          })
        ).count
      ) {
        await tx.crmMcpGrant.update({
          where: { id: row.grantId },
          data: { revokedAt: now },
        });
        return null;
      }
      grantId = row.grantId;
    } else if (p.get("grant_type") === "refresh_token") {
      const where = {
        refreshHash: digest(p.get("refresh_token") ?? ""),
        grant: grantWhere,
      };
      const row = await tx.crmMcpToken.findFirst({
        where,
        include: { grant: true },
      });
      if (!row || !(await connectorContext(row.grant.userId, tx))) return null;
      if (
        !(
          await tx.crmMcpToken.updateMany({
            where: { ...where, rotatedAt: null },
            data: { rotatedAt: now },
          })
        ).count
      ) {
        await tx.crmMcpGrant.update({
          where: { id: row.grantId },
          data: { revokedAt: now },
        });
        return null;
      }
      grantId = row.grantId;
    } else return null;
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
}

export async function authenticate(value: string) {
  const now = new Date();
  const token = await db.crmMcpToken.findFirst({
    where: {
      accessHash: digest(value),
      rotatedAt: null,
      accessExpiresAt: { gt: now },
      grant: { revokedAt: null, expiresAt: { gt: now } },
    },
    select: {
      grant: {
        select: {
          id: true,
          userId: true,
          clientId: true,
          user: { select: { email: true } },
        },
      },
    },
  });
  if (!token) return null;
  const ctx = await connectorContext(token.grant.userId);
  if (!ctx) return null;
  if (!(await rateLimit("crm-mcp:" + token.grant.id, 120, 60)))
    return "limited";
  await db.crmMcpGrant.update({
    where: { id: token.grant.id },
    data: { lastUsedAt: now },
  });
  return { ctx, clientId: token.grant.clientId, email: token.grant.user.email };
}
