// Venta proactiva: qué contacto toca, cuándo y a quién nunca. Reutiliza la
// racha de silencio de #685 (followUpAnchorAt, followUpCount, nextFollowUpAt
// y el disparador wa_anchor_follow_up). Funciones puras salvo las consultas.
//
// Una racha empieza en el último mensaje del cliente o al entrar en venta,
// lo más reciente. Cada respuesta del cliente la reinicia (followUpCount = 0).
// Ranuras: 0..días-1 son contactos (máximo 3) y la ranura «días» es el cierre.
// La primera ranura es la apertura (al entrar en venta), «a medias» (nuestra
// última pregunta sin respuesta, al día hábil siguiente) o «sin respuesta».
import type { Prisma, WaAgentSettings, WaChat, WaFollowUpKind } from "@prisma/client";
import { z } from "zod";
import { tryDecrypt } from "@/lib/crypto";
import { isHoliday } from "@/lib/erp/holidays";
import { businessZone } from "./businessZone";

const day = 86_400_000;
export const SALES_MAX_CONTACTS = 3;
/**
 * Envíos físicos al proveedor por contacto previsto (agente con una
 * corrección, juez y reintentos). El cupo diario de envíos de venta es el
 * tope de contactos por este factor, atómico por cuenta.
 */
export const SALES_SENDS_PER_CONTACT = 8;

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const salesWindowsSchema = z.strictObject({
  /** Días ISO: 1 = lunes … 7 = domingo. */
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  ranges: z.array(z.strictObject({ start: time, end: time })).min(1).max(2),
}).refine(w => w.ranges.every(r => r.start < r.end), { path: ["ranges"] });
export type SalesWindows = z.infer<typeof salesWindowsSchema>;
export const DEFAULT_SALES_WINDOWS: SalesWindows = {
  days: [2, 3, 4, 5], ranges: [{ start: "09:30", end: "11:30" }, { start: "15:00", end: "17:30" }],
};

export function salesWindows(value: Prisma.JsonValue | null | undefined): SalesWindows {
  const parsed = salesWindowsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_SALES_WINDOWS;
}

/** Días absolutos crecientes, de 1 a 3 valores entre 1 y 60, y cierre posterior. */
export function validSalesDays(days: number[], closeDay: number) {
  return Array.isArray(days) && days.length >= 1 && days.length <= SALES_MAX_CONTACTS &&
    days.every((n, i) => Number.isInteger(n) && n >= 1 && n <= 60 && (i === 0 || n > days[i - 1])) &&
    Number.isInteger(closeDay) && closeDay > days[days.length - 1] && closeDay <= 120;
}

function parts(date: Date, zone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(date).map(x => [x.type, x.value]));
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1;
  return { y: +p.year, m: +p.month, d: +p.day, minute: +p.hour * 60 + +p.minute, weekday };
}

/** Instante de una hora local en la zona (también con cambio de horario). */
function zoned(y: number, m: number, d: number, minute: number, zone: string) {
  let guess = Date.UTC(y, m - 1, d, 0, minute);
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(guess), zone);
    const seen = Date.UTC(p.y, p.m - 1, p.d, 0, p.minute);
    guess += Date.UTC(y, m - 1, d, 0, minute) - seen;
  }
  return new Date(guess);
}

const toMinute = (value: string) => +value.slice(0, 2) * 60 + +value.slice(3);

// País de los festivos según la zona del negocio (calendario de src/lib/erp/holidays).
// Otra zona: sin festivos.
const ZONE_COUNTRY: Record<string, string> = {
  "America/Bogota": "CO", "America/Mexico_City": "MX", "America/Monterrey": "MX", "America/Merida": "MX", "America/Cancun": "MX",
};

