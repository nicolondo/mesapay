import { z } from "zod";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { type RappiClient, platformClient } from "./client";
import { RappiError } from "./contract";
import { cancel, changed, json, locked } from "./kitchen";
import { act, active, minutesFor, tenantSelect } from "./orders";
import { envelope, parseOrder, partialOrder, signatureParts } from "./payload";
import { authenticate, platformSecrets } from "./secrets";

async function storeFor(storeId: string) {
  const store = await db.rappiStore.findUnique({
    where: { storeId }, include: { restaurant: { select: tenantSelect } },
  });
  return store && active(store) ? store : null;
}

type Store = NonNullable<Awaited<ReturnType<typeof storeFor>>>;
type Envelope = NonNullable<ReturnType<typeof envelope>>;

type Schedule = (work: () => Promise<void>) => void;
export async function receive(raw: Buffer, signature: string | null, injected?: RappiClient, schedule?: Schedule) {
  if (!signature || !signatureParts(signature)) throw new RappiError("unauthorized", 401);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { throw new RappiError("unauthorized", 401); }
  const meta = envelope(body);
  if (!meta) throw new RappiError("unauthorized", 401);
  const [store, platform] = await Promise.all([storeFor(meta.storeId), platformSecrets()]);
  if (!authenticate(raw, signature, meta.kind, platform, store) || !store)
    throw new RappiError("unauthorized", 401);
  if (meta.kind === "PING") return true;
  await record(store, meta, body, raw.toString("utf8"), injected, false, schedule);
  return false;
}

async function record(store: Store, meta: Envelope, body: unknown, raw: string, injected?: RappiClient, poll = false, schedule?: Schedule) {
  const { kind } = meta;
  // Un hash sólo deduplica el original sin id. Nunca se usa en una URL de Rappi.
  const externalId = meta.externalId ?? "missing:" + createHash("sha256").update(raw).digest("hex");
  const storeKey = store.id;
  const restaurantId = store.restaurantId;
  const receivedAt = new Date();
  // Primero conservar el crudo. Si el proceso cae, 'received' permite localizar el reenvío.
  const event = await db.rappiEvent.create({ data: {
    storeKey, externalId, receivedAt, rawEnc: encrypt(raw), kind: poll ? "GET_ORDERS" : kind,
    result: "received",
  }, select: { id: true } });

  async function mark(result: string) {
    await db.rappiEvent.update({ where: { id: event.id }, data: { result } });
  }
  const scheduled = kind === "NEW_ORDER_SCHEDULED";
  const parsed = (() => {
    if (meta.cancellation || !meta.externalId) return null;
    try {
      const parsed = parseOrder(body, scheduled);
      // PostgreSQL JSONB no admite U+0000 ni sustitutos sin pareja.
      if (/\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(JSON.stringify(parsed))) return null;
      return parsed;
    }
    catch { return null; }
  })();
  const deadline = new Date(receivedAt.getTime() + store.deadlineMinutes * 60000);

  const created = await db.$transaction(async tx => {
    // El advisory lock también cubre la fila todavía inexistente. Después se toma
    // el mismo FOR UPDATE que usa cocina; la UNIQUE sigue siendo la última defensa.
    const key = { storeKey, externalId };
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${storeKey + ":" + externalId}), 742)`;
    const existing = await tx.rappiOrder.findUnique({
      where: { storeKey_externalId: key }, select: { id: true },
    });
    const row = existing && await locked(tx, existing.id);
    let result = "duplicate";
    let acceptedInput = null;
    if (meta.cancellation && row?.state !== "cancelled") {
      if (row) {
        await cancel(tx, restaurantId, row, meta.cancellation);
        await changed(tx, restaurantId, row.id);
      } else {
        const stub = await tx.rappiOrder.create({ data: {
          ...key, state: "cancelled", cancellation: meta.cancellation, cancelledAt: receivedAt,
        } });
        await changed(tx, restaurantId, stub.id);
      }
      result = "cancelled";
    } else if (!meta.cancellation && !parsed && (!row || (row.state === "scheduled" && !scheduled))) {
      const { partialItems, total } = partialOrder(body);
      const data = {
        state: "unreadable" as const, partialItems, totals: total ? json(total) : Prisma.DbNull,
        items: Prisma.DbNull, deadlineAt: scheduled ? null : deadline,
      };
      const next = row
        ? await tx.rappiOrder.update({ where: { id: row.id }, data })
        : await tx.rappiOrder.create({ data: { ...key, ...data } });
      await changed(tx, restaurantId, next.id);
      result = next.state;
    } else if (parsed && (!row || (!scheduled && (row.state === "scheduled" || row.state === "unreadable")))) {
      const customer = z.object({ customer: z.object({ first_name: z.string().trim().min(1).max(100) }) }).safeParse(body);
      const data = {
        firstNameEnc: customer.success ? encrypt(customer.data.customer.first_name) : null,
        ...parsed, totals: json(parsed.totals), items: json(parsed.items), discounts: json(parsed.discounts),
        deliveryDiscount: parsed.deliveryDiscount == null ? Prisma.DbNull : json(parsed.deliveryDiscount),
        state: scheduled ? "scheduled" as const : "pending" as const,
        deadlineAt: scheduled ? null : row?.deadlineAt ?? deadline, partialItems: [],
      };
      const next = row
        ? await tx.rappiOrder.update({ where: { id: row.id }, data })
        : await tx.rappiOrder.create({ data: { ...key, ...data } });
      await changed(tx, restaurantId, next.id);
      result = next.state;
      if (!scheduled) acceptedInput = next;
    } else if (row?.state === "cancelled" && !meta.cancellation) result = "ignored_cancelled";
    await tx.rappiEvent.update({ where: { id: event.id }, data: { result } });
    return acceptedInput;
  }).catch(async () => {
    await mark("failed");
    throw new RappiError("processing_failed", 503);
  });

  if (created && store.autoAccept) {
    const auto = async () => {
      try {
        const current = await storeFor(store.storeId);
        if (!current?.autoAccept || current.id !== storeKey) return;
        await act(restaurantId, created.id, { action: "accept", minutes: minutesFor(created, current.cookingMinutes) }, injected);
        await mark("accepted");
      } catch (err) {
        // El pedido sigue en bandeja aunque falle la comunicación o se corte after().
        await mark(err instanceof RappiError ? err.code : "failed");
      }
    };
    if (schedule) schedule(auto);
    else await auto();
  }
}

// Servicio deliberadamente sin cron ni ruta pública. El GET cambia READY a SENT.
export async function pollStore(storeId: string, injected?: RappiClient) {
  const store = await storeFor(storeId);
  if (!store?.pollEnabled) throw new RappiError("poll_disabled");
  const client = injected ?? await platformClient(store.restaurant.country);
  const claim = await db.rappiStore.updateMany({
    where: { id: store.id, enabled: true, pollEnabled: true,
      OR: [{ lastPollAt: null }, { lastPollAt: { lte: new Date(Date.now() - 45000) } }] },
    data: { lastPollAt: new Date() },
  });
  if (!claim.count) throw new RappiError("poll_too_soon", 429);
  const batch = await client.orders(storeId);
  let failed = 0;
  for (const body of batch) {
    const meta = envelope(body);
    if (!meta || meta.kind !== "NEW_ORDER" || meta.storeId !== storeId) { failed++; continue; }
    try { await record(store, meta, body, JSON.stringify(body), client, true); }
    catch { failed++; }
  }
  return { received: batch.length, failed };
}
