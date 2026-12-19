import { describe, expect, it } from "vitest";
import { followUpSave, validateSettingsForm, validFollowUpDay, type SettingsForm } from "./settingsForm";

const base: SettingsForm = {
  agentName: "", effort: "medium", maxRunsPerHour: "12", maxRepliesPerWindow: "5", loopWindowMinutes: "10",
  debounceSeconds: "20", maxDebounceSeconds: "90", pauseHoursAfterHuman: "", dailyBudgetRuns: "300",
  start: "07:00", end: "22:00", timeZone: "America/Bogota", markReadOnReply: true, approvedFacts: "",
  followUpOn: false, followUpDays: [], followUpNeedsApproval: true, summariesEnabled: false, summaryDailyLimit: "100",
};

describe("validación de Ajustes por campo", () => {
  it("acepta los valores por defecto y convierte tipos", () => {
    expect(validateSettingsForm(base)).toEqual({ ok: true, value: expect.objectContaining({
      agentName: null, maxRunsPerHour: 12, pauseHoursAfterHuman: null, dailyBudgetRuns: 300,
      businessHours: { start: "07:00", end: "22:00", timeZone: "America/Bogota" },
    }) });
  });
  it("acepta ceros con sentido: sin espera, pausa hasta reanudar, presupuesto cero, horario de todo el día", () => {
    const result = validateSettingsForm({ ...base, debounceSeconds: "0", maxDebounceSeconds: "0", pauseHoursAfterHuman: "0", dailyBudgetRuns: "0", maxRunsPerHour: "1", start: "08:00", end: "08:00" });
    expect(result.ok).toBe(true);
  });
  it("un número borrado no se guarda como 0: es obligatorio", () => {
    expect(validateSettingsForm({ ...base, dailyBudgetRuns: "", maxRepliesPerWindow: " " }))
      .toEqual({ ok: false, errors: { dailyBudgetRuns: "required", maxRepliesPerWindow: "required" } });
  });
  it("marca cada campo con su motivo", () => {
    expect(validateSettingsForm({ ...base, maxRepliesPerWindow: "0", loopWindowMinutes: "2000", debounceSeconds: "60", maxDebounceSeconds: "30", start: "", end: "25:00", agentName: "x".repeat(41) }))
      .toEqual({ ok: false, errors: { maxRepliesPerWindow: "range", loopWindowMinutes: "range", maxDebounceSeconds: "maxBelowMin", start: "required", end: "time", agentName: "tooLong" } });
    expect(validateSettingsForm({ ...base, maxRunsPerHour: "0", agentName: "Laura\tX" }))
      .toEqual({ ok: false, errors: { maxRunsPerHour: "range", agentName: "singleLine" } });
  });
});

describe("resúmenes por chat", () => {
  it("apagados por defecto y con el tope diario como número", () => {
    expect(validateSettingsForm(base)).toEqual({ ok: true, value: expect.objectContaining({ summariesEnabled: false, summaryDailyLimit: 100 }) });
    expect(validateSettingsForm({ ...base, summariesEnabled: true, summaryDailyLimit: "0" })).toEqual({ ok: true,
      value: expect.objectContaining({ summariesEnabled: true, summaryDailyLimit: 0 }) });
  });
  it("el tope diario es obligatorio y está acotado como en el servidor", () => {
    expect(validateSettingsForm({ ...base, summaryDailyLimit: "" })).toEqual({ ok: false, errors: { summaryDailyLimit: "required" } });
    expect(validateSettingsForm({ ...base, summaryDailyLimit: "1001" })).toEqual({ ok: false, errors: { summaryDailyLimit: "range" } });
  });
});

describe("seguimiento en soporte", () => {
  it("apagado guarda una lista vacía aunque queden intervalos escritos", () => {
    expect(validateSettingsForm({ ...base, followUpDays: ["3", "abc"] })).toEqual({ ok: true,
      value: expect.objectContaining({ followUpDays: [], followUpNeedsApproval: true }) });
  });
  it("encendido acepta de 1 a 3 intervalos de 1 a 365 días, en orden y con repetidos", () => {
    for (const days of [["1"], ["3", "7"], ["7", "7", "365"], [" 30 "]]) {
      const result = validateSettingsForm({ ...base, followUpOn: true, followUpDays: days, followUpNeedsApproval: false });
      expect(result).toEqual({ ok: true, value: expect.objectContaining({ followUpDays: days.map(d => Number(d.trim())), followUpNeedsApproval: false }) });
    }
  });
  it("encendido sin intervalos, con 4, con 0, 366, decimales o texto: error en el campo", () => {
    expect(validateSettingsForm({ ...base, followUpOn: true, followUpDays: [] })).toEqual({ ok: false, errors: { followUpDays: "required" } });
    for (const days of [["1", "2", "3", "4"], ["0"], ["366"], ["2.5"], ["-3"], [""], ["tres"]]) {
      expect(validateSettingsForm({ ...base, followUpOn: true, followUpDays: days }), JSON.stringify(days))
        .toEqual({ ok: false, errors: { followUpDays: "range" } });
    }
  });
  it("valida cada intervalo por separado para marcar el campo exacto", () => {
    expect(["1", "365", " 7 "].every(validFollowUpDay)).toBe(true);
    expect(["0", "366", "1.5", "", "x", "-1"].some(validFollowUpDay)).toBe(false);
  });
});

describe("qué manda y qué confirma la sección de seguimiento", () => {
  const on = (days: number[], needsApproval = true) => ({ followUpDays: days, followUpNeedsApproval: needsApproval });
  it("sin cambios no manda nada (otro ajuste no toca el seguimiento)", () => {
    expect(followUpSave(on([3, 7]), { days: [3, 7], needsApproval: true })).toEqual({ body: {}, needsAutoConfirm: false, daysChanged: false });
    // Apagado con la aprobación desmarcada en el formulario: sigue siendo «apagado con aprobación».
    expect(followUpSave(on([], false), { days: [], needsApproval: true }).body).toEqual({});
  });
  it("manda sólo lo cambiado, con la base vista", () => {
    const base = { days: [3], needsApproval: true };
    expect(followUpSave(on([3, 10]), base)).toEqual({ body: { followUpDays: [3, 10], followUpBase: base }, needsAutoConfirm: false, daysChanged: true });
  });
  it("apagar restablece la aprobación", () => {
    const base = { days: [3], needsApproval: false };
    expect(followUpSave(on([], false), base).body).toEqual({ followUpDays: [], followUpNeedsApproval: true, followUpBase: base });
  });
  it("confirma toda transición hacia el envío automático, y sólo esas", () => {
    expect(followUpSave(on([3], false), { days: [3], needsApproval: true }).needsAutoConfirm).toBe(true);
    // Secuencia de la revisión: guardado sin aprobación, apagado (con aprobación) y reencendido sin aprobación.
    expect(followUpSave(on([5], false), { days: [], needsApproval: true }).needsAutoConfirm).toBe(true);
    // Estado antiguo «apagado sin aprobación»: reencender también confirma.
    expect(followUpSave(on([5], false), { days: [], needsApproval: false }).needsAutoConfirm).toBe(true);
    // Ya era envío automático: cambiar las esperas no vuelve a preguntar.
    expect(followUpSave(on([4], false), { days: [3], needsApproval: false }).needsAutoConfirm).toBe(false);
    expect(followUpSave(on([3], true), { days: [3], needsApproval: false }).needsAutoConfirm).toBe(false);
  });
});
