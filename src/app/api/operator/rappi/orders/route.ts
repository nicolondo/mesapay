import { tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { operator, respond } from "@/lib/rappi/api";
import { loadMappings } from "@/lib/rappi/kitchen";
import { type Item } from "@/lib/rappi/payload";
import { deviceId } from "@/lib/rappi/contract";
import { leaseMs, noticeFor, visibleState } from "@/lib/rappi/orders";

export const GET = secureApi(async (req: Request) => respond(async () => {
  const query = new URL(req.url).searchParams;
  const restaurantId = await operator();
  const cursor = query.get("cursor");
  const history = query.get("history") === "1";
  const now = new Date();
  const notices = !history && query.get("notices")==="1";
  const device = deviceId(req);
  const elsewhere = device ? { OR: [{ decisionDevice: null }, { decisionDevice: { not: device } }] } : {};
  // Filtrar antes de paginar: nunca ocultar el pedido 51 detrás de avisos ya leídos.
  const extra: import("@prisma/client").Prisma.RappiOrderWhereInput[] = notices ? [
    { state: "cancelled", noticeAck: { not: "cancelled" } },
    { state: "rejected", noticeAck: { not: "rejected" }, ...elsewhere },
    { state: "ready", noticeAck: { not: "accepted" }, takenAt: { not: null }, ...elsewhere },
    { state: "expired", noticeAck: { not: "expired" } },
    { state: { in: ["pending","unreadable"] }, deadlineAt: { lte: now }, noticeAck: { not: "expired" } },
  ] : [];
  const [rows, map] = await Promise.all([
    db.rappiOrder.findMany({
      where: {
        store: { restaurantId, enabled: true },
        ...(history ? {} : { OR: [
          { state: { in: ["scheduled", "taking", "rejecting", "taken", "accepted", "notifying"] } },
          { state: { in: ["pending", "unreadable"] }, deadlineAt: { gt: now } },
          { state: "unreadable", deadlineAt: null },
          ...extra,
        ] }),
        ...(cursor ? { id: { lt: cursor } } : {}),
      },
      orderBy: { id: "desc" }, take: 51, omit: { storeKey: true },
      include: { store: { select: { storeId: true, cookingMinutes: true } } },
    }),
    loadMappings(db, restaurantId),
  ]);
  const orders = rows.slice(0, 50).map(({ store, ...o }) => {
    const state = visibleState(o, now);
    const event = notices ? noticeFor(o,now) : null;
    const own = device && o.decisionDevice===device && (event==="accepted" || event==="rejected");
    return {
      ...o, decisionDevice: undefined, noticeAck: undefined,
      notice: own || o.noticeAck===event ? null : event,
      firstNameEnc: undefined, firstName: history ? null : tryDecrypt(o.firstNameEnc),
      defaultMinutes: store.cookingMinutes, storeId: store.storeId, externalId: o.externalId.startsWith("missing:") ? null : o.externalId,
      state, attempt: state.endsWith("_review") || state === "ready_manual" ? o.attempt : null,
      retryAt: o.attemptedAt && ["taking", "rejecting", "notifying"].includes(o.state)
        ? new Date(o.attemptedAt.getTime() + leaseMs) : null,
      items: o.orderId ? o.items : ((o.items ?? []) as Item[]).map(line => map(line).snapshot),
    };
  });
  return { orders, now, restaurantId, next: rows.length > 50 ? orders[49].id : null };
}));
