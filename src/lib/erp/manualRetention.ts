import { db, type Prisma } from "@/lib/db";

// El evento de provisión identifica el concepto manual incluso si ya existía,
// se renombra o comparte tarifa con otro concepto del catálogo.
export const manualRetentionEventId = (restaurantId: string) => `retention-1pct:${restaurantId}`;

export async function manualRetentionId(restaurantId: string, tx: Prisma.TransactionClient = db) {
  const event = await tx.auditEvent.findUnique({
    where: { id: manualRetentionEventId(restaurantId) },
    select: { targetId: true },
  });
  return event?.targetId ?? null;
}
