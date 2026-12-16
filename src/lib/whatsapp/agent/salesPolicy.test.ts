vi.mock("@/lib/ai/models/store", () => import("@/test/stubs/modelStore"));
import { describe, expect, it, vi } from "vitest";
import type { WaAgentSettings } from "@prisma/client";
import { checkReply } from "./validate";
import { judgeRequest } from "./judge";
import { conversation } from "./prompt";
import {
  DEFAULT_SALES_WINDOWS, declined, nextLocalDay, nextSalesWindow, salesDone, salesEligible, salesStep, urgent, validSalesDays,
} from "./salesPolicy";
import { nextSalesSlot } from "./salesSchedule";
import { salesSave, validateSalesForm, type SalesForm, type SalesValue } from "@/app/admin/whatsapp/settingsForm";

const zone = "America/Bogota";
// Hora local de Bogotá (UTC-5, sin horario de verano).
const bog = (iso: string) => new Date(iso + "-05:00");
const day = 86_400_000;

describe("franjas de envío", () => {
  it.each([
    ["2026-12-15T10:00:00", "2026-12-15T10:00:00"], // martes dentro de la mañana
    ["2026-12-15T09:00:00", "2026-12-15T09:30:00"], // martes antes de abrir
    ["2026-12-15T12:00:00", "2026-12-15T15:00:00"], // martes entre franjas
    ["2026-12-15T17:30:00", "2026-12-16T09:30:00"], // fin exacto: al día siguiente
    ["2026-12-18T18:00:00", "2026-12-22T09:30:00"], // viernes tarde: martes siguiente
    ["2026-12-14T10:00:00", "2026-12-15T09:30:00"], // lunes: no hay franja
    ["2026-12-20T23:00:00", "2026-12-22T09:30:00"], // domingo noche
  ])("%s → %s", (at, expected) => {
    expect(nextSalesWindow(bog(at), DEFAULT_SALES_WINDOWS, zone).toISOString()).toBe(bog(expected).toISOString());
  });
  it("M3 salta los festivos del país de la zona (Colombia y México)", () => {
    // Jueves 24 por la tarde → viernes 25 es Navidad → martes 29.
    expect(nextSalesWindow(bog("2026-12-24T18:00:00"), DEFAULT_SALES_WINDOWS, zone).toISOString()).toBe(bog("2026-12-29T09:30:00").toISOString());
    // Jueves Santo y Viernes Santo de 2027 (25 y 26 de marzo) → martes 30.
    expect(nextSalesWindow(bog("2027-03-24T18:00:00"), DEFAULT_SALES_WINDOWS, zone).toISOString()).toBe(bog("2027-03-30T09:30:00").toISOString());
    // Otra zona sin calendario: el viernes 25 sí se escribe.
    expect(nextSalesWindow(new Date("2026-12-24T23:00:00Z"), DEFAULT_SALES_WINDOWS, "Europe/Madrid").toISOString()).toBe("2026-12-25T08:30:00.000Z");
  });
  it("cruza las franjas con el horario de respuesta del negocio, como el soporte", () => {
    const config = { salesWindows: null, businessHours: { start: "10:00", end: "16:00", timeZone: zone } };
    expect(nextSalesSlot(bog("2026-12-15T09:00:00"), config).toISOString()).toBe(bog("2026-12-15T10:00:00").toISOString());
    expect(nextSalesSlot(bog("2026-12-15T15:30:00"), config).toISOString()).toBe(bog("2026-12-15T15:30:00").toISOString());
    expect(nextSalesSlot(bog("2026-12-15T16:30:00"), config).toISOString()).toBe(bog("2026-12-16T10:00:00").toISOString());
    // Sin cruce posible: falla cerrado dos semanas después.
    const never = { salesWindows: null, businessHours: { start: "18:00", end: "22:00", timeZone: zone } };
    expect(+nextSalesSlot(bog("2026-12-15T09:00:00"), never)).toBe(+bog("2026-12-29T09:00:00"));
  });
  it("respeta otra zona y franjas a medida", () => {
    const w = { days: [1], ranges: [{ start: "08:00", end: "09:00" }] };
    expect(nextSalesWindow(new Date("2026-12-15T12:00:00Z"), w, "Europe/Madrid").toISOString()).toBe("2026-12-21T07:00:00.000Z");
    expect(nextLocalDay(bog("2026-12-15T23:59:00"), zone).toISOString()).toBe(bog("2026-12-16T00:00:00").toISOString());
  });
});

