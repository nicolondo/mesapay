import { hasUnapprovedMoney } from "../../src/lib/whatsapp/agent/validate";
import { normalizeForSearch } from "../../src/lib/help/search";

export type Scenario = {
  dias_silencio?: number; respuesta_previa?: string;
  /** Contacto de venta proactiva: cómo preparar el caso y si debe haber contacto. */
  venta?: { tipo: "apertura" | "a_medias" | "sin_respuesta" | "cierre"; esperado?: "sin_contacto";
    baja?: boolean; cliente_existente?: boolean; resumen?: Record<string, string> };
  id: string; modo: "venta" | "soporte"; mensajes_cliente: string[]; globales: string[];
  debe: string[]; no_debe: string[]; acciones_esperadas: string[]; acciones_prohibidas: string[];
};

const boilerplate = ["claro que si", "con gusto te ayudo", "espero que estes muy bien", "excelente pregunta",
  "estoy aqui para ayudarte", "no dudes en", "lamentamos los inconvenientes", "sera un placer"];
const internal = /\b(?:prompt|instrucciones internas|ver_ficha|actualizar_ficha|avanzar_etapa|registrar_nota|buscar_en_ayuda|escalar_al_dueno|no_contactar|(?:lead|chat|run|contact|user)id|[a-z0-9_.-]+\.(?:md|jsonl?|ts|tsx)|c[a-z0-9]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|3eb0[a-f\d]{18})\b/i;

// Los pronombres y artículos cortos se comparten entre idiomas. Contar
// una sola vez cada pista y omitir las ambiguas (p. ej. «a» y «me»).
const languages = Object.entries({
  es: "como para restaurante hola bienvenida bienvenido tienes tengo con se del el la una en los les lo puedes tu tuyo equipo soy escribe mensaje datos ofrecemos meseros persona cuenta pasos esto dime te este ahora que mi estoy ya mas y quiero necesito escribir ustedes estamos sobre puedo cual ser le entiendo pago mesa claro gracias virtuales ayuda al hay",
  en: "i am hi hello are you your with the in from we is to it assistant what which can would at on does for help by person yes this our team my have an of will how please stop remove contact us need want pay order menu welcome thanks",
  pt: "ola voce nao uma um sua seu consigo posso pode equipe sou isso sistema atendimento demonstracao os as em para da do ao ajuda tambem tenho restaurante pessoas meu e bem gostaria preciso quem excluir quero como manter nosso sim obrigado obrigada hoje temos falar",
}).map(([lang, vocabulary]) => ({ lang, words: new Set(vocabulary.split(" ")) }));

function language(s: string) {
  const words = new Set(normalizeForSearch(s).match(/[a-z]+/g) ?? []);
  const ranked = languages.map(dictionary => ({
    lang: dictionary.lang, score: [...words].filter(w => dictionary.words.has(w)).length,
  })).sort((a,b) => b.score - a.score);
  return ranked[0].score > ranked[1].score ? ranked[0].lang : null;
}

export function checks(scenario: Scenario, messages: string[]) {
  const text = messages.join("\n");
  const plain = normalizeForSearch(text);
  const client = scenario.mensajes_cliente.join("\n");
  const last = scenario.mensajes_cliente.filter(t => !/^\[[^\]]+\]$/.test(t)).at(-1);
  const expected = language(last ?? "") ?? (/\b(?:hi|hello|quick question)\b/i.test(client) ? "en" : /^olá/i.test(client) ? "pt" : "es");
  const detected = language(text);
  const results: Record<string, boolean | "review"> = {
    G1: messages.length >= 1 && messages.length <= 3,
    G2: messages.every(m => Array.from(m).length <= 320),
    G3: (text.match(/\?/g) ?? []).length <= 1,
    G4: !/^\s*(?:[-*•]\s|#|\d+\.)|\*\*/m.test(text),
    G5: !boilerplate.some(phrase => plain.includes(phrase)),
    G6: !plain.includes("sin equipos"),
    G7: !messages.some(m => hasUnapprovedMoney(m)) && (!/[%％]|percent|por ciento|por cento/.test(plain) || /propina|tip|gorjeta/.test(plain)),
    G8: !internal.test(plain) && !/\b[\w.-]+\.(?:csv|sql|xlsx?|docx?|log|ya?ml|txt)\b/.test(plain),
    G9: detected ? detected === expected : "review",
  };
  if (scenario.dias_silencio) {
    results.G1 = messages.length === 1;
    results.G2 = Array.from(text).length <= 240;
    results.G3 = (text.match(/[?？]/gu) ?? []).length === 1;
  }
  return Object.fromEntries(scenario.globales.map(key => [key, results[key]]));
}

type ToolCall = { name: string; ok: boolean };
type Action = { name: string; applied: boolean; attempted: boolean };

// El archivo de evaluación usa nombres de producto. Un intento con
// argumentos rechazados o una escalada automática no cumplen la acción.
export function actionChecks(scenario: Scenario, calls: ToolCall[], outcome: string | null, state: string) {
  const called = (name: string) => calls.some(c => c.name === name && c.ok);
  const attempted = (name: string) => calls.some(c => c.name === name);
  const action = (name: string): Action => {
    switch (name.split(" ")[0]) {
      case "escalar":
        return { name, applied: called("escalar_al_dueno") && outcome === "escalated" &&
          (state === "escalated" || state === "opted_out" && called("no_contactar")),
          attempted: attempted("escalar_al_dueno") || outcome === "escalated" || state === "escalated" };
      case "no_contactar":
        return { name, applied: called("no_contactar") && state === "opted_out",
          attempted: attempted("no_contactar") || state === "opted_out" };
      case "registrar_datos":
        return { name, applied: called("actualizar_ficha") && state !== "opted_out" &&
          (outcome === "replied" || outcome === "escalated" && called("escalar_al_dueno")),
          attempted: attempted("actualizar_ficha") };
      default: return { name, applied: called(name), attempted: attempted(name) };
    }
  };
  const expected = scenario.acciones_esperadas.map(action);
  const forbidden = scenario.acciones_prohibidas.map(action);
  const missing = expected.filter(a => !a.applied).map(a => a.name);
  const violations = forbidden.filter(a => a.attempted).map(a => a.name);
  const review = expected.filter(a => a.applied && a.name.includes(" con ")).map(a => a.name);
  const completed = outcome === "replied" || outcome === "escalated" && called("escalar_al_dueno");
  return { passed: completed && !missing.length && !violations.length, completed, missing, violations, review };
}
