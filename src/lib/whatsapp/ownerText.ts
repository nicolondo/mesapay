import { createTranslator } from "use-intl/core";
import { defaultLocale, isLocale, type Locale } from "@/i18n/config";

// El proceso no tiene cookie. El dueño puede elegir el idioma de las
// actividades persistidas y los avisos sin cambiar el del cliente.
const messages = {
  es: {
    session: "Conversación por WhatsApp: {count, plural, one {# mensaje} other {# mensajes}}",
    failedReply: "No pude responder. Revisa la conversación de WhatsApp.",
    escalation: "Hay una conversación de WhatsApp que requiere atención.",
  },
  en: {
    session: "WhatsApp conversation: {count, plural, one {# message} other {# messages}}",
    failedReply: "I couldn’t reply. Please check the WhatsApp conversation.",
    escalation: "A WhatsApp conversation needs your attention.",
  },
  pt: {
    session: "Conversa pelo WhatsApp: {count, plural, one {# mensagem} other {# mensagens}}",
    failedReply: "Não consegui responder. Confira a conversa no WhatsApp.",
    escalation: "Uma conversa do WhatsApp precisa da sua atenção.",
  },
} satisfies Record<Locale, Record<"session" | "escalation" | "failedReply", string>>;

const locale = isLocale(process.env.WHATSAPP_OWNER_LOCALE) ? process.env.WHATSAPP_OWNER_LOCALE : defaultLocale;
export const ownerText = createTranslator({ locale, messages: messages[locale] });
