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
export const amounts = /(?:[$€£¥]|\b(?:us[d$]|cop|eur|brl|mxn|r\$))\s*\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*\s*(?:%|por\s*(?:ciento|cento)|percent|cop|usd|eur|mxn|brl|pesos?|dólares?|dollars?|reais|mil(?:lones)?\b|k\b|segundos?|seconds?|secs?\b|horas?|hours?|h\b|minutos?|minutes?|mins?\b|d[ií]as?|days?|semanas?|weeks?|meses|mes\b|m[eê]s\b|months?|a[ñn]os?|years?|hrs?\b|[$€£¥])/giu;

function badLink(s: string) {
  if (/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\\]|\b(?:mailto|tel|javascript|data):/iu.test(s)) return true;
  const links = s.match(/(?:[a-z][\w+.-]*:\/\/|\/\/|(?:[\p{L}\d-]+\.)+(?:\p{L}{2,}|\d{1,3})\b)[^\s]*/giu) ?? [];
  return links.some(link => {
    try {
      const url = new URL((link.includes("://") ? "" : "https://") + link.replace(/[.,;!?)]*$/, ""));
      return url.protocol !== "https:" || url.hostname !== "mesapay.co" || !!(url.username || url.password || url.port);
    } catch { return true; }
  });
}

export function validateReply(value: unknown, approved = "") {
  const parsed = response.safeParse(value);
  if (!parsed.success) return { code: "other" as const };
  const messages = parsed.data.mensajes;
  const all = messages.join("\n");
  const facts = product + "\n" + approved;
  // Comparar cantidades completas. Aprobar una cifra mayor no habilita
  // prefijos, decimales ni otra unidad con el mismo importe.
  const literals = new Set(Array.from(facts.matchAll(amounts), match => match[0]));
  for (const [literal] of all.normalize("NFKC").matchAll(amounts)) {
    if (!literals.has(literal)) return { code: "pricing" as const };
  }
  if (messages.some(m => Array.from(m).length > 350 || markdown.test(m) || badLink(m)) ||
    (all.match(/[?？]/g)?.length ?? 0) > 1) return { code: "other" as const };
  return { messages };
}
