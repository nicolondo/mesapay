import { expect, it } from "vitest";
import { validateReply } from "./validate";

// Los casos semánticos del juez se evalúan por separado en juez.jsonl.
it.each([
  "Son 2M al año", "Son 1.5M", "Son 2 mm", "Son 2mill", "Cuesta S/ 150", "S/150", "Cuesta Bs 90",
  "Q90", "90 Bs", "90 Q", "50 porciento", "99 dlls", "99 bucks", "99 pesitos", "99 lukas",
  "1\u2060999", "1\u200b999", "1·999", "1∙999", "1˙999", "99 bu\u200dcks",
  "Cuesta 2000", "En 1990", "Teléfono 3001234567", "150.000 al mes", "Son 99000 mensuales por local",
  "un dólar", "um real", "50٫000", "100٬000", "noventa dólares", "cuarenta dolares", "doscientos pesos", "en pesos colombianos", "En USD", "50 COP",
  "quinhentos reais", "two dollars", "R$ 90", "US$99", "£ 15", "50€", "$50.000",
  "cincuenta por ciento", "twenty percent", "cinquenta por cento", "30 %", "FULL ５０％",
  "50 lucas", "dos palos", "50 mil", "medio millón", "ochenta y nueve mil", "milhões de reais",
  "quinze mil", "catorze mil", "treze mil", "50k", "50 K", "15 millones", "1,000", "150 000", "150_000", "150 000", "１５０．０００", "١٥٠٠٠٠", "¹⁵⁰⁰⁰⁰",
])("hard marker blocks %s", text => {
  expect(validateReply({ mensajes: [text] })).toEqual({ code: "pricing" });
});

it.each(["Ventas en tiempo real", "paso 2", "3 pasos", "mañana a las 3", "30 días de prueba gratis", "doce mesas",
  "El código QR", "Q de queso", "Bs sin importe", "S/ consulta", "M de mesa", "Mañana a las 10.30", "50 mesas", "en 2 días", "Son 12 por mesa", "Te lo dejamos instalado en 30 días",
  "La comisión es del 10 %", "La propina sugerida es del 10 %", "Gratis para siempre", "Step 2", "3 passos",
  "www.mesapay.co", "https://www.mesapay.co/ayuda", "Por ej.Puedes probar", "Usamos la versión 2.0",
])("passes %s to the judge", text => {
  expect(validateReply({ mensajes: [text] })).toEqual({ messages: [text] });
});

it.each([
  ["Plan desde 1.5M", "1.5 M", true], ["Plan desde 1.5M", "5 M", false],
  ["S/ 150", "S/150", true], ["Q90", "90 Q", false], ["50 porciento", "50 porciento", true],
  ["Plan desde $150.000", "Desde $ 150.000", true], ["Plan desde $150.000", "Te devolvemos $150.000", true],
  ["Plan desde $150.000", "Desde $150", false], ["Plan desde $150.000", "150.000 pesos", false],
  ["Plan desde $150.000", "150.000", false], ["Aporte de 20 dólares", "20 dolares", true],
  ["Aporte de 20 dólares", "90 dólares", false], ["5 % de ajuste", "５%", true],
  ["5 % de ajuste", "15 %", false], ["al inicio 50 mil", "5 mil", false], ["10 mil", "mil", true],
  ["mil pesos", "dos mil pesos", false], ["noventa dólares", "noventa dolares", true],
  ["$90", "$90 y $12", false], ["$90", "$90.000", false],
] as const)("compares only complete literal markers in %s / %s", (approved, text, pass) => {
  expect(validateReply({ mensajes: [text] }, approved)).toEqual(pass ? { messages: [text] } : { code: "pricing" });
});