const config = (over: Partial<WaAgentSettings> = {}) => ({
  salesFollowUpEnabled: true, salesRiskAcceptedAt: new Date(0), salesEnabledAt: new Date(0), salesOpening: true, salesHalfOpen: true,
  salesFollowUpDays: [2, 5, 12], salesClose: true, salesCloseDay: 30, salesWindows: null,
  businessHours: { start: "00:00", end: "24:00", timeZone: zone }, ...over,
} as WaAgentSettings);
const t0 = bog("2026-12-01T10:00:00");
const chat = (over: object = {}) => ({ followUpCount: 0, followUpAnchorAt: new Date(+t0 - day), lastInboundAt: t0, lastMessageAt: t0, ...over });

describe("plan de contactos por racha", () => {
  it("abre al entrar en venta después del último mensaje y de la activación", () => {
    expect(salesStep(chat({ followUpAnchorAt: new Date(+t0 + 60_000) }), config(), false))
      .toEqual({ kind: "sales_opening", due: new Date(+t0 + 60_000) });
    // Quien ya estaba en venta antes de activar la función no recibe apertura.
    expect(salesStep(chat({ followUpAnchorAt: new Date(+t0 + 60_000) }), config({ salesEnabledAt: new Date(+t0 + day) }), false)?.kind)
      .toBe("sales_no_reply");
    expect(salesStep(chat({ followUpAnchorAt: new Date(+t0 + 60_000) }), config({ salesOpening: false }), false)?.kind).toBe("sales_no_reply");
  });
  it("una pregunta nuestra sin respuesta se retoma al día hábil siguiente y cuenta como el primer contacto", () => {
    const asked = chat({ lastMessageAt: new Date(+t0 + 3600_000) });
    expect(salesStep(asked, config(), true)).toEqual({ kind: "sales_half_open", due: bog("2026-12-02T00:00:00") });
    expect(salesStep({ ...asked, followUpCount: 1 }, config(), true)?.kind).toBe("sales_no_reply");
    expect(salesStep(asked, config({ salesHalfOpen: false }), true)?.kind).toBe("sales_no_reply");
  });
  it("sin respuesta a los días 2, 5 y 12 desde el inicio; nunca más de tres contactos; cierre al 30", () => {
    expect(salesStep(chat(), config(), false)).toEqual({ kind: "sales_no_reply", due: new Date(+t0 + 2 * day) });
    expect(salesStep(chat({ followUpCount: 1, lastMessageAt: new Date(+t0 + 2 * day) }), config(), false)?.due).toEqual(new Date(+t0 + 5 * day));
    expect(salesStep(chat({ followUpCount: 2, lastMessageAt: new Date(+t0 + 5 * day) }), config(), false)?.due).toEqual(new Date(+t0 + 12 * day));
    expect(salesStep(chat({ followUpCount: 3, lastMessageAt: new Date(+t0 + 12 * day) }), config(), false))
      .toEqual({ kind: "sales_close", due: new Date(+t0 + 30 * day) });
    expect(salesStep(chat({ followUpCount: 3, lastMessageAt: new Date(+t0 + 12 * day) }), config({ salesClose: false }), false)?.kind).toBe("finish");
    expect(salesStep(chat({ followUpCount: 4 }), config(), false)).toBeNull();
    expect(salesDone(config())).toBe(4);
  });
  it("un contacto atrasado no se encadena: respeta el intervalo previsto desde el anterior", () => {
    const late = chat({ followUpCount: 1, lastMessageAt: new Date(+t0 + 10 * day) });
    expect(salesStep(late, config(), false)?.due).toEqual(new Date(+t0 + 13 * day));
  });
  it("valida los días y la elegibilidad", () => {
    for (const [days, close, ok] of [[[2, 5, 12], 30, true], [[1], 2, true], [[5, 2], 30, false], [[2, 2], 30, false],
      [[2, 5, 12, 20], 30, false], [[], 30, false], [[2], 2, false], [[61], 90, false]] as const)
      expect(validSalesDays([...days], close)).toBe(ok);
    const base = { agentMode: "sales" as const, agentState: "idle" as const, kind: "individual" as const, storage: "full" as const,
      optedOutAt: null, identityConflictAt: null, lastInboundAt: t0, followUpCount: 0 };
    expect(salesEligible(base, config())).toBe(true);
    for (const change of [{ agentMode: "support" }, { agentState: "escalated" }, { agentState: "paused_human" }, { storage: "excluded" },
      { optedOutAt: t0 }, { identityConflictAt: t0 }, { lastInboundAt: null }, { followUpCount: 4 }])
      expect(salesEligible({ ...base, ...change } as typeof base, config())).toBe(false);
    expect(salesEligible(base, config({ salesFollowUpEnabled: false }))).toBe(false);
    expect(salesEligible(base, config({ salesRiskAcceptedAt: null }))).toBe(false);
  });
});

