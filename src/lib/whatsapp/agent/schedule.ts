import { businessZone } from "./businessZone";
import type { Prisma, WaAgentSettings, WaChat } from "@prisma/client";
import { databaseNow } from "../store/clock";

type Tx = Prisma.TransactionClient;
function minute(value: unknown, fallback: number) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 24) return value * 60;
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(value)) return fallback;
  const [h,m] = value.split(":").map(Number);
  return 60*h + m;
}

// businessHours = {start:"07:00", end:"22:00", timeZone:"America/Bogota"}.
// Admitir turnos nocturnos. Los dos extremos iguales indican 24 horas.
export function nextOpening(date: Date, hours: Prisma.JsonValue): Date {
  const h = hours && typeof hours === "object" && !Array.isArray(hours) ? hours : {};
  const start = minute(h.start ?? h.startHour, 420) % 1440;
  const end = minute(h.end ?? h.endHour, 1320);
  if (start === end || start === 0 && end === 1440) return date;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: businessZone(hours), hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  });
  const local = (d: Date) => minute(formatter.format(d), 0);
  const current = local(date);
  const open = (m: number) => start < end ? m >= start && m < end : m >= start || m < end;
  if (open(current)) return date;
  // Ajustar también si cambia el desfase local durante la noche.
  const next = new Date((Math.floor(+date / 60000) + (start - current + 1440) % 1440) * 60000);
  const offset = (start - local(next) + 2160) % 1440 - 720;
  const adjusted = new Date(+next + offset * 60000);
  return +adjusted > +date && open(local(adjusted)) ? adjusted : next;
}

export async function settings(tx: Tx) {
  // Sin upsert: ON CONFLICT DO UPDATE esperaría a la fila si otra transacción
  // la retiene (p. ej. el panel recién creada), aun después de un chat. Con
  // DO NOTHING nunca espera por una fila confirmada.
  const row = await tx.waAgentSettings.findUnique({ where: { id: "platform" } });
  if (row) return row;
  await tx.waAgentSettings.createMany({ data: [{ id: "platform" }], skipDuplicates: true });
  return tx.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
}

export function paused(chat: Pick<WaChat, "agentState" | "pausedReason" | "pausedAt">, config: WaAgentSettings, now: Date) {
  const hours = config.pauseHoursAfterHuman ?? 0;
  return chat.agentState === "paused_human" &&
    (hours <= 0 || chat.pausedReason === "manual" || !chat.pausedAt || +chat.pausedAt + hours * 3600_000 > +now);
}

export function replyAfterGrouping(first: Date, latest: Date, config: WaAgentSettings) {
  const due = Math.min(+latest + 1000 * Math.max(0, config.debounceSeconds),
    +first + 1000 * Math.max(0, config.maxDebounceSeconds));
  return nextOpening(new Date(Math.max(+latest, due)), config.businessHours);
}

// Se ejecuta en la misma transacción que el entrante. Una caída entre el
// registro y el siguiente tick no pierde la intención de responder.
export async function onInbound(tx: Tx, chat: WaChat, sentAt: Date) {
  if (chat.agentMode === "off" || chat.optedOutAt || chat.identityConflictAt ||
      chat.agentState === "opted_out" || chat.agentState === "escalated") return;
  const state = await tx.waConnection.findUnique({ where: { id: "platform" }, select: { agentEnabled: true } });
  // Un mensaje ya acusado puede persistirse desde un lote en pleno
  // reinicio. Dejar pendiente el turno, sin ejecutarlo hasta la apertura.
  if (!state?.agentEnabled) return;
  const now = await databaseNow(tx);
  const config = await settings(tx);
  if (config.dailyBudgetRuns <= 0 || paused(chat, config, now)) return;
  // Un lote de la parada puede llegar horas después de sentAt. Ni la
  // reimportación ni otro entrante durante una ejecución rejuvenecen el turno.
  const first = chat.agentState === "pending" || chat.agentState === "running" ? chat.pendingSince : null;
  const pendingSince = new Date(Math.min(+now, +sentAt, +(first ?? now)));
  await tx.waChat.update({ where: { id: chat.id }, data: {
    agentState: "pending", pendingSince, replyDueAt: replyAfterGrouping(pendingSince, now, config),
    pausedAt: null, pausedReason: null,
  } });
}
