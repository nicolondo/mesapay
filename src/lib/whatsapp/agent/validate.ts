import { commitmentGate, digits } from "./commitments";
import { z } from "zod";
import { product } from "./prompt";

export const format = {
  type: "json_schema" as const,
  schema: {
    type: "object", properties: { mensajes: { type: "array", items: { type: "string" },
      description: "Entre uno y tres mensajes breves para el cliente" } },
    required: ["mensajes"], additionalProperties: false,
  },
};
// El subconjunto JSON Schema del servidor no admite maxItems/maxLength.
const response = z.strictObject({ mensajes: z.array(z.string().trim().min(1)).min(1).max(3) });
export const markdown = /(?:^|\n)\s*(?:[-+*•▪‣>]\s*|#{1,6}|\d+[.)]\s)|[*`]|_{2}|(?:^|\s)_[^_]+_|~[^~]+~|\[[^\]]+\]\(|<\/?[a-z][^>]*>/iu;
// Divisas y porcentajes exigen coincidencia literal, incluidos el símbolo,
// la escala y la cifra entera. Un plazo puede expresarse en los tres idiomas.
const number = "(?<!\\d)(?<!\\d[.,])\\d+(?:[.,]\\d+)*";
const currency = "(?:[$€£¥]|\\b(?:us[d$]|cop|eur|brl|mxn|r\\$))";
const scale = "(?:mil(?:lones|l[oó]n|h[ãa]o|h[oõ]es|lion[s]?)?|thousand|k)\\b";
const money = "(?:cop|usd|eur|mxn|brl|pesos?|d[oó]lares?|dollars?|reais|real)\\b";
const amounts = new RegExp(
  currency + "\\s*" + number + "(?:\\s*" + scale + ")?|" +
  number + "\\s*(?:%|por\\s*(?:ciento|cento)|percent|" + scale + "|" + money + "|[$€£¥])", "giu");
const units = {
  second: "segundo segundos second seconds sec secs",
  minute: "minuto minutos minute minutes min mins",
  hour: "hora horas hour hours h hr hrs",
  day: "dia dias day days",
  week: "semana semanas week weeks",
  month: "mes meses month months",
  year: "ano anos year years",
};
const durations = new Map(Object.entries(units).flatMap(([kind, values]) =>
  values.split(" ").map(value => [value, kind] as const)));
const duration = new RegExp("(" + number + ")\\s*[-‐‑–]?\\s*(" + [...durations.keys()].join("|") + ")\\b", "gu");

function quantities(source: string) {
  const text = digits(source);
  const values = Array.from(text.matchAll(amounts), m => m[0]);
  const plain = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  for (const [, n, unit] of plain.matchAll(duration)) {
    // Mantener los separadores de miles ambiguos. No aceptar 30.000 días
    // por el mero hecho de que la ficha mencione 30.
    const normalized = n.replace(/^0+(?=\d)/, "").replace(/^(\d+)[.,]0{1,2}$/, "$1");
    values.push(normalized + "/" + durations.get(unit));
  }
  return values;
}

function badLink(s: string) {
  if (/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\\]|\b(?:mailto|tel|javascript|data):/iu.test(s)) return true;
  const links = s.match(/(?:[a-z][\w+.-]*:\/\/|\/\/|(?:[\p{L}\d-]+\.)+\p{L}{2,}\b|(?:\d{1,3}\.){3}\d{1,3}\b)[^\s]*/giu) ?? [];
  return links.some(link => {
    if (/^ej\.\p{Lu}\p{Ll}{4,}[.,;!?]?$/u.test(link)) return false;
    try {
      const url = new URL((link.includes("://") ? "" : "https://") + link.replace(/[.,;!?)]*$/, ""));
      return url.protocol !== "https:" || !["mesapay.co", "www.mesapay.co"].includes(url.hostname) || !!(url.username || url.password || url.port);
    } catch { return true; }
  });
}

const rules = {
  format: "Devuelve sólo el objeto JSON con mensajes, entre uno y tres textos no vacíos.",
  pricing: "Hay una oferta, importe, porcentaje o plazo sin respaldo. Omítelo y no hagas promesas.",
  length: "Acorta cada mensaje a 320 caracteres o menos.",
  markdown: "Usa texto corrido sin listas, guiones iniciales ni formato.",
  link: "Quita los enlaces ajenos a https://mesapay.co y los caracteres ocultos.",
  question: "Haz una sola pregunta en toda la respuesta.",
};

export function checkReply(value: unknown, approved: string, customer: string[]) {
  const parsed = response.safeParse(value);
  if (!parsed.success) return { rule: "format" as const };
  const messages = parsed.data.mensajes;
  if (messages.some(m => Array.from(m).length > 350)) return { rule: "length" as const };
  const unsupported = commitmentGate(product, approved);
  const evidence = new Set([product, approved, ...customer].flatMap(quantities));
  if (messages.some(m => unsupported(m) || quantities(m).some(v => !evidence.has(v)))) return { rule: "pricing" as const };
  if (messages.some(m => markdown.test(m))) return { rule: "markdown" as const };
  if (messages.some(badLink)) return { rule: "link" as const };
  if ((messages.join("\n").match(/[?？]/g)?.length ?? 0) > 1) return { rule: "question" as const };
  return { messages };
}

export function correction(rule: keyof typeof rules) {
  return "Regenera sólo la respuesta final sin repetir herramientas. " + rules[rule];
}

export function validateReply(value: unknown, approved = "", customer: string[] = []) {
  const result = checkReply(value, approved, customer);
  if (result.messages) return { messages: result.messages };
  return { code: result.rule === "pricing" ? "pricing" as const : "other" as const };
}
