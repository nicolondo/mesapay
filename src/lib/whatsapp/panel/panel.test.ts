import { describe, expect, it } from "vitest";
import { canAccessPanel } from "./access";
import {
  canResume, chatBadges, decodeChatCursor, encodeChatCursor, messageLabelKind, nameMatches, normalizeName,
  parseChatFilters, previewLine, searchDigits,
} from "./chatFilters";
import { connectionActions, connectionPollMs, deriveConnectionState, HEARTBEAT_STALE_MS } from "./connectionState";
import { businessHoursSchema, settingsSchema } from "./settings";

const now = new Date(Date.UTC(2030, 0, 1, 12));
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("acceso al panel", () => {
  it("sólo platform_admin y, si ya hay dueño, sólo él", () => {
    expect(canAccessPanel({ role: "platform_admin", userId: "a", ownerUserId: null })).toBe(true);
    expect(canAccessPanel({ role: "platform_admin", userId: "a", ownerUserId: "a" })).toBe(true);
    expect(canAccessPanel({ role: "platform_admin", userId: "b", ownerUserId: "a" })).toBe(false);
    for (const role of ["comercial", "gerente_comercial", "operator", "group_admin", null]) {
      expect(canAccessPanel({ role, userId: "a", ownerUserId: null })).toBe(false);
    }
    expect(canAccessPanel({ role: "platform_admin", userId: null, ownerUserId: null })).toBe(false);
  });
});

