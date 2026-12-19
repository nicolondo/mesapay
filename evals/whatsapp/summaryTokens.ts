// Estimación SIN RED del ahorro de entrada del agente con resumen por chat.
// Construye las peticiones reales (herramientas, sistema y mensajes con
// conversation y summaryContext) sobre hilos sintéticos y cuenta caracteres.
// Uso: node --import tsx evals/whatsapp/summaryTokens.ts [salida.json]
//
// Criterio explícito (no hay contador local de tokens y no se llama a la API):
// - 1 token ≈ 3,2 caracteres (español con JSON, tokenizador de Opus 4.7+,
//   que usa hasta un 35 % más de tokens que los anteriores). El ahorro relativo
//   no depende de esta proporción.
// - Mensajes del cliente de 80 caracteres (media del conjunto de evaluación v2)
//   y burbujas del agente de 170, alternados. Cada turno añade dos filas.
// - El resumen típico ocupa unos 120 caracteres por campo; el máximo, 400.
// - Precios: Opus 5.5 entrada 4 $/M, lectura de caché 0,20 $/M; Haiku 5.5
//   entrada 0,10 $/M y salida 0,50 $/M.
import { writeFileSync } from "node:fs";
import { conversation, systemBlocks } from "../../src/lib/whatsapp/agent/prompt";
import { tools } from "../../src/lib/whatsapp/agent/tools";
import {
  SUMMARY_FIELDS, SUMMARY_KEEP, SUMMARY_MAX_FOLD, SUMMARY_THRESHOLD, summaryContext, summaryRequest, type SummaryFields,
} from "../../src/lib/whatsapp/agent/summary";

const charsPerToken = 3.2;
const price = { opusIn: 4, opusCacheRead: 0.2, haikuIn: 0.1, haikuOut: 0.5 };
const window = 60;
const tok = (chars: number) => Math.round(chars / charsPerToken);
const text = (n: number, i: number) => ("Mensaje " + i + " ").padEnd(n, "lorem ipsum dolor ");

const now = new Date("2026-12-15T15:00:00Z");
function thread(n: number) {
  // El último mensaje es del cliente (turno entrante).
  return Array.from({ length: n }, (_, k) => {
    const fromMe = (n - 1 - k) % 2 === 1;
    return { id: "m" + k, fromMe, kind: "text" as const, revokedAt: null, sentAt: new Date(+now - (n - k) * 60_000),
      text: text(fromMe ? 170 : 80, k), author: (fromMe ? "agent" : "contact") as "agent" | "contact" };
  });
}
// Cola literal tras la última actualización, si el worker va al día.
function tail(n: number) {
  let rest = 0;
  for (let i = 0; i < n; i++) {
    rest++;
    if (rest >= SUMMARY_THRESHOLD) rest -= Math.min(rest - SUMMARY_KEEP, SUMMARY_MAX_FOLD);
  }
  return rest;
}
const fields = (size: number) => Object.fromEntries(SUMMARY_FIELDS.map(k => [k, "x".repeat(size)])) as SummaryFields;
const chat = { agentMode: "sales" as const, agentState: "running" as const };
const config = { businessHours: { start: "00:00", end: "24:00", timeZone: "America/Bogota" }, agentName: "Equipo" };
const prefix = JSON.stringify(tools).length + JSON.stringify(systemBlocks("")).length;
const size = (messages: ReturnType<typeof conversation>) => JSON.stringify(messages).length;

const rows = [50, 200, 500].map(n => {
  const all = thread(n);
  const today = all.slice(-window);
  const t = n >= SUMMARY_THRESHOLD ? tail(n) : n;
  const recent = all.slice(-Math.min(t, window));
  const summaryChars = (s: number) => size(conversation(recent, chat, config, now, undefined, summaryContext(fields(s), false)));
  const full = size(conversation(all, chat, config, now));
  const current = size(conversation(today, chat, config, now));
  const typical = n >= SUMMARY_THRESHOLD ? summaryChars(120) : current;
  const worst = n >= SUMMARY_THRESHOLD ? summaryChars(400) : current;
  // Media del ciclo: la cola oscila entre 20 y 39 mensajes.
  const cycle = Array.from({ length: SUMMARY_STEP() }, (_, k) => all.slice(-(SUMMARY_KEEP + k)))
    .map(r => size(conversation(r[0].fromMe ? r.slice(1) : r, chat, config, now, undefined, summaryContext(fields(120), false))));
  const average = Math.round(cycle.reduce((a, b) => a + b, 0) / cycle.length);
  return {
    mensajes: n, colaLiteral: t,
    prefijoCacheadoTokens: tok(prefix),
    entradaHiloCompletoTokens: tok(full), entradaHoyVentana60Tokens: tok(current),
    entradaConResumenTokens: tok(typical), entradaConResumenMediaCicloTokens: tok(average), entradaConResumenPeorCasoTokens: tok(worst),
    ahorroFrenteAHoyPct: Math.round(100 * (1 - Math.min(average, current) / current)),
  };
});
function SUMMARY_STEP() { return SUMMARY_THRESHOLD - SUMMARY_KEEP; }

// Coste de cada actualización del resumen (Haiku) con 20 mensajes nuevos.
const update = summaryRequest(fields(120), thread(SUMMARY_STEP()).map(m => ({ ...m, author: m.author })), "America/Bogota");
const updateIn = tok(JSON.stringify(update.system).length + JSON.stringify(update.messages).length);
const updateOut = tok(JSON.stringify(fields(120)).length);
const updateCost = (updateIn * price.haikuIn + updateOut * price.haikuOut) / 1e6;
// Una actualización cada 20 filas, es decir, cada 10 turnos.
const perTurnSummaryCost = updateCost / 10;

const costs = rows.map(r => {
  const cached = r.prefijoCacheadoTokens * price.opusCacheRead / 1e6;
  const before = cached + r.entradaHoyVentana60Tokens * price.opusIn / 1e6;
  const after = cached + Math.min(r.entradaConResumenMediaCicloTokens, r.entradaHoyVentana60Tokens) * price.opusIn / 1e6
    + (r.mensajes >= SUMMARY_THRESHOLD ? perTurnSummaryCost : 0);
  return { mensajes: r.mensajes, costeEntradaPorPeticionHoyUSD: +before.toFixed(5), costeEntradaPorPeticionConResumenUSD: +after.toFixed(5) };
});
const report = { criterio: { charsPerToken, price, window, keep: SUMMARY_KEEP, threshold: SUMMARY_THRESHOLD },
  actualizacion: { entradaTokens: updateIn, salidaTokens: updateOut, costeUSD: +updateCost.toFixed(6) }, rows, costs };
console.log(JSON.stringify(report, null, 2));
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(report, null, 2));
