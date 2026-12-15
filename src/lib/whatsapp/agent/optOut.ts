import { createTranslator } from "use-intl/core";
import type { Locale } from "@/i18n/config";

// Una baja no exige otra llamada al modelo ni admite texto libre. La
// confirmación no se reutiliza como mensaje comercial o de seguimiento.
const messages = {
  es: { stop: "Listo, no te volvemos a escribir.",
    handoff: "No te volvemos a escribir por aquí. Una persona del equipo gestionará tu solicitud." },
  en: { stop: "Understood, we won’t contact you again.",
    handoff: "We won’t contact you here again. Someone on the team will handle your request." },
  pt: { stop: "Não vamos mais escrever para você.",
    handoff: "Não vamos mais escrever por aqui. Uma pessoa da equipe vai cuidar da sua solicitação." },
} satisfies Record<Locale, Record<"stop" | "handoff", string>>;

export function optOutConfirmation(last: string, handoff: boolean) {
  const plain = last.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const locale = /\b(nao|mais|escreva|quero sair|apague|remova|voces|por favor parem|contato)\b/.test(plain) ? "pt"
    : /\b(stop|please|remove|contact|unsubscribe|don.t|never|leave me|opt out|delete|no more)\b/.test(plain) ? "en" : "es";
  const t = createTranslator({ locale, messages: messages[locale] });
  return t(handoff ? "handoff" : "stop");
}

export function isConfirmation(text: string) {
  return Object.values(messages).some(m => m.stop === text || m.handoff === text);
}
