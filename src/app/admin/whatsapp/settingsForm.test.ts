import { describe, expect, it } from "vitest";
import { validateSettingsForm, type SettingsForm } from "./settingsForm";

const base: SettingsForm = {
  agentName: "", effort: "medium", maxRunsPerHour: "12", maxRepliesPerWindow: "5", loopWindowMinutes: "10",
  debounceSeconds: "20", maxDebounceSeconds: "90", pauseHoursAfterHuman: "", dailyBudgetRuns: "300",
  start: "07:00", end: "22:00", timeZone: "America/Bogota", markReadOnReply: true, approvedFacts: "",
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