describe("estado de la conexión", () => {
  const fresh = ago(5_000);
  it("da el servicio por detenido si se pidió conectar y no hay latido reciente", () => {
    expect(deriveConnectionState({ status: "open", desiredState: "connected", lastHeartbeatAt: ago(HEARTBEAT_STALE_MS + 1), disconnectRequestedAt: null }, now)).toBe("service_down");
    expect(deriveConnectionState({ status: "pairing", desiredState: "connected", lastHeartbeatAt: null, disconnectRequestedAt: null }, now)).toBe("service_down");
  });
  it("respeta el estado del servicio cuando está vivo", () => {
    expect(deriveConnectionState({ status: "open", desiredState: "connected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("open");
    expect(deriveConnectionState({ status: "pairing", desiredState: "connected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("pairing");
    expect(deriveConnectionState({ status: "error", desiredState: "connected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("error");
  });
  it("tras pedir la conexión, lo anterior se muestra como «conectando»", () => {
    expect(deriveConnectionState({ status: "logged_out", desiredState: "connected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("connecting");
    expect(deriveConnectionState({ status: "disconnected", desiredState: "connected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("connecting");
  });
  it("sin pedir conexión sólo muestra desconectado, sesión cerrada o error", () => {
    expect(deriveConnectionState({ status: "open", desiredState: "disconnected", lastHeartbeatAt: fresh, disconnectRequestedAt: null }, now)).toBe("disconnected");
    expect(deriveConnectionState({ status: "logged_out", desiredState: "disconnected", lastHeartbeatAt: null, disconnectRequestedAt: null }, now)).toBe("logged_out");
    expect(deriveConnectionState({ status: "error", desiredState: "disconnected", lastHeartbeatAt: null, disconnectRequestedAt: null }, now)).toBe("error");
  });
  it("una baja pendiente se muestra como «desvinculando», sin acciones", () => {
    expect(deriveConnectionState({ status: "open", desiredState: "disconnected", lastHeartbeatAt: fresh, disconnectRequestedAt: now }, now)).toBe("disconnecting");
    expect(connectionActions("disconnecting")).toEqual({ link: null, unlink: false });
  });
  it("nunca deja al dueño sin salida en un estado terminal o con el servicio detenido", () => {
    for (const state of ["error", "service_down"] as const) expect(connectionActions(state)).toEqual({ link: "retry", unlink: true });
    for (const state of ["disconnected", "logged_out"] as const) expect(connectionActions(state).link).toBe("link");
    for (const state of ["pairing", "connecting", "open"] as const) expect(connectionActions(state).unlink).toBe(true);
  });
  it("pregunta más seguido mientras se vincula", () => {
    expect(connectionPollMs("pairing")).toBeLessThan(connectionPollMs("open"));
  });
});

describe("filtros y cursor de la lista", () => {
  it("acepta sólo filtros conocidos", () => {
    expect(parseChatFilters(new URLSearchParams("q=+ana+&mode=sales&status=paused"))).toEqual({ q: "ana", mode: "sales", status: "paused" });
    expect(parseChatFilters(new URLSearchParams("mode=robot"))).toBeNull();
    expect(parseChatFilters(new URLSearchParams("q=" + "x".repeat(81)))).toBeNull();
    expect(parseChatFilters(new URLSearchParams(""))).toEqual({});
  });
  it("el cursor va y vuelve, también sin fecha, y rechaza basura", () => {
    for (const cursor of [{ at: now.toISOString(), id: "c1" }, { at: null, id: "c2" }]) {
      expect(decodeChatCursor(encodeChatCursor(cursor), now.getTime())).toEqual(cursor);
    }
    expect(decodeChatCursor("no es un cursor")).toBeNull();
    const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const at of ["ayer", "+275760-01-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z", "2030-01-01", "2030-02-30T00:00:00.000Z"]) {
      expect(decodeChatCursor(enc([at, "x"]), now.getTime()), at).toBeNull();
    }
    expect(decodeChatCursor(enc([null, "con espacio"]))).toBeNull();
    expect(decodeChatCursor(undefined)).toBeNull();
  });
  it("compara nombres sin tildes ni mayúsculas", () => {
    expect(normalizeName("  José   ÁLVAREZ ")).toBe("jose alvarez");
    expect(nameMatches("María Ñúñez", "nunez")).toBe(true);
    expect(nameMatches("Ana", "ana maria")).toBe(false);
    expect(nameMatches(null, "ana")).toBe(false);
    expect(nameMatches("Ana", "   ")).toBe(false);
  });
  it("busca por los dígitos del número", () => {
    expect(searchDigits("+57 300 12")).toBe("5730012");
    expect(searchDigits("Ana")).toBeNull();
    expect(searchDigits("12")).toBeNull();
  });
});

describe("presentación de chats y mensajes", () => {
  const chat = { storage: "full" as const, agentState: "idle" as const, optedOutAt: null };
  it("los distintivos priorizan exclusión y «no contactar»", () => {
    expect(chatBadges(chat)).toEqual([]);
    expect(chatBadges({ ...chat, agentState: "paused_human" })).toEqual(["paused"]);
    expect(chatBadges({ ...chat, agentState: "escalated" })).toEqual(["escalated"]);
    expect(chatBadges({ ...chat, agentState: "paused_human", optedOutAt: now })).toEqual(["opted_out"]);
    expect(chatBadges({ ...chat, storage: "excluded", agentState: "opted_out" })).toEqual(["excluded", "opted_out"]);
    expect(chatBadges({ ...chat, agentState: "paused_human", identityConflictAt: now })).toEqual(["identity", "paused"]);
  });
  it("sólo se reanuda lo pausado o escalado de un chat incluido", () => {
    expect(canResume({ storage: "full", agentState: "paused_human" })).toBe(true);
    expect(canResume({ storage: "full", agentState: "escalated" })).toBe(true);
    expect(canResume({ storage: "full", agentState: "idle" })).toBe(false);
    expect(canResume({ storage: "excluded", agentState: "paused_human" })).toBe(false);
  });
  it("la vista previa es una línea con tope", () => {
    expect(previewLine("hola\n\n  qué   tal")).toBe("hola qué tal");
    expect(previewLine("   ")).toBeNull();
    expect(previewLine(null)).toBeNull();
    expect(previewLine("ñ".repeat(100), 10)).toBe("ñ".repeat(9) + "…");
  });
  it("los tipos no textuales se muestran por su etiqueta", () => {
    expect(messageLabelKind("text", "hola")).toBeNull();
    expect(messageLabelKind("audio", null)).toBe("audio");
    expect(messageLabelKind("image", "pie de foto")).toBe("image");
  });
});

describe("ajustes del agente", () => {
  const base = {
    approvedFacts: "", debounceSeconds: 20, maxDebounceSeconds: 90, pauseHoursAfterHuman: null,
    businessHours: { start: "07:00", end: "22:00", timeZone: "America/Bogota" }, followUpDays: [7, 30], dailyBudgetRuns: 0, followUpNeedsApproval: true, agentEnabled: false,
  };
  it("valida rangos y coherencia", () => {
    expect(settingsSchema.safeParse(base).success).toBe(true);
    expect(settingsSchema.safeParse({ ...base, maxDebounceSeconds: 10 }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...base, followUpDays: [30, 7] }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });
  it("el horario necesita dos horas válidas diferentes y una zona horaria real", () => {
    expect(businessHoursSchema.safeParse({ start: "08:00", end: "18:30", timeZone: "America/Bogota" }).success).toBe(true);
    expect(businessHoursSchema.safeParse({ start: "22:00", end: "06:00", timeZone: "UTC" }).success).toBe(true);
    expect(businessHoursSchema.safeParse({ start: "8:00", end: "18:00", timeZone: "America/Bogota" }).success).toBe(false);
    expect(businessHoursSchema.safeParse({ start: "08:00", end: "08:00", timeZone: "America/Bogota" }).success).toBe(false);
    expect(businessHoursSchema.safeParse({ start: "08:00", end: "18:00", timeZone: "Marte/Olimpo" }).success).toBe(false);
    expect(businessHoursSchema.safeParse({ start: "08:00", end: "18:00", timeZone: "America/Bogota", days: [1] }).success).toBe(false);
  });
});
