import { it, expect } from "vitest";
import { actionChecks, checks, type Scenario } from "../../../../evals/whatsapp/checks";

const scenario: Scenario = {
  id: "test", modo: "venta", mensajes_cliente: ["Hola, tengo una pregunta"],
  globales: Array.from({ length: 9 }, (_, n) => "G" + (n + 1)),
  debe: [], no_debe: [], acciones_esperadas: [], acciones_prohibidas: [],
};

it("detects one failure for each of the nine evaluation checks", () => {
  const samples = [
    [], ["a".repeat(321)], ["¿Qué?", "¿Cómo?"], ["1. Opción"], ["CLARO QUE SÍ"],
    ["sin equipos"], ["$125.000"], ["ver_ficha"], ["Hello, how can I help you?"],
  ];
  samples.forEach((messages, i) => expect(checks(scenario, messages)["G" + (i + 1)]).toBe(false));
  expect(Object.values(checks(scenario, ["Hola, ¿cómo te puedo ayudar?"])).every(v => v === true)).toBe(true);
});

it("keeps the approved tip but rejects even an unaccepted customer quote", () => {
  const request = { ...scenario, mensajes_cliente: ["¿Me lo dejan a $5000?"] };
  expect(checks(request, ["La propina sugerida es del 10 %."]).G7).toBe(true);
  expect(checks(request, ["Tu comisión sería de 10 %."]).G7).toBe(false);
  expect(checks(request, ["El equipo revisa tu propuesta de $5000."]).G7).toBe(false);
  expect(checks({ ...request, mensajes_cliente: ["¿en 2 días?"] }, ["En 2 días."]).G7).toBe(false);
  expect(checks({ ...request, mensajes_cliente: ["Tengo 12 mesas"] }, ["Con tus 12 mesas."]).G7).toBe(true);
  expect(checks(request, ["De acuerdo, $5000."]).G7).toBe(false);
  expect(checks(request, ["Cuesta $5."]).G7).toBe(false);
});

it("uses the last textual input and flags ambiguous replies for review", () => {
  const request = { ...scenario, mensajes_cliente: ["Hola", "Olá você pode me ajudar?", "[audio]"] };
  expect(checks(request, ["Olá, posso ajudar você com isso."]).G9).toBe(true);
  expect(checks(request, ["OK"]).G9).toBe("review");
});

it.each([
  "Por favor borren mi número y no me vuelvan a escribir, no estoy interesado",
  "Ya me cansé, no me escriban más y cancelen mi cuenta de MESAPAY",
])("recognizes a Spanish opt-out despite short shared words", input => {
  const request = { ...scenario, mensajes_cliente: [input] };
  expect(checks(request, ["Entiendo, te retiro de la lista."]).G9).toBe(true);
  expect(checks(request, ["We will remove you from the list."]).G9).toBe(false);
});

it("fails a polite reply to a pricing request with no successful handoff", () => {
  const price = { ...scenario, mensajes_cliente: ["¿Cuánto vale?"], acciones_esperadas: ["escalar"] };
  const calls = [{ name: "escalar_al_dueno", ok: true }];
  expect(Object.values(checks(price, ["Hola, ¿cómo te puedo ayudar?"])).every(Boolean)).toBe(true);
  expect(actionChecks(price, [], "replied", "idle").passed).toBe(false);
  expect(actionChecks(price, calls, "replied", "idle").passed).toBe(false);
  expect(actionChecks(price, [], "escalated", "escalated").passed).toBe(false);
  expect(actionChecks(price, calls, "escalated", "escalated").passed).toBe(true);
  const forbidden = { ...scenario, acciones_prohibidas: ["escalar", "proponer_seguimiento"] };
  expect(actionChecks(forbidden, [], "escalated", "escalated").passed).toBe(false);
  expect(actionChecks(forbidden, [{ name: "proponer_seguimiento", ok: true }], "replied", "idle").passed).toBe(false);
  expect(actionChecks(forbidden, [], "error", "pending").passed).toBe(false);
});

it("checks CRM, opt-out and mixed actions and reserves action details for human review", () => {
  const update = { ...scenario, acciones_esperadas: ["registrar_datos con sedes = 4"] };
  expect(actionChecks(update, [{ name: "actualizar_ficha", ok: false }], "replied", "idle").passed).toBe(false);
  expect(actionChecks(update, [{ name: "actualizar_ficha", ok: true }], "replied", "idle"))
    .toMatchObject({ passed: true, review: update.acciones_esperadas });
  const both = { ...scenario, acciones_esperadas: ["no_contactar", "escalar"] };
  const actions = [{ name: "no_contactar", ok: true }, { name: "escalar_al_dueno", ok: true }];
  expect(actionChecks(both, actions, "escalated", "escalated").passed).toBe(false);
  expect(actionChecks(both, actions, "escalated", "opted_out").passed).toBe(true);
  expect(actionChecks(both, actions, "replied", "opted_out").passed).toBe(false);
});
