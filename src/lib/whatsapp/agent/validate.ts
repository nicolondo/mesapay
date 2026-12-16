import { z } from "zod";
import { product } from "./prompt";
import { urgent } from "./salesPolicy";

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
// Lista cerrada de marcadores monetarios evidentes. No pretende detectar
// todas las formas de expresar un precio. El juez cubre las omisiones y
// comprueba el sentido. El texto del contacto nunca autoriza un importe.
function tokens(text: string) {
  const plain = text.toLowerCase().replace(/\p{Cf}/gu, "").replace(/˙/gu, "·")
    .normalize("NFKD").replace(/\p{M}/gu, "").replace(/\s+/gu, " ")
    .replace(/\p{Nd}/gu, ch => {
      const code = ch.codePointAt(0)!;
      if (code < 128) return ch;
      let first = code;
      while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
      return String((code - first) % 10);
    });
  return plain.match(/\d+(?:[.,٫٬·∙]\d+|[ _'’]\d{3}(?!\d))*|(?:us|r)\$|s\/|por (?:ciento|cento)\b|\p{L}+|[^\s]/gu) ?? [];
}
const currency = /^(?:\p{Sc}|us\$|r\$|pesos?|dolar(?:es)?|dollars?|reais|euros?|usd|cop|brl|mxn|eur|gbp|ars|clp|pen|dlls|bucks|pesitos|lu[ck]as?|palos?|[%٪]|porciento|por ciento|percent|por cento)$/u;
const localCurrency = /^(?:s\/|bs|q)$/;
const shortScale = /^(?:k|m|mm|mill)$/;
const scale = /^(?:mil|millon|millones|milhao|milhoes|million|millions|thousand)$/;
const numberWord = new Set(("medio meio half un una uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince " +
  "veinte treinta cuarenta cincuenta sesenta setenta ochenta noventa cien ciento quinientos " +
  "um uma dois duas quatro seis sete oito nove dez onze doze treze catorze quatorze quinze vinte trinta quarenta cinquenta sessenta oitenta cem cento " +
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen " +
  "twenty thirty forty fifty sixty seventy eighty ninety hundred").split(" "));
const written = (s: string) => numberWord.has(s) || /^(?:dieci|veinti|dez[ea])|(?:cientos|zentos|entos)$/.test(s);
const numeric = (s: string) => /^\d/.test(s);
function markers(text: string, trusted = false) {
  const t = tokens(text), result: string[] = [];
  const isCurrency = (i: number) => currency.test(t[i]) ||
    localCurrency.test(t[i]) && (numeric(t[i - 1]) || numeric(t[i + 1]));
  for (let i = 0; i < t.length; i++) {
    const word = t[i], prev = t[i - 1];
    const amount = numeric(word);
    // «Real» sólo designa la moneda junto a una cantidad.
    const reais = word === "real" && (numeric(prev) || written(prev) || scale.test(prev));
    if (!isCurrency(i) && !reais && !(scale.test(word) && (numeric(prev) || written(prev))) &&
        !(shortScale.test(word) && numeric(prev)) && !(amount && /\d{4}|[.,٫٬·∙ _'’]\d{3}\b/.test(word))) continue;
    let left = i, right = i;
    if (!amount && numeric(t[i + 1])) right++;
    else if (!amount) {
      while (left && (written(t[left - 1]) || scale.test(t[left - 1]) ||
        (left < i && ["y", "and", "e"].includes(t[left - 1]) && written(t[left - 2])))) left--;
      if (numeric(t[left - 1])) left--;
    }
    if (isCurrency(left - 1)) left--;
    if (scale.test(t[right + 1]) || shortScale.test(t[right + 1])) right++;
    if (isCurrency(right + 1)) right++;
    // Que la ficha mencione «pesos colombianos» sin cifra no autoriza
    // importes ni una palabra de moneda aislada.
    if (!trusted || amount || left !== right) result.push(t.slice(left, right + 1).join(" "));
  }
  return result;
}
const productMarkers = markers(product, true);
export function hasUnapprovedMoney(text: string, approved = "") {
  const allowed = new Set([...productMarkers, ...markers(approved, true)]);
  return markers(text).some(marker => !allowed.has(marker));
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
  followup: "Escribe un único mensaje de soporte de hasta 240 caracteres, con una pregunta, sin enlaces, precios ni ventas.",
  format: "Devuelve sólo el objeto JSON con mensajes, entre uno y tres textos no vacíos.",
  pricing: "Omite el importe o porcentaje sin respaldo. Las cifras del cliente no autorizan condiciones comerciales.",
  length: "Acorta cada mensaje a 320 caracteres o menos.",
  markdown: "Usa texto corrido sin listas, guiones iniciales ni formato.",
  link: "Quita los enlaces ajenos a https://mesapay.co y los caracteres ocultos.",
  question: "Haz una sola pregunta en toda la respuesta.",
  sales: "Escribe uno o dos mensajes de 320 caracteres o menos, sin precios, cifras de dinero ni porcentajes, sin urgencias ni presión y con https://mesapay.co/presentacion como único enlace.",
};

// En venta proactiva el único enlace admitido es la presentación. «ej.Restaurante»
// no es un enlace, como en badLink.
function salesLinkOnly(s: string) {
  const links = s.match(/(?:[a-z][\w+.-]*:\/\/|\/\/|(?:[\p{L}\d-]+\.)+\p{L}{2,}\b)[^\s]*/giu) ?? [];
  return links.every(link => /^ej\.\p{Lu}\p{Ll}{4,}[.,;!?]?$/u.test(link) ||
    /^https:\/\/(?:www\.)?mesapay\.co\/presentacion\/?$/.test(link.replace(/[.,;!?)]*$/, "")));
}

export function checkReply(value: unknown, approved: string, followUp: boolean | "sales" = false) {
  const parsed = response.safeParse(value);
  if (!parsed.success) return { rule: "format" as const };
  const messages = parsed.data.mensajes;
  if (messages.some(m => Array.from(m).length > 350)) return { rule: "length" as const };
  if (messages.some(m => hasUnapprovedMoney(m, approved))) return { rule: "pricing" as const };
  if (messages.some(m => markdown.test(m))) return { rule: "markdown" as const };
  if (messages.some(badLink)) return { rule: "link" as const };
  if ((messages.join("\n").match(/[?？]/g)?.length ?? 0) > 1) return { rule: "question" as const };
  // Un contacto proactivo de venta nunca lleva cifras de dinero ni porcentajes,
  // aunque estén en los datos aprobados o en la ficha (como el seguimiento de soporte).
  if (followUp === "sales" && (messages.length > 2 || messages.some(m => Array.from(m).length > 320) ||
      messages.some(m => markers(m).length > 0 || urgent(m) || !salesLinkOnly(m))))
    return { rule: "sales" as const };
  if (followUp === true && (messages.length !== 1 || Array.from(messages[0]).length > 240 ||
      !/[?？]/u.test(messages[0]) || markers(messages[0]).length || /mesapay\.co/i.test(messages[0])))
    return { rule: "followup" as const };
  return { messages };
}

export function correction(rule: keyof typeof rules) {
  return "Regenera sólo la respuesta final sin repetir herramientas. " + rules[rule];
}

export function validateReply(value: unknown, approved = "") {
  const result = checkReply(value, approved);
  if (result.messages) return { messages: result.messages };
  return { code: result.rule === "pricing" ? "pricing" as const : "other" as const };
}