/** El mismo instante si cae en una franja; si no, el inicio de la siguiente. Nunca un festivo. */
export function nextSalesWindow(date: Date, windows: SalesWindows, zone: string): Date {
  const ranges = [...windows.ranges].sort((a, b) => a.start.localeCompare(b.start));
  const today = parts(date, zone);
  const country = ZONE_COUNTRY[zone];
  // Hasta dos semanas: Jueves y Viernes Santo o un festivo en el único día elegido.
  for (let offset = 0; offset < 15; offset++) {
    const p = parts(new Date(Date.UTC(today.y, today.m - 1, today.d + offset, 12)), "UTC");
    const weekday = (today.weekday - 1 + offset) % 7 + 1;
    if (!windows.days.includes(weekday)) continue;
    if (country && isHoliday(country, new Date(Date.UTC(p.y, p.m - 1, p.d)))) continue;
    for (const range of ranges) {
      const start = zoned(p.y, p.m, p.d, toMinute(range.start), zone);
      const end = zoned(p.y, p.m, p.d, toMinute(range.end), zone);
      if (+date < +end) return +date >= +start ? date : start;
    }
  }
  return new Date(+date + 14 * day);
}

/** Inicio del día local siguiente al instante dado. */
export function nextLocalDay(date: Date, zone: string) {
  const p = parts(date, zone);
  const next = parts(new Date(Date.UTC(p.y, p.m - 1, p.d + 1, 12)), "UTC");
  return zoned(next.y, next.m, next.d, 0, zone);
}

/** Inicio del día local del instante dado. */
export function localDayStart(date: Date, zone: string) {
  const p = parts(date, zone);
  return zoned(p.y, p.m, p.d, 0, zone);
}

export function sameLocalDay(a: Date, b: Date, zone: string) {
  const x = parts(a, zone), y = parts(b, zone);
  return x.y === y.y && x.m === y.m && x.d === y.d;
}

export type SalesSettings = Pick<WaAgentSettings, "salesFollowUpEnabled" | "salesRiskAcceptedAt" | "salesEnabledAt" | "salesOpening" |
  "salesHalfOpen" | "salesFollowUpDays" | "salesClose" | "salesCloseDay" | "salesWindows" | "businessHours">;

export function salesActive(config: Pick<WaAgentSettings, "salesFollowUpEnabled" | "salesRiskAcceptedAt" | "salesFollowUpDays" | "salesCloseDay">) {
  return config.salesFollowUpEnabled && !!config.salesRiskAcceptedAt && validSalesDays(config.salesFollowUpDays, config.salesCloseDay);
}

/**
 * La venta proactiva exige la versión del disparador wa_anchor_follow_up que
 * también ancla la entrada en venta (migración 20261216140000). Con la de
 * #685 (sólo soporte) o sin disparador, falla cerrado: nada de venta.
 */
