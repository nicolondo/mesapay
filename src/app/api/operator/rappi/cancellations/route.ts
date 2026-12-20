import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { operator, respond } from "@/lib/rappi/api";

export const GET = secureApi(async () => respond(async () => {
  const restaurantId = await operator(true);
  const cancellations = await db.rappiOrder.findMany({
    where: { store: { restaurantId }, state: "cancelled", orderId: { not: null } },
    select: {
      externalId: true, orderId: true, cancelledAt: true, cancellation: true,
      store: { select: { storeId: true } },
      order: { select: { shortCode: true, items: { select: { station: true, barSubStation: true, nameSnapshot: true, qty: true } } } },
    },
    orderBy: { cancelledAt: "desc" }, take: 50,
  });
  return { cancellations, now: new Date() };
}));
