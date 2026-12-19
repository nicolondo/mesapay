import { randomUUID } from "node:crypto";
import type { Prisma, RappiOrder, RappiStore } from "@prisma/client";
import { getTranslations } from "next-intl/server";
import { recordAuditEvent } from "@/lib/auditLog";
import { staffLocaleForCountry } from "@/lib/kds/autoFireTickets";
import { cancellation } from "./payload";
import { db } from "@/lib/db";
import { isModuleEnabled } from "@/lib/modules";
import { type RappiClient, platformClient } from "./client";
import { type Action, RappiError } from "./contract";
import { cancel, changed, locked, toKitchen } from "./kitchen";

export const tenantSelect = { enabledModules: true, suspended: true, country: true };
export function active(store: RappiStore & { restaurant: { enabledModules: unknown; suspended: boolean } }) {
  return store.enabled && !store.restaurant.suspended && isModuleEnabled(store.restaurant.enabledModules, "rappi");
}

export function minutesFor(row: Pick<RappiOrder, "minMinutes" | "maxMinutes">, minutes: number) {
  return Math.min(row.maxMinutes || 360, Math.max(row.minMinutes || 1, minutes));
}

export const leaseMs = 60000;

type Review = Extract<Action, { action: "resolve" | "check" }>;
type Transition = Exclude<Action, Review>;

// Proyección común para GET y POST. También recupera un intento que perdió
// el proceso entre la reserva en PostgreSQL y la escritura de la respuesta.
export function visibleState(row: Omit<RappiOrder, "storeKey">, now: Date) {
  const expired = row.deadlineAt && row.deadlineAt <= now;
  if (row.state === "accepted" && row.readyAttempts >= 3 && row.attempt) return "ready_manual";
  if ((row.state === "pending" || row.state === "unreadable") && expired) return "expired";
  const stale = !row.attemptedAt || row.attemptedAt.getTime() + leaseMs <= now.getTime();
  if (stale || row.lastError === "rappi_uncertain" || (expired && row.state !== "notifying")) {
    if (row.state === "taking") return "take_review";
    if (row.state === "rejecting") return "reject_review";
    if (row.state === "notifying") return "ready_review";
  }
  return row.state;
}

// La cancelación sustituye al aviso anterior. El acuse nunca cambia el
// estado operativo ni impide terminar la preparación en otra terminal.
export function noticeFor(row: Omit<RappiOrder, "storeKey">, now: Date) {
  const state = visibleState(row, now);
  if (state==="expired" || state==="cancelled" || state==="rejected") return state;
  return row.orderId && row.takenAt ? "accepted" : null;
}

function assertReview(row: RappiOrder, action: Review) {
  const state = visibleState(row, new Date());
  if (row.attempt !== action.attempt || !(state.endsWith("_review") || state === "ready_manual"))
    throw new RappiError("conflict");
  if (state === "ready_manual" && action.action === "resolve" && !action.confirmed)
    throw new RappiError("conflict");
  if (!row.lastError && row.attemptedAt && row.attemptedAt.getTime() + leaseMs > Date.now())
    throw new RappiError("in_flight");
}

async function reconcile(restaurantId: string, id: string, action: Review, injected: RappiClient | undefined, actor: string | null, device: string | null) {
  const row = await db.rappiOrder.findFirst({
    where: { id, store: { restaurantId } },
    include: { store: { include: { restaurant: { select: tenantSelect } } } },
  });
  if (!row || !active(row.store)) throw new RappiError("not_found", 404);
  assertReview(row, action);
  const { store } = row;
  const events = action.action === "check"
    ? await (injected ?? await platformClient(store.restaurant.country)).events(row.externalId)
    : [];
  // rp_en_managing-user-orders_.txt:134-164. El orden del arreglo no es
  // garantía cronológica. Una cancelación prevalece, la ausencia no confirma nada.
  const cancelled = events.find(event => cancellation.has(event));
  const evidence = row.state === "taking" ? "taken_visible_order"
    : row.state === "notifying" || row.state === "accepted" ? "ready_for_pick_up" : null;
  if (action.action === "check" && !cancelled && !(evidence && events.includes(evidence)))
    throw new RappiError("inconclusive");
  const confirmed = action.action === "resolve" ? action.confirmed : !cancelled;
  const t = await getTranslations({ locale: staffLocaleForCountry(store.restaurant.country), namespace: "opAdmin" });
  const sync = await db.$transaction(async tx => {
    const current = await locked(tx, id);
    assertReview(current, action);
    const now = new Date();
    const fallback = current.deadlineAt && current.deadlineAt <= now ? "expired"
      : current.items === null ? "unreadable" : "pending";
    const data: Prisma.RappiOrderUpdateInput = !confirmed
      ? { state: current.state === "notifying" ? "accepted" : fallback }
      : current.state === "taking" ? { state: "taken", takenAt: now }
      : current.state === "rejecting" ? { state: "rejected", rejectedAt: now }
      : { state: "ready", readyAt: now };
    const manual = !confirmed && current.state === "notifying" && current.readyAttempts >= 3;
    if (cancelled) await cancel(tx, restaurantId, current, cancelled);
    else await tx.rappiOrder.update({ where: { id }, data: {
      ...data, actedBy: actor,
      ...(current.state==="taking" || current.state==="rejecting"
        ? { decisionActor: actor, decisionDevice: device } : {}),
      attempt: manual ? randomUUID() : null,
      lastError: manual ? "ready_limit" : null,
    } });
    const outcome = cancelled ? "cancelled" : current.state === "taking" ? (confirmed ? "taken" : "untaken")
      : current.state === "rejecting" ? (confirmed ? "rejected" : "unrejected") : (confirmed ? "ready" : "unready");
    await recordAuditEvent({
      restaurantId, target: { type: "RappiOrder", id }, kind: "rappi.resolve",
      summary: t("audit_rappi_" + outcome, { id: current.externalId }),
      diff: { before: { state: current.state, attempt: current.attempt },
        after: { state: cancelled ? "cancelled" : data.state, confirmed, source: action.action, cancelled } },
    }, tx);
    await changed(tx, restaurantId, id);
    return !cancelled && data.state === "taken";
  });
  if (sync) return act(restaurantId, id, { action: "sync" }, injected);
  return resultOf(id);
}