export async function hasSalesTrigger(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"WaChat"'::regclass AND tgname = 'wa_anchor_follow_up'
      AND tgenabled IN ('O', 'A') AND NOT tgisinternal AND pg_get_triggerdef(oid) LIKE '%''sales''%') AS ready`;
  return row.ready;
}

/** Ranura agotada: no hay más contactos hasta que el cliente responda. */
export const salesDone = (config: Pick<WaAgentSettings, "salesFollowUpDays">) => config.salesFollowUpDays.length + 1;

export type SalesStep = { kind: WaFollowUpKind | "finish"; due: Date } | null;

/**
 * Próximo contacto de la racha. «finish» cierra sin mensaje (cierre
 * desactivado). `lastFromUsWithQuestion`: nuestro último mensaje es una
 * pregunta posterior al último del cliente.
 */
export function salesStep(
  chat: Pick<WaChat, "followUpCount" | "followUpAnchorAt" | "lastInboundAt" | "lastMessageAt">,
  config: SalesSettings, lastFromUsWithQuestion: boolean,
): SalesStep {
  const days = config.salesFollowUpDays;
  if (!chat.lastInboundAt || !chat.lastMessageAt || !validSalesDays(days, config.salesCloseDay)) return null;
  const slot = chat.followUpCount;
  if (slot < 0 || slot > days.length) return null;
  // Al activar la función no se cuenta el silencio anterior ni se abre
  // a quien ya estaba en venta: sólo a quien entra después.
  const enabled = +(config.salesEnabledAt ?? 0);
  const entered = +chat.followUpAnchorAt >= +chat.lastInboundAt && +chat.followUpAnchorAt >= enabled;
  const start = Math.max(+chat.followUpAnchorAt, +chat.lastInboundAt, enabled);
  // Tras un contacto atrasado, esperar al menos el intervalo previsto desde él.
  const spaced = (target: number, gapDays: number) =>
    new Date(slot ? Math.max(start + target * day, +chat.lastMessageAt! + gapDays * day) : start + target * day);
  if (slot === days.length) {
    return { kind: config.salesClose ? "sales_close" : "finish", due: spaced(config.salesCloseDay, config.salesCloseDay - days[slot - 1]) };
  }
  if (slot === 0 && entered && config.salesOpening) return { kind: "sales_opening", due: new Date(start) };
  if (slot === 0 && config.salesHalfOpen && lastFromUsWithQuestion) {
    const next = nextLocalDay(chat.lastMessageAt, businessZone(config.businessHours));
    return { kind: "sales_half_open", due: new Date(Math.max(+next, start)) };
  }
  return { kind: "sales_no_reply", due: spaced(days[slot], slot ? days[slot] - days[slot - 1] : 0) };
}

// Negativas evidentes del cliente. No sustituye a no_contactar: sólo cierra
// la venta proactiva hasta que vuelva a escribir.
const refusals = [
  /\bno (?:me |nos )?interesa\b/, /\bno (?:estoy|estamos) interesad[oa]s?\b/,
  /\b(?:por ahora|de momento|por el momento|ahorita) no\b/, /\bno (?:lo |la )necesit(?:o|amos)\b/, /\bno necesit(?:o|amos)(?: nada)?(?:[.,!]|$)/,
  /\bno,? gracias\b/, /\bno (?:me|nos) (?:escrib|contact|llam)/, /\bdej(?:a|e|en) de escribir/, /\bno quiero (?:nada|mas)\b/,
  /\bnot interested\b/, /\bno,? thanks?\b/, /\bstop (?:texting|messaging|writing)\b/, /\bdon'?t (?:text|message|contact) (?:me|us)\b/,
  /\bnao (?:tenho|temos) interesse\b/, /\bnao (?:me|nos) interessa\b/, /\bnao,? obrigad[oa]\b/, /\bpar(?:e|a) de (?:me )?mandar\b/,
];
// «Ya tenemos un sistema» es una negativa salvo que quiera cambiar o ponga un pero.
const hasOther = /\bya (?:tengo|tenemos) (?:un |otro )?(?:sistema|software|proveedor|programa|pos)\b/;
const switching = /\b(?:cambiar|migrar|reemplazar|pero|aunque|sin embargo)\b/;
export function declined(text: string) {
  const plain = text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[’`]/g, "'");
  return refusals.some(pattern => pattern.test(plain)) || hasOther.test(plain) && !switching.test(plain);
}

