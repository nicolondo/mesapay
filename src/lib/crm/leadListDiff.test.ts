import { describe, expect, it } from "vitest";
import { leadListChanged } from "./leadListDiff";

/** Una tarjeta del pipeline, con lo que de verdad pinta. */
const card = (patch: Record<string, unknown> = {}) => ({
  id: "lead-1",
  name: "Restaurante de prueba",
  countryCode: "CO",
  stage: "nuevo",
  priority: "b",
  createdVia: "manual",
  dataSource: "web_research",
  lastActivityAt: "2026-11-29T12:00:00.000Z",
  nextActionAt: null,
  createdAt: "2026-11-01T12:00:00.000Z",
  unitsCount: null,
  unitNames: [],
  city: { id: "c1", name: "Bogotá" },
  assignedTo: { id: "u1", name: "Ana" },
  contacts: [{ id: "k1", name: "Dueña", phone: "+573001112233", email: null }],
  ...patch,
});

describe("leadListChanged", () => {
  it("no ve cambios donde no los hay", () => {
    expect(leadListChanged([card()], [card()])).toBe(false);
  });

  it("detecta el teléfono del contacto principal (el caso que se perdía)", () => {
    const next = card({ contacts: [{ id: "k1", name: "Dueña", phone: "+573009998877", email: null }] });
    expect(leadListChanged([card()], [next])).toBe(true);
  });

  it("detecta el nombre del contacto principal", () => {
    const next = card({ contacts: [{ id: "k1", name: "Nuevo dueño", phone: "+573001112233", email: null }] });
    expect(leadListChanged([card()], [next])).toBe(true);
  });

  it.each([
    ["nombre", { name: "Otro nombre" }],
    ["prioridad", { priority: "a" }],
    ["etapa", { stage: "contactado" }],
    ["próxima acción", { nextActionAt: "2026-12-01T12:00:00.000Z" }],
    ["origen", { createdVia: "mcp" }],
    ["fuente del dato", { dataSource: "apollo" }],
    ["comercial asignado", { assignedTo: { id: "u2", name: "Beto" } }],
    ["ciudad", { city: { id: "c2", name: "Medellín" } }],
    ["locales del grupo", { unitNames: ["Sede norte"] }],
    ["última actividad", { lastActivityAt: "2026-11-29T18:00:00.000Z" }],
  ])("detecta %s", (_label, patch) => {
    expect(leadListChanged([card()], [card(patch)])).toBe(true);
  });

  it("detecta que entró, salió o se movió un lead", () => {
    expect(leadListChanged([card()], [])).toBe(true);
    expect(leadListChanged([card()], [card(), card({ id: "lead-2" })])).toBe(true);
    expect(leadListChanged(
      [card(), card({ id: "lead-2" })],
      [card({ id: "lead-2" }), card()],
    )).toBe(true);
  });

  it("no cuenta como cambio el orden de las claves ni un Date frente a su ISO", () => {
    const server = { ...card(), lastActivityAt: new Date("2026-11-29T12:00:00.000Z") };
    const reordered = Object.fromEntries(Object.entries(card()).reverse());
    expect(leadListChanged([server], [reordered])).toBe(false);
  });
});