describe("negativas y urgencias", () => {
  it.each(["No me interesa, gracias", "no estamos interesados", "Ya tenemos un sistema", "no gracias", "Dejen de escribirme",
    "Not interested", "don't text me", "Não tenho interesse", "não, obrigado"])("negativa: %s", text => expect(declined(text)).toBe(true));
  it.each(["Me interesa la parte de cocina", "Ya tengo 12 mesas", "No sé si el martes puedo", "Interested!"])("no negativa: %s",
    text => expect(declined(text)).toBe(false));
  it.each(["Solo por hoy", "Es tu última oportunidad", "no te lo pierdas", "Cupos limitados", "Last chance", "Não perca"])("urgencia: %s",
    text => expect(urgent(text)).toBe(true));
  it("no confunde una referencia temporal neutra con urgencia", () => expect(urgent("¿Te sirve el martes?")).toBe(false));
  // Revisión de Gemini (M3): negativas y urgencias habituales que faltaban.
  it.each(["Por ahora no", "De momento no, gracias", "No lo necesitamos", "Ya tenemos POS", "ya tenemos un pos y nos va bien"])(
    "negativa (M3): %s", text => expect(declined(text)).toBe(true));
  it("quien ya tiene un sistema pero quiere cambiar no es una negativa", () => {
    expect(declined("Ya tenemos un sistema viejo que falla mucho y queremos cambiar")).toBe(false);
    expect(declined("Ya tenemos un software, pero no nos convence")).toBe(false);
  });
  it.each(["Aprovecha esta semana", "Quedan pocos lugares", "Es una oferta exclusiva", "Solo esta semana", "Plazas limitadas"])(
    "urgencia (M3): %s", text => expect(urgent(text)).toBe(true));
  it("aprovechar en sentido neutro no es urgencia", () => expect(urgent("Aprovecho para contarte cómo funciona")).toBe(false));
});

describe("validador en venta proactiva", () => {
  const ok = (...mensajes: string[]) => checkReply({ mensajes }, "", "sales");
  it("acepta uno o dos mensajes breves con la presentación como único enlace", () => {
    expect(ok("Hola Ana, ¿te sirve una demo de 30 minutos?").messages).toHaveLength(1);
    expect(ok("Te dejo la presentación: https://mesapay.co/presentacion", "¿Te la reviso contigo?").messages).toHaveLength(2);
  });
  it("rechaza tres mensajes, textos largos, otros enlaces y urgencias; los marcadores de dinero siguen intactos", () => {
    expect(ok("a", "b", "c")).toEqual({ rule: "sales" });
    expect(ok("x".repeat(330))).toEqual({ rule: "sales" });
    expect(ok("Mira https://mesapay.co/precios")).toEqual({ rule: "sales" });
    expect(ok("Mira bit.ly/promo")).toEqual({ rule: "link" });
    expect(ok("Es tu última oportunidad")).toEqual({ rule: "sales" });
    expect(ok("Te sale en $150.000")).toEqual({ rule: "pricing" });
  });
  it("B2 nunca lleva dinero ni porcentajes, aunque estén en los datos aprobados o en la ficha", () => {
    const approved = "Plan estándar: $150.000 al mes";
    expect(checkReply({ mensajes: ["Hola, el plan cuesta $150.000 al mes. ¿Te muestro una demo?"] }, approved, "sales")).toEqual({ rule: "sales" });
    expect(ok("Hola, puedes configurar 10 % de propina sugerida. ¿Hacemos demo?")).toEqual({ rule: "sales" });
    // El mismo texto sin cifras pasa.
    expect(ok("Hola, puedes configurar la propina sugerida. ¿Hacemos demo?").messages).toHaveLength(1);
  });
  it("M3 «ej.Restaurante» no cuenta como enlace, igual que en soporte", () => {
    const text = "El menú queda como ej.Restaurante, ¿te muestro cómo se ve?";
    expect(checkReply({ mensajes: [text] }, "", true).messages).toHaveLength(1);
    expect(ok(text).messages).toHaveLength(1);
  });
  it("el seguimiento de soporte y la respuesta normal no cambian", () => {
    expect(checkReply({ mensajes: ["¿Ya volvió a imprimir la cocina?"] }, "", true).messages).toHaveLength(1);
    expect(checkReply({ mensajes: ["Uno?", "Dos"] }, "", true)).toEqual({ rule: "followup" });
    expect(checkReply({ mensajes: ["a", "b", "c"] }, "").messages).toHaveLength(3);
  });
});

