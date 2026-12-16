import { createTranslator } from "use-intl/core";
import { defaultLocale, isLocale, type Locale } from "@/i18n/config";

// El proceso no tiene cookie. El dueño puede elegir el idioma de las
// actividades persistidas y los avisos sin cambiar el del cliente.
type Field = "negocio" | "ciudad" | "tipo" | "sedes" | "nombre" | "cargo" | "correo";
const messages = {
  es: {
    session: "Conversación por WhatsApp: {count, plural, one {# mensaje} other {# mensajes}}",
    fields: { negocio: "negocio", ciudad: "ciudad", tipo: "tipo de negocio", sedes: "sedes", nombre: "nombre del contacto", cargo: "cargo", correo: "correo" },
    unverified: "Datos sin confirmar. Revisa las diferencias en {values}.",
    budget: "Se agotó el presupuesto diario del agente de WhatsApp.",
    staleInbound: "mensaje sin responder desde hace más de 12 horas",
    failedReply: "No pude responder. Revisa la conversación de WhatsApp.",
    escalation: "Hay una conversación de WhatsApp que requiere atención.",
    salesCold: "Sin respuesta a los contactos de venta por WhatsApp: se detuvieron los mensajes proactivos (lead frío hasta que vuelva a escribir).",
  },
  en: {
    session: "WhatsApp conversation: {count, plural, one {# message} other {# messages}}",
    fields: { negocio: "business", ciudad: "city", tipo: "business type", sedes: "locations", nombre: "contact name", cargo: "role", correo: "email" },
    unverified: "Unconfirmed information. Check the differences in {values}.",
    budget: "The WhatsApp agent has reached its daily budget.",
    staleInbound: "message unanswered for more than 12 hours",
    failedReply: "I couldn’t reply. Please check the WhatsApp conversation.",
    escalation: "A WhatsApp conversation needs your attention.",
    salesCold: "No reply to the WhatsApp sales messages: proactive messages stopped (cold lead until they write again).",
  },
  pt: {
    session: "Conversa pelo WhatsApp: {count, plural, one {# mensagem} other {# mensagens}}",
    fields: { negocio: "empresa", ciudad: "cidade", tipo: "tipo de negócio", sedes: "unidades", nombre: "nome do contato", cargo: "cargo", correo: "e-mail" },
    unverified: "Dados sem confirmação. Confira as diferenças em {values}.",
    budget: "O agente do WhatsApp atingiu o orçamento diário.",
    staleInbound: "mensagem sem resposta há mais de 12 horas",
    failedReply: "Não consegui responder. Confira a conversa no WhatsApp.",
    escalation: "Uma conversa do WhatsApp precisa da sua atenção.",
    salesCold: "Sem resposta às mensagens de venda pelo WhatsApp: as mensagens proativas foram interrompidas (lead frio até voltar a escrever).",
  },
} satisfies Record<Locale, Record<"session" | "escalation" | "salesCold" | "failedReply" | "staleInbound" | "unverified" | "budget", string> & { fields: Record<Field, string> }>;

const locale = isLocale(process.env.WHATSAPP_OWNER_LOCALE) ? process.env.WHATSAPP_OWNER_LOCALE : defaultLocale;
export const ownerText = createTranslator({ locale, messages: messages[locale] });

export function discrepancyNote(fields: Set<Field>) {
  const values = Array.from(fields, key => messages[locale].fields[key]).join(", ");
  return ownerText("unverified", { values });
}
