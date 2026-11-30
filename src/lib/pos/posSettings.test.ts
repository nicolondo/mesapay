import { describe, expect, it } from "vitest";
import { defaultPrintTicket, resolvePosSettings } from "./posSettings";

const off = {
  posEnabled: false,
  posTipSuggested: false,
  posPrintTicket: null,
  serviceMode: "table",
};

describe("resolvePosSettings", () => {
  it("un comercio de hoy tiene el POS apagado y sin propina sugerida", () => {
    expect(resolvePosSettings(off)).toEqual({
      enabled: false,
      tipSuggested: false,
      printTicket: false,
    });
  });
  it("en mostrador el tiquete se imprime por defecto", () => {
    expect(resolvePosSettings({ ...off, serviceMode: "counter" }).printTicket).toBe(true);
  });
  it("en mesas no se imprime por defecto", () => {
    expect(resolvePosSettings({ ...off, serviceMode: "table" }).printTicket).toBe(false);
  });
  it.each([
    ["counter", false],
    ["table", true],
  ])("la decisión explícita del dueño gana sobre el default de %s", (serviceMode, choice) => {
    expect(resolvePosSettings({ ...off, serviceMode, posPrintTicket: choice }).printTicket).toBe(
      choice,
    );
  });
  it("la propina sugerida se puede encender", () => {
    expect(resolvePosSettings({ ...off, posEnabled: true, posTipSuggested: true })).toEqual({
      enabled: true,
      tipSuggested: true,
      printTicket: false,
    });
  });
});

describe("defaultPrintTicket", () => {
  it("sólo mostrador imprime por defecto", () => {
    expect(defaultPrintTicket("counter")).toBe(true);
    expect(defaultPrintTicket("table")).toBe(false);
  });
});