describe("juez y prompt", () => {
  it("la variante de venta sólo aparece en contactos de venta", () => {
    const base = { customer: ["hola"], candidate: ["¿Te sirve una demo?"], facts: "" };
    expect(JSON.stringify(judgeRequest({ ...base, followUp: true, sales: true }).system)).toMatch(/contacto de venta programado/);
    expect(JSON.stringify(judgeRequest({ ...base, followUp: true }).system)).not.toMatch(/contacto de venta/);
    expect(judgeRequest({ ...base, followUp: true, sales: undefined })).toEqual(judgeRequest({ ...base, followUp: true }));
  });
  it("el mensaje del operador de venta lleva motivo e instrucciones; sin venta queda igual", () => {
    const thread = [{ kind: "text" as const, revokedAt: null, fromMe: false, sentAt: t0, text: "Tengo 14 mesas" }];
    const chatState = { agentMode: "sales" as const, agentState: "idle" as const };
    const cfg = { businessHours: { timeZone: zone }, agentName: "Equipo" };
    const operator = JSON.parse(String(conversation(thread, chatState, cfg, t0, 3, undefined, "sales_no_reply").at(-1)!.content));
    expect(operator).toMatchObject({ modo: "venta", motivo: "venta_seguimiento", diasSilencio: 3, primerMensaje: false });
    expect(operator.instrucciones).toMatch(/https:\/\/mesapay\.co\/presentacion/);
    expect(JSON.stringify(conversation(thread, chatState, cfg, t0, 3, undefined, undefined)))
      .toBe(JSON.stringify(conversation(thread, chatState, cfg, t0, 3)));
  });
});

describe("formulario de venta", () => {
  const form: SalesForm = { enabled: true, opening: true, halfOpen: true, days: ["2", "5", "12"], close: true, closeDay: "30",
    weekdays: [2, 3, 4, 5], ranges: [{ start: "09:30", end: "11:30" }, { start: "15:00", end: "17:30" }],
    dailyCap: "20", spacingMin: "2", spacingMax: "6" };
  it("acepta los valores recomendados", () => {
    expect(validateSalesForm(form)).toMatchObject({ ok: true, value: { days: [2, 5, 12], closeDay: 30, dailyCap: 20 } });
  });
  it("B1 sólo manda la venta si cambió de valor, y avisa si cancela lo pendiente", () => {
    const stored: SalesValue = { enabled: true, opening: true, halfOpen: true, days: [2, 5, 12], close: true, closeDay: 30,
      windows: { days: [2, 3, 4, 5], ranges: [{ start: "09:30", end: "11:30" }, { start: "15:00", end: "17:30" }] },
      dailyCap: 20, spacingMin: 2, spacingMax: 6 };
    const same = validateSalesForm(form);
    if (!same.ok) throw new Error("invalid");
    // Las claves en otro orden (como las devuelve el JSONB) no son un cambio.
    const reordered = { ...stored, windows: { days: [5, 4, 3, 2], ranges: stored.windows.ranges.map(r => ({ end: r.end, start: r.start })).reverse() } };
    expect(salesSave(same.value, reordered, 3)).toEqual({ body: {}, reschedules: false, needsCancelConfirm: false });
    expect(salesSave({ ...same.value, dailyCap: 9 }, stored, 3)).toEqual({ body: { sales: { ...same.value, dailyCap: 9 }, salesBase: stored },
      reschedules: false, needsCancelConfirm: false });
    const later = { ...same.value, windows: { ...same.value.windows, ranges: [{ start: "10:00", end: "11:30" }] } };
    expect(salesSave(later, stored, 3)).toMatchObject({ reschedules: true, needsCancelConfirm: true });
    expect(salesSave(later, stored, 0)).toMatchObject({ reschedules: true, needsCancelConfirm: false });
    expect(salesSave({ ...same.value, enabled: false }, stored, 2)).toMatchObject({ reschedules: true, needsCancelConfirm: true });
  });
  it("marca cada campo con su motivo", () => {
    expect(validateSalesForm({ ...form, days: ["5", "2"], closeDay: "4", weekdays: [], ranges: [{ start: "12:00", end: "11:00" }],
      dailyCap: "99", spacingMin: "7", spacingMax: "6" })).toEqual({ ok: false, errors: {
      days: "range", closeDay: "range", weekdays: "required", ranges: "time", dailyCap: "range", spacingMax: "maxBelowMin" } });
  });
});
