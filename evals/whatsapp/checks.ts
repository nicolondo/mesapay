import { normalizeForSearch } from "../../src/lib/help/search";

export type Scenario = {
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
