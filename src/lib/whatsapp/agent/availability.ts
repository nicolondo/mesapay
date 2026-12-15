import { storeTransaction } from "../store/retry";
import type { Prisma, WaAgentSettings } from "@prisma/client";
import { rateLimit, rateLimitAvailable } from "@/lib/rateLimit";
import { databaseNow } from "../store/clock";
import { sessionOpen } from "../store/connection";
import { nextOpening, paused, settings } from "./schedule";

type Tx = Prisma.TransactionClient;
const hour = 3600_000;
const daySeconds = 86400;
const day = daySeconds * 1000;

// El presupuesto cambia a medianoche de Bogotá, independientemente del
// horario de atención. Sólo el planificador hace la reserva atómica.
export function dailyResetAt(now: Date) {
  const offset = 5 * hour;
  return new Date((Math.floor((+now - offset) / day) + 1) * day + offset);
}

export function dailyQuota(tx: Tx, now: Date, ownerId: string | null, limit: number) {
  const offset = 5 * hour;
  const bucket = { tx, now: new Date(+now - offset) };
  const subject = "wa:daily:" + ownerId;
  return {
    resetAt: dailyResetAt(now),
    async status(): Promise<"zero" | "exhausted" | "ok"> {
      if (limit <= 0) return "zero";
      if (!ownerId) return "ok"; // Sin dueño no hay consumo. ownerReady impide operar.
      return await rateLimitAvailable(subject, limit, daySeconds, bucket) ? "ok" : "exhausted";
    },
    reserve: () => !!ownerId && limit > 0 && rateLimit(subject, limit, daySeconds, bucket),
    notice: () => !!ownerId && rateLimit("wa:budget-notice:" + ownerId, 1, daySeconds, bucket),
  };
}

export async function chatLimits(tx: Tx, chatId: string, now: Date, config: WaAgentSettings) {
  async function windowLimit(limit: number, ms: number, outcome?: "replied") {
    if (limit <= 0) return { blocked: true, blockedUntil: null };
    // Si se bajó el límite puede sobrar más de una ejecución. La que
    // libera el cupo es la N-ésima más reciente, no la primera de la hora.
    const run = await tx.waAgentRun.findFirst({
      where: { chatId, startedAt: { gt: new Date(+now - ms) }, outcome },
      select: { startedAt: true }, orderBy: { startedAt: "desc" }, skip: limit - 1,
    });
    return { blocked: !!run, blockedUntil: run ? new Date(+run.startedAt + ms) : null };
  }
  return {
    hourly: await windowLimit(config.maxRunsPerHour, hour),
    loop: await windowLimit(config.maxRepliesPerWindow, config.loopWindowMinutes * 60000, "replied"),
  };
}

// Instantánea informativa para el panel. No reclama un turno ni reserva
// cuota. El worker vuelve a comprobar los límites al reclamar cada turno.
export function agentAvailability(chatId: string, tx?: Tx) {
  const read = async (client: Tx) => {
    const now = await databaseNow(client);
    const config = await settings(client);
    const state = await client.waConnection.findUnique({ where: { id: "platform" }, select: {
      agentEnabled: true, status: true, desiredState: true, disconnectRequestedAt: true,
      owner: { select: { id: true, role: true } },
    } });
    const chat = await client.waChat.findUniqueOrThrow({ where: { id: chatId },
      select: { pausedAt: true, pausedReason: true, agentState: true } });
    const ownerId = state?.owner?.role === "platform_admin" ? state.owner.id : null;
    const daily = dailyQuota(client, now, ownerId, config.dailyBudgetRuns);
    const opening = nextOpening(now, config.businessHours);
    return {
      sessionOpen: !!state && sessionOpen(state), agentEnabled: !!state?.agentEnabled, ownerReady: !!ownerId,
      paused: paused(chat, config, now), outsideHoursUntil: +opening > +now ? opening : null,
      dailyBudget: await daily.status(), dailyResetAt: daily.resetAt,
      ...await chatLimits(client, chatId, now, config),
    };
  };
  return tx ? read(tx) : storeTransaction(read, { isolationLevel: "RepeatableRead" });
}
