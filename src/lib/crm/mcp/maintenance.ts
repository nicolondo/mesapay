import type { Prisma } from "@prisma/client";
import { retentionCutoff } from "./grant";
import { db } from "@/lib/db";

export async function purgeCrmCredentials(
  now = new Date(),
  client: Prisma.TransactionClient = db,
) {
  const abandonedBefore = new Date(now.getTime() - 24 * 3600_000);
  await client.crmMcpGrant.deleteMany({
    where: {
      tokens: { none: {} },
      OR: [
        { code: { expiresAt: { lt: abandonedBefore } } },
        // Earlier sweeps may have removed the five-minute code already.
        {
          code: null,
          createdAt: { lt: new Date(abandonedBefore.getTime() - 300_000) },
        },
      ],
    },
  });
  await client.crmMcpCode.deleteMany({ where: { expiresAt: { lte: now } } });
  const cutoff = retentionCutoff(now);
  // After a rotated hash is purged, replay is rejected as unknown without
  // revoking the grant. An unrotated refresh remains usable across inactivity.
  await client.crmMcpToken.deleteMany({ where: { rotatedAt: { lt: cutoff } } });
  await client.crmMcpGrant.deleteMany({ where: { revokedAt: { lt: cutoff } } });
  await client.crmMcpClient.deleteMany({
    where: {
      createdAt: { lt: new Date(now.getTime() - 30 * 86400_000) },
      grants: { none: {} },
    },
  });
}
