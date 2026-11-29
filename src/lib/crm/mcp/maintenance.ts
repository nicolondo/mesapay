import { db } from "@/lib/db";

export async function purgeCrmCredentials(now = new Date()) {
  await db.crmMcpCode.deleteMany({ where: { expiresAt: { lte: now } } });
  // A token row also holds its refresh hash. Keep rotated hashes for replay
  // detection until the grant expires, then the FK cascades to all tokens.
  await db.crmMcpGrant.deleteMany({ where: { expiresAt: { lte: now } } });
  await db.crmMcpClient.deleteMany({
    where: {
      createdAt: { lt: new Date(now.getTime() - 30 * 86400_000) },
      grants: { none: {} },
    },
  });
}