// Urgencias y presión que el validador rechaza en venta proactiva.
const urgency = [
  /\bhoy mismo\b/, /\bsolo (?:por )?hoy\b/, /\bultim[oa]s? (?:oportunidad|dias?|cupos?|horas?)\b/, /\bno te (?:lo )?pierdas\b/,
  /\bantes de que se acabe\b/, /\bcupos? limitados?\b/, /\bpor tiempo limitado\b/, /\burgente\b/, /\bya mismo\b/, /\bahora o nunca\b/,
  /\baprovecha(?:r|lo)? (?:esta|este|hoy|ya|ahora)\b/, /\bquedan? pocos?\b/, /\b(?:oferta|promocion|precio) exclusiv[oa]\b/,
  /\bsolo (?:esta|este) (?:semana|mes)\b/, /\b(?:plazas|lugares|unidades|vagas) limitad[oa]s\b/, /\bultim[oa]s (?:plazas|lugares|unidades)\b/,
  /\btoday only\b/, /\blast chance\b/, /\blimited time\b/, /\bdon'?t miss\b/, /\bhurry\b/, /\bexclusive offer\b/,
  /\bonly this week\b/, /\bfew (?:spots|places|seats) left\b/,
  /\bso hoje\b/, /\bultima chance\b/, /\bnao perca\b/, /\bpor tempo limitado\b/, /\bso esta semana\b/, /\bapenas esta semana\b/,
];
export function urgent(text: string) {
  const plain = text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[’`]/g, "'");
  return urgency.some(pattern => pattern.test(plain));
}

/** Últimos dígitos comparables de un teléfono (sin prefijo de país variable). */
export function phoneTail(phone: string | null | undefined) {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 7 ? digits.slice(-10) : null;
}

/**
 * Ya es comercio o usuario: lead ganado o vinculado a un restaurante, o el
 * mismo número en un usuario, en el teléfono legal de un restaurante o de una
 * razón social, o en un contacto de un lead ganado o vinculado.
 */
export async function existingCustomer(tx: Prisma.TransactionClient, chat: Pick<WaChat, "leadId" | "phoneE164">) {
  if (chat.leadId) {
    const lead = await tx.crmLead.findUnique({ where: { id: chat.leadId }, select: { stage: true, restaurantId: true } });
    if (lead && (lead.stage === "ganado" || lead.restaurantId)) return true;
  }
  const tail = phoneTail(chat.phoneE164);
  if (!tail) return false;
  const [row] = await tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "User" u WHERE u.phone IS NOT NULL AND right(regexp_replace(u.phone, '\\D', '', 'g'), 10) = ${tail})
        OR EXISTS (SELECT 1 FROM "Restaurant" r WHERE r."legalPhone" IS NOT NULL
             AND right(regexp_replace(r."legalPhone", '\\D', '', 'g'), 10) = ${tail})
        OR EXISTS (SELECT 1 FROM "LegalEntity" e WHERE e.phone IS NOT NULL
             AND right(regexp_replace(e.phone, '\\D', '', 'g'), 10) = ${tail})
        OR EXISTS (SELECT 1 FROM "CrmContact" k JOIN "CrmLead" l ON l.id = k."leadId"
             WHERE (l.stage = 'ganado' OR l."restaurantId" IS NOT NULL) AND k.phone IS NOT NULL
               AND right(regexp_replace(k.phone, '\\D', '', 'g'), 10) = ${tail}) AS found`;
  return row.found;
}

/** El chat admite un contacto de venta (sin contar exclusiones que requieren consulta). */
export function salesEligible(
  chat: Pick<WaChat, "agentMode" | "agentState" | "kind" | "storage" | "optedOutAt" | "identityConflictAt" | "lastInboundAt" | "followUpCount">,
  config: Pick<WaAgentSettings, "salesFollowUpEnabled" | "salesRiskAcceptedAt" | "salesFollowUpDays" | "salesCloseDay">,
) {
  return salesActive(config) && chat.agentMode === "sales" && chat.agentState === "idle" && chat.kind === "individual" &&
    chat.storage === "full" && !chat.optedOutAt && !chat.identityConflictAt && !!chat.lastInboundAt &&
    chat.followUpCount < salesDone(config);
}

/**
 * Exclusiones que requieren consulta: el cliente ya es comercio o usuario,
 * o sus últimos mensajes son una negativa. Sólo lecturas.
 */
export async function salesBlocked(tx: Prisma.TransactionClient, chat: Pick<WaChat, "id" | "leadId" | "phoneE164">) {
  if (await existingCustomer(tx, chat)) return "customer" as const;
  const last = await tx.waMessage.findMany({
    where: { chatId: chat.id, fromMe: false, author: "contact", revokedAt: null, kind: { notIn: ["reaction", "sticker"] } },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }], take: 3, select: { textEnc: true },
  });
  return last.some(m => declined(tryDecrypt(m.textEnc) ?? "")) ? "declined" as const : null;
}
