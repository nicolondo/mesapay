import { expect, it, vi } from "vitest";
import { candidates, preferredFor, selectModel, type Model } from "./catalog";

const model = (id: string, released = 1): Model => ({
  id, released, maxTokens: 64000, efforts: [], image_input: true, pdf_input: true, structured_outputs: true,
});
const old = model("claude-haiku-4-5");
const latest = model("claude-haiku-5-5", 2);
const models = [old, latest, model("claude-haiku-9-0-preview", 5), model("claude-opus-6", 4)];

it("respeta entorno, preferencia y valor de código en ese orden", () => {
  vi.stubEnv("ANTHROPIC_MODEL", " override ");
  expect(preferredFor("chart", "saved")).toBe("override");
  vi.stubEnv("ANTHROPIC_MODEL", "");
  expect(preferredFor("chart", "saved")).toBe("saved");
  expect(preferredFor("chart")).toBe(old.id);
  vi.unstubAllEnvs();
});
it("informa la novedad sin mover el preferido ni un reemplazo vivo", () => {
  expect(selectModel("chart", old.id, models)).toMatchObject({ effective: old, newer: latest.id });
  expect(selectModel("chart", "claude-haiku-3", models, {
    preferred: "claude-haiku-3", effective: old.id, changedAt: "",
  }).effective).toEqual(old);
});
it("elige por fecha, desempata numéricamente y descarta previews y otras familias", () => {
  expect(selectModel("chart", "claude-haiku-3", models).effective).toEqual(latest);
  expect(candidates("chart", old.id, [model("claude-haiku-10"), model("claude-haiku-9")])[0].id).toBe("claude-haiku-10");
  expect(selectModel("insights", "claude-sonnet-4-5", models).effective?.id).toBe("claude-sonnet-4-5");
  expect(selectModel("insights", "claude-haiku-3", models).effective).toEqual(latest);
});
it("exige imágenes y PDF para documentos, salida estructurada para WhatsApp", () => {
  for (const cap of ["pdf_input", "image_input"] as const) {
    expect(selectModel("documents", "claude-haiku-3", [old, { ...latest, [cap]: false }]).effective).toEqual(old);
  }
  expect(selectModel("judge", latest.id, [{ ...old, structured_outputs: false }]).effective).toBeNull();
});

it("un alias no anuncia su propia versión fechada ni sube una preferencia de familia desconocida", () => {
  const dated = model("claude-haiku-4-5-20251001");
  expect(selectModel("menu", old.id, [dated, { ...old, canonical: dated.id }]).newer).toBeNull();
  expect(selectModel("whatsapp", "private-model", models).effective?.id).toBe("private-model");
  expect(selectModel("insights", "claude-3-5-haiku-latest", models).effective).toEqual(latest);
});

it("sólo una negativa explícita descarta candidatos, nunca el preferido listado", () => {
  const denied = { ...latest, image_input: false };
  expect(selectModel("documents", latest.id, [old, denied]).effective).toEqual(denied);
  expect(selectModel("documents", "claude-haiku-3", [old, { ...latest, image_input: null }]).effective?.id).toBe(latest.id);
  expect(selectModel("documents", old.id, [])).toMatchObject({ confirmed: false, effective: { id: old.id } });
});
