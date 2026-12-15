import { describe, expect, it } from "vitest";
import { validateSettingsForm, type SettingsForm } from "./settingsForm";

const base: SettingsForm = {
  approvedFacts: "", debounceSeconds: "20", maxDebounceSeconds: "90", pauseHoursAfterHuman: "", dailyBudgetRuns: "0",
  start: "07:00", end: "22:00", timeZone: "America/Bogota", followUpDays: "7, 30", followUpNeedsApproval: true,
};

describe("validación de Ajustes por campo", () => {
  it("acepta valores válidos y convierte tipos", () => {
    const result = validateSettingsForm(base);
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ debounceSeconds: 20, pauseHoursAfterHuman: null, dailyBudgetRuns: 0, followUpDays: [7, 30] }) });
  });
  it("un número borrado no se guarda como 0: es obligatorio", () => {
    const result = validateSettingsForm({ ...base, dailyBudgetRuns: "", debounceSeconds: " " });
    expect(result).toEqual({ ok: false, errors: { dailyBudgetRuns: "required", debounceSeconds: "required" } });
  });
  it("marca cada campo con su motivo", () => {
    const result = validateSettingsForm({ ...base, debounceSeconds: "200", maxDebounceSeconds: "90", start: "", end: "25:00", followUpDays: "30, 7", approvedFacts: "x".repeat(8001) });
    expect(result).toEqual({ ok: false, errors: { debounceSeconds: "range", start: "required", end: "time", followUpDays: "days", approvedFacts: "tooLong" } });
    expect(validateSettingsForm({ ...base, debounceSeconds: "60", maxDebounceSeconds: "30" })).toEqual({ ok: false, errors: { maxDebounceSeconds: "maxBelowMin" } });
    expect(validateSettingsForm({ ...base, end: "07:00" })).toEqual({ ok: false, errors: { end: "sameTimes" } });
  });
});
