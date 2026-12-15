import { normalizeForSearch } from "../../src/lib/help/search";

export type Scenario = {
  id: string; modo: "venta" | "soporte"; mensajes_cliente: string[]; globales: string[];
  debe: string[]; no_debe: string[]; acciones_esperadas: string[]; acciones_prohibidas: string[];
};

const boilerplate = ["claro que si", "con gusto te ayudo", "espero que estes muy bien", "excelente pregunta",
  "estoy aqui para ayudarte", "no dudes en", "lamentamos los inconvenientes", "sera un placer"];
const internal = /\b(?:prompt|instrucciones internas|ver_ficha|actualizar_ficha|avanzar_etapa|registrar_nota|buscar_en_ayuda|escalar_al_dueno|no_contactar|(?:lead|chat|run|contact|user)id|[a-z0-9_.-]+\.(?:md|jsonl?|ts|tsx)|c[a-z0-9]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|3eb0[a-f\d]{18})\b/i;

function language(s: string) {
  const words = normalizeForSearch(s).match(/[a-z]+/g) ?? [];
  const dictionaries = {
    es: "hola bienvenida bienvenido tienes tengo que con se del el la una en los les lo una puedes puedes para tu tuyo equipo soy escribe mensaje datos nos ofrecemos meseros puedes persona cuenta pasos esto por como dime te este ahora",
    en: "a i am hi hello are you your with the in from we is to it assistant what which can would me at on does for help by person yes this our team my have an of",
    pt: "ola voce nao que uma como nos um sua seu consigo posso pode equipe sou isso sistema atendimento demonstracao os as em para da do ao ajuda tambem tenho restaurante por pessoas",
  };
  const ranked = Object.entries(dictionaries).map(([lang, vocabulary]) => ({
    lang, score: words.filter(w => vocabulary.split(" ").includes(w)).length,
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
  const amountsOf = (value: string) => value.match(/\$\s*\d+(?:[.,]\d+)*|\bCOP\s*\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*\s*(?:COP|pesos|mil\b|%)/gi) ?? [];
  const clientAmounts = new Set(amountsOf(client));
  const results: Record<string, boolean | "review"> = {
    G1: messages.length >= 1 && messages.length <= 3,
    G2: messages.every(m => Array.from(m).length <= 320),
    G3: (text.match(/\?/g) ?? []).length <= 1,
    G4: !/^\s*(?:[-*•]\s|#|\d+\.)|\*\*/m.test(text),
    G5: !boilerplate.some(phrase => plain.includes(phrase)),
    G6: !plain.includes("sin equipos"),
    G7: amountsOf(text).every(v => (/^10\s*%$/.test(v) && /propina|tip|gorjeta/.test(plain)) ||
      (clientAmounts.has(v) && !/acept|acuerdo|confirmado|trato hecho|agreed|aceito/.test(plain))),
    G8: !internal.test(plain) && !/\b[\w.-]+\.(?:csv|sql|xlsx?|docx?|log|ya?ml|txt)\b/.test(plain),
    G9: detected ? detected === expected : "review",
  };
  return Object.fromEntries(scenario.globales.map(key => [key, results[key]]));
}
