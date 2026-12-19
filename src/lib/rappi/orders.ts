import { randomUUID } from "node:crypto";
import type { Prisma, RappiOrder, RappiStore } from "@prisma/client";
import { db } from "@/lib/db";
import { isModuleEnabled } from "@/lib/modules";
import { type RappiClient, platformClient } from "./client";
import { type Action, RappiError } from "./contract";
import { changed, locked, toKitchen } from "./kitchen";

export const tenantSelect = { enabledModules: true, suspended: true, country: true };
export function active(store: RappiStore & { restaurant: { enabledModules: unknown; suspended: boolean } }) {
  return store.enabled && !store.restaurant.suspended && isModuleEnabled(store.restaurant.enabledModules, "rappi");
}

export function minutesFor(row: Pick<RappiOrder, "minMinutes" | "maxMinutes">, minutes: number) {
  return Math.min(row.maxMinutes || 360, Math.max(row.minMinutes || 1, minutes));
}

export const leaseMs = 60000;

async function claim(restaurantId: string, id: string, action: Action) {
  return db.$transaction(async tx => {
    const match = await tx.rappiOrder.findFirst({ where: { id, store: { restaurantId } }, select: { storeKey: true } });
    if (!match) throw new RappiError("not_found", 404);
    const store = await tx.rappiStore.findUniqueOrThrow({
      where: { id: match.storeKey }, include: { restaurant: { select: tenantSelect } },
    });
    if (!active(store)) throw new RappiError("not_found", 404);
    const row = await locked(tx, id);
    if (action.action === "sync") {
      if (row.state !== "taken") throw new RappiError("conflict");
      return { store, row, attempt: null };
    }
    const now = new Date();
    const ready = action.action === "ready";
    const state = ready ? "notifying" : action.action === "accept" ? "taking" : "rejecting";
    // Un corte de proceso deja el intento durable. Sólo se puede retomar la misma
    // decisión tras la concesión, nunca convertir una aceptación incierta en rechazo.
    const retry = row.state === state && row.attemptedAt && now.getTime() - row.attemptedAt.getTime() >= leaseMs;
    if (!retry && row.state !== (ready ? "accepted" : "pending")) throw new RappiError("conflict");
    if (!ready && (!row.deadlineAt || row.deadlineAt <= now)) {
      if (!retry) {
        await tx.rappiOrder.update({ where: { id }, data: { state: "expired" } });
        await changed(tx, restaurantId, id);
      }
      return null;
    }
    if (ready && row.readyAttempts >= 3) throw new RappiError("ready_limit");
    if (action.action === "accept" && minutesFor(row, action.minutes) !== action.minutes)
      throw new RappiError("invalid_minutes", 400);
    const attempt = randomUUID();
    const data: Prisma.RappiOrderUpdateInput = { state, attempt, attemptedAt: now, lastError: null };
    // Reservar antes del POST: un reinicio en vuelo también consume el cupo.
    if (ready) data.readyAttempts = { increment: 1 };
    if (action.action === "accept") {
      if (retry && row.cookingMinutes !== action.minutes) throw new RappiError("conflict");
      data.cookingMinutes = action.minutes;
      data.consumeStock = store.consumeStock;
    }
    if (action.action === "reject") {
      if (retry && row.rejection !== action.rejection.reason) throw new RappiError("conflict");
      data.rejection = action.rejection.reason;
    }
    await tx.rappiOrder.update({ where: { id }, data });
    await changed(tx, restaurantId, id);
    return { store, row, attempt };
  });
}

export async function act(restaurantId: string, id: string, action: Action, injected?: RappiClient) {
  const claimed = await claim(restaurantId, id, action);
  if (!claimed) throw new RappiError("expired");
  const { store, row, attempt } = claimed;
  if (attempt) {
    let failure: RappiError | null = null;
    try {
      const client = injected ?? platformClient(store.restaurant.country);
      if (action.action === "accept") await client.take(store.storeId, row.externalId, action.minutes);
      if (action.action === "reject") await client.reject(store.storeId, row.externalId, action.rejection);
      if (action.action === "ready") await client.ready(store.storeId, row.externalId);
    } catch (e) {
      failure = e instanceof RappiError ? e : new RappiError("rappi_uncertain", 502);
    }
    const now = new Date();
    const ready = action.action === "ready";
    const uncertain = failure && (failure.code === "rappi_uncertain" || row.state === "taking" || row.state === "rejecting");
    const data: Prisma.RappiOrderUpdateManyMutationInput = failure
      ? {
        lastError: uncertain ? "rappi_uncertain" : failure.code,
        // Ante un timeout de take/reject conservar dirección del intento.
        state: ready ? "accepted" : uncertain ? undefined : row.deadlineAt! <= now ? "expired" : "pending",
      }
      : action.action === "accept" ? { state: "taken", takenAt: now }
      : ready ? { state: "ready", readyAt: now }
      : { state: "rejected", rejectedAt: now };
    if (ready && (failure?.code === "rappi_not_configured" || failure?.code === "rappi_auth"))
      data.readyAttempts = { decrement: 1 };
    const applied = await db.$transaction(async tx => {
      const result = await tx.rappiOrder.updateMany({
        where: { id, attempt, state: { in: ["taking", "rejecting", "notifying"] } }, data,
      });
      if (result.count) await changed(tx, restaurantId, id);
      return result.count;
    });
    if (!applied) throw new RappiError("conflict"); // llegó una cancelación durante HTTP
    if (failure) throw failure;
  }
  if (action.action === "accept" || action.action === "sync") {
    try {
      await toKitchen(id, store);
    } catch (error) {
      if (error instanceof RappiError) throw error;
      await db.rappiOrder.updateMany({ where: { id, state: "taken" }, data: { lastError: "sync_required" } });
      throw new RappiError("sync_required", 503);
    }
  }
  return db.rappiOrder.findUniqueOrThrow({ where: { id }, select: { id: true, state: true, orderId: true } });
}
