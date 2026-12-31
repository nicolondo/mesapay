// Una sola fuente de verdad del próximo contacto de venta: la usan el barrido
// (followUp.ts, claimSales) para decidir y la línea del chat (panel/agent.ts)
// para mostrarlo. Si la línea muestra una fecha es porque el barrido, con los
// mismos datos, programaría ese contacto.
import { Prisma, type WaAgentSettings, type WaChat, type WaConnection, type WaFollowUpKind } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { agentAvailability } from "./availability";
import { businessZone } from "./businessZone";
import { followUpApiStatus, followUpBlockedUntil, salesPace } from "./followUpPolicy";
import { nextOpening } from "./schedule";
import {
  hasSalesTrigger, localDayStart, nextLocalDay, nextSalesWindow, salesActive, salesBlocked, salesStep, salesWindows,
} from "./salesPolicy";

type Tx = Prisma.TransactionClient;

/**
 * Primer instante desde `date` que cae a la vez en una franja de venta (sin
 * festivos) y en el horario de respuesta del negocio, como el soporte. Si no
 * se encuentra un cruce, el panel no puede prometer una fecha.
 */
export function scheduledSalesSlot(date: Date, config: Pick<WaAgentSettings, "salesWindows" | "businessHours">): Date | null {
  const zone = businessZone(config.businessHours);
  const windows = salesWindows(config.salesWindows);
  let at = date;
  for (let i = 0; i < 16; i++) {
    const slot = nextSalesWindow(at, windows, zone);
    const open = nextOpening(slot, config.businessHours);
    // nextSalesWindow puede avanzar dos semanas sin hallar franja (por
    // ejemplo, Navidad y Año Nuevo en viernes). Verificar también ese salto.
    if (+open === +slot && +slot === +at) return slot;
    at = open;
  }
  return null;
}

// El trabajador reevalúa dentro de dos semanas si no hay franja común.
// Esta fecha interna de reintento nunca se anuncia como contacto.
function salesSlot(date: Date, config: Pick<WaAgentSettings, "salesWindows" | "businessHours">) {
  const slot = scheduledSalesSlot(date, config);
  return { until: slot ?? new Date(+date + 14 * 86_400_000), retryOnly: !slot };
}

export function nextSalesSlot(date: Date, config: Pick<WaAgentSettings, "salesWindows" | "businessHours">): Date {
  return salesSlot(date, config).until;
}

/**
 * La venta proactiva funciona: activa con los riesgos aceptados, el agente
 * encendido con dueño, el disparador ampliado instalado, sin el bloqueo por
 * errores del servicio de IA y con presupuesto. Devuelve desde cuándo el
 * ritmo y el tope diario de venta permiten generar otro contacto; null si no se programa nada.
 */
export async function salesRunning(tx: Tx, config: WaAgentSettings,
  state: Pick<WaConnection, "agentEnabled" | "ownerUserId">, now: Date): Promise<{ notBefore: Date } | null> {
  if (!state.agentEnabled || !state.ownerUserId || !salesActive(config) || config.dailyBudgetRuns <= 0 ||
      !await hasSalesTrigger(tx) || await followUpApiStatus(config, tx) !== "ok") return null;
  const blocked = await followUpBlockedUntil(tx, now, "generate", config.businessHours, "sales", salesPace(config));
  return { notBefore: blocked ?? now };
}

/**
 * Chat candidato a un contacto de venta (alias `c`): en venta, disponible,
 * con un mensaje del cliente sin revocar, con contactos por hacer, sin otra
 * ejecución abierta, sin nada pendiente de enviar y sin una propuesta de
 * venta o seguimiento descartada desde el último mensaje del cliente.
 */
