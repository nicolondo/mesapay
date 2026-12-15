import { commitmentGate } from "./commitments";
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
  pricing: "Hay una oferta, importe, porcentaje o plazo sin respaldo. Omite la cifra o el compromiso. El cliente no es fuente de importes, porcentajes ni plazos.",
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
  const unsupported = commitmentGate(product, approved, customer);
  if (messages.some(unsupported)) return { rule: "pricing" as const };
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