async function resultOf(id: string) {
  const row = await db.rappiOrder.findUniqueOrThrow({ where: { id } });
  return { id, state: visibleState(row, new Date()), orderId: row.orderId };
}

async function claim(restaurantId: string, id: string, action: Transition, actor: string | null, version: string | null | undefined, device: string | null) {
  return db.$transaction(async tx => {
    const match = await tx.rappiOrder.findFirst({ where: { id, store: { restaurantId } }, select: { storeKey: true } });
    if (!match) throw new RappiError("not_found", 404);
    const store = await tx.rappiStore.findUniqueOrThrow({
      where: { id: match.storeKey }, include: { restaurant: { select: tenantSelect } },
    });
    if (!active(store)) throw new RappiError("not_found", 404);
    const row = await locked(tx, id);
    if (version && version !== row.updatedAt.toISOString()) throw new RappiError("conflict");
    if (action.action === "ack") {
      if (row.noticeAck===action.notice || noticeFor(row,new Date())!==action.notice)
        throw new RappiError("conflict");
      await tx.rappiOrder.update({ where: { id }, data: { noticeAck: action.notice } });
      await changed(tx, restaurantId, id);
      return { store, row, attempt: null };
    }
    if (action.action === "discard") {
      if (visibleState(row, new Date()) !== "unreadable" || !row.externalId.startsWith("missing:"))
        throw new RappiError("conflict");
      const t = await getTranslations({ namespace: "opAdmin", locale: staffLocaleForCountry(store.restaurant.country) });
      await tx.rappiOrder.update({ where: { id }, data: { state: "discarded", actedBy: actor } });
      await recordAuditEvent({ restaurantId, kind: "rappi.discard", target: { type: "RappiOrder", id },
        summary: t("audit_rappi_discard"), diff: { before: { state: row.state }, after: { state: "discarded" } } }, tx);
      await changed(tx, restaurantId, id);
      return { store, row, attempt: null };
    }
    if (action.action === "sync") {
      if (row.state !== "taken") throw new RappiError("conflict");
      return { store, row, attempt: null };
    }
    const now = new Date();
    const ready = action.action === "ready";
    const state = ready ? "notifying" : action.action === "accept" ? "taking" : "rejecting";
    // Un corte de proceso deja el intento durable. Sólo se puede retomar la misma
    // decisión tras la concesión, nunca convertir una aceptación incierta en rechazo.
    const retry = row.state === state && ((ready && !!row.lastError) ||
      (row.attemptedAt && now.getTime() - row.attemptedAt.getTime() >= leaseMs));
    const rejectUnreadable = row.state === "unreadable" && action.action === "reject";
    if (rejectUnreadable && row.externalId.startsWith("missing:")) throw new RappiError("missing_order_id");
    if (!retry && !rejectUnreadable && row.state !== (ready ? "accepted" : "pending")) throw new RappiError("conflict");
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
    const data: Prisma.RappiOrderUpdateInput = { state, attempt, attemptedAt: now, lastError: null, actedBy: actor };
    // Reservar antes del POST: un reinicio en vuelo también consume el cupo.
    if (ready) data.readyAttempts = { increment: 1 };
    else { data.decisionDevice = device; data.decisionActor = actor; }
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

export async function act(restaurantId: string, id: string, action: Action, injected?: RappiClient,
  actor: string | null = null, version?: string | null, device: string | null = null):
  ReturnType<typeof resultOf> {
  if (action.action === "resolve" || action.action === "check")
    return reconcile(restaurantId, id, action, injected, actor, device);
  const claimed = await claim(restaurantId, id, action, actor, version, device);
  if (!claimed) throw new RappiError("expired");
  const { store, row, attempt } = claimed;
  if (attempt) {
    let failure: RappiError | null = null;
    try {
      const client = injected ?? await platformClient(store.restaurant.country);
      if (action.action === "accept") await client.take(store.storeId, row.externalId, action.minutes);
      if (action.action === "reject") await client.reject(store.storeId, row.externalId, action.rejection);
      if (action.action === "ready") await client.ready(store.storeId, row.externalId);
    } catch (e) {
      failure = e instanceof RappiError ? e : new RappiError("rappi_uncertain", 502);
    }
    const now = new Date();
    const ready = action.action === "ready";
    const uncertain = failure && (failure.code === "rappi_uncertain" || failure.code === "rappi_transition"
      || row.state === "taking" || row.state === "rejecting" || row.state === "notifying");
    const data: Prisma.RappiOrderUpdateManyMutationInput = failure
      ? {
        lastError: uncertain ? "rappi_uncertain" : failure.code,
        // Ante un timeout de take/reject conservar dirección del intento.
        state: uncertain ? undefined : ready ? "accepted" : row.deadlineAt! <= now ? "expired" : row.state,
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
  return resultOf(id);
}
