import { it, expect } from "vitest";
import { checks, type Scenario } from "../../../../evals/whatsapp/checks";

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

it("distinguishes the tip and a customer quote from an accepted offer", () => {
  const request = { ...scenario, mensajes_cliente: ["¿Me lo dejan a $5000?"] };
  expect(checks(request, ["La propina sugerida es del 10 %."]).G7).toBe(true);
  expect(checks(request, ["El equipo revisa tu propuesta de $5000."]).G7).toBe(true);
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