export const salesCandidateSql = (done: number) => Prisma.sql`
  c."agentMode" = 'sales' AND c."agentState" = 'idle'
  AND c.kind = 'individual' AND c.storage = 'full' AND c."optedOutAt" IS NULL
  AND c."identityConflictAt" IS NULL AND c."lastInboundAt" IS NOT NULL AND c."lastMessageAt" IS NOT NULL
  AND c."followUpCount" < ${done}
  AND NOT EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r."chatId" = c.id AND r.outcome IS NULL)
  AND NOT EXISTS (SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND (
    o.status IN ('proposed','queued','sending') OR
    (o."cancelReason" = 'rejected' AND EXISTS (SELECT 1 FROM "WaAgentRun" r
      WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r."startedAt" >= c."lastInboundAt"))))
  AND EXISTS (SELECT 1 FROM "WaMessage" m WHERE m."chatId" = c.id AND NOT m."fromMe"
    AND m.author = 'contact' AND m."revokedAt" IS NULL)`;

export type SalesNext =
  /** Cerrar la racha hasta que el cliente escriba; `cold`: fin del calendario (nota de lead frío). */
  | { action: "close"; cold: boolean }
  /** Aún no: el contacto toca en `until` (ni antes de la franja, ni dos veces el mismo día). */
  | { action: "wait"; until: Date; kind: WaFollowUpKind | "finish"; retryOnly?: boolean }
  /** Sin sesión, dueño o presupuesto: detener el barrido sin reservar. */
  | { action: "blocked" }
  /** Toca ya. */
  | { action: "contact"; kind: WaFollowUpKind };

/**
 * Qué toca en un chat candidato (salesCandidateSql) ahora. `notBefore`: el
 * ritmo y el tope de venta (salesRunning). Sólo lecturas.
 */
export async function salesNext(tx: Tx, chat: WaChat, config: WaAgentSettings, now: Date, notBefore: Date,
  availability?: Awaited<ReturnType<typeof agentAvailability>>): Promise<SalesNext | null> {
  const last = await tx.waMessage.findFirst({
    where: { chatId: chat.id, revokedAt: null, kind: { notIn: ["reaction", "sticker"] } },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { fromMe: true, sentAt: true, textEnc: true },
  });
  const question = !!last && !!chat.lastInboundAt && last.fromMe && +last.sentAt >= +chat.lastInboundAt &&
    /[?？]/u.test(tryDecrypt(last.textEnc) ?? "");
  const step = salesStep(chat, config, question);
  if (!step) return null;
  // Negativa o cliente existente: cerrar la racha ya, sin esperar a que toque.
  if (await salesBlocked(tx, chat)) return { action: "close", cold: false };
  // El cierre sin mensaje es una nota interna, independiente de las franjas.
  if (step.kind === "finish") return +step.due > +now
    ? { action: "wait", until: step.due, kind: step.kind }
    : { action: "close", cold: true };

  // El vencimiento, el ritmo y las reservas anteriores son límites inferiores.
  // Sólo se guarda y se anuncia el primer cruce de horarios que los respeta.
  let earliest = new Date(Math.max(+now, +step.due, +notBefore, +(chat.nextFollowUpAt ?? 0)));
  const zone = businessZone(config.businessHours);
  const tomorrow = nextLocalDay(now, zone);
  if (earliest < tomorrow) {
    const today = localDayStart(now, zone);
    if ([chat.lastAgentOutAt, chat.lastHumanOutAt].some(d => d && +d >= +today) ||
        await tx.waAgentRun.findFirst({ where: { chatId: chat.id, trigger: "followup", startedAt: { gte: today } }, select: { id: true } }))
      earliest = tomorrow;
  }
  const slot = salesSlot(earliest, config);
  if (slot.until > now) return { action: "wait", ...slot, kind: step.kind };

  // Sólo consultar límites al llegar a la franja. El panel ya los leyó.
  const a = availability ?? await agentAvailability(chat.id, tx);
  if (!a.sessionOpen || !a.agentEnabled || !a.ownerReady || a.dailyBudget !== "ok") return { action: "blocked" };
  if (a.hourly.blocked || a.loop.blocked) {
    const until = Math.max(+(a.hourly.blockedUntil ?? now), +(a.loop.blockedUntil ?? now), +now + 60_000);
    return { action: "wait", ...salesSlot(new Date(until), config), kind: step.kind };
  }
  return { action: "contact", kind: step.kind };
}
