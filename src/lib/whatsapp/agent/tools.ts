import { discrepancyNote } from "../ownerText";
import { autoNameHash } from "../autoName";
import { phoneVariants } from "../phones";
import type Anthropic from "@anthropic-ai/sdk";
import type { Prisma, WaEscalationCode } from "@prisma/client";
import { z } from "zod";
import { HELP_CONTENT } from "@/content/help/registry";
import { prepareHelpIndex, searchHelp } from "@/lib/help/search";
import { helpPlainText, parseHelpMarkdown } from "@/lib/help/markdown";

// La herramienta no puede atribuir al sistema un escalado decidido por el modelo.
const codes = ["asks_human", "pricing", "complaint", "billing", "unknown_answer", "other"] as const satisfies readonly WaEscalationCode[];
const string = { type: "string" };
const nullable = { anyOf: [string, { type: "null" }] };
function tool(name: string, description: string, properties: Record<string, unknown> = {}): Anthropic.Beta.BetaTool {
  return { name, description, strict: true, input_schema: {
    type: "object", properties, required: Object.keys(properties), additionalProperties: false,
  } };
}

export const tools = [
  tool("ver_ficha", "Consulta exclusivamente los datos comerciales del contacto actual. No los reveles como prueba de identidad."),
  tool("actualizar_ficha", "Registra sólo información que comunicó este cliente. Usa null para conservar cada campo desconocido.", {
    negocio: nullable, ciudad: nullable, tipo: nullable, sedes: { anyOf: [{ type: "integer" }, { type: "null" }] },
    nombre: nullable, cargo: nullable, correo: nullable,
  }),
  tool("avanzar_etapa", "Avanza si hubo contacto o el equipo ya confirmó una cita. Una solicitud de demo no es una cita.", {
    etapa: { type: "string", enum: ["contactado", "demo_agendada"] },
  }),
  tool("registrar_nota", "Deja al dueño una nota comercial breve, sin secretos ni transcripciones.", { nota: string }),
  tool("buscar_en_ayuda", "Consulta las guías de MESAPAY por problema, en español. Si no hay evidencia suficiente escala.", { consulta: string }),
  tool("escalar_al_dueno", "Entrega el caso al equipo con un resumen privado. Incluye en la respuesta final un mensaje de espera.", {
    codigo: { type: "string", enum: codes }, nota: string,
  }),
  tool("no_contactar", "Detiene el contacto y cancela toda automatización si el cliente lo solicita."),
];

function prepareHelp() {
  return prepareHelpIndex(Object.entries(HELP_CONTENT.es).flatMap(([c, category]) => category.articles.map(article => ({
    c, s: article.slug, t: article.title, k: article.keywords.join(" · "), m: article.summary, h: "",
    b: helpPlainText(parseHelpMarkdown(article.body)),
  }))));
}
let help: ReturnType<typeof prepareHelp> | undefined;
const text = (max: number) => z.string().max(max).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u).trim().min(1);
const descriptive = text(60).regex(/^\p{L}[\p{L}\p{M} .,'’&()/\-]*$/u);
const notesPerRun = 3;
const notesPerDay = 6;
const patch = z.strictObject({
  negocio: text(200).nullable(), ciudad: text(150).nullable(), tipo: descriptive.nullable(),
  sedes: z.number().int().positive().max(100000).nullable(), nombre: text(200).nullable(),
  cargo: descriptive.nullable(), correo: z.email().max(254).nullable(),
});
const empty = z.strictObject({});
type Tx = Prisma.TransactionClient;

export async function loadScope(tx: Tx, leadId: string, contactId: string, phone: string) {
  return tx.crmContact.findFirst({ where: { id: contactId, leadId, phone: { in: phoneVariants(phone) } }, select: {
    name: true, role: true, email: true,
    lead: { select: { name: true, countryCode: true, city: { select: { name: true } },
      businessType: true, unitsCount: true, stage: true } },
  } });
}
export type Scope = NonNullable<Awaited<ReturnType<typeof loadScope>>>;
export type Escalation = { codigo: typeof codes[number]; nota: string };

// Preparar efectos, sin escribir hasta validar la respuesta, el dueño, la
// versión y el vínculo CRM en una única transacción. Ningún argumento es id.
export class ToolSession {
  readonly calls: { name: string; ok: boolean }[] = [];
  readonly notes: string[] = [];
  readonly updates: z.infer<typeof patch>[] = [];
  stage?: "contactado" | "demo_agendada";
  escalation?: Escalation;
  optedOut = false;
  constructor(private readonly scope: Scope) {}

  execute(name: string, input: unknown) {
    const known = tools.some(t => t.name === name);
    const result = this.run(name, input);
    const ok = result !== undefined;
    this.calls.push({ name: known ? name : "unknown", ok });
    return { content: JSON.stringify(result ?? { error: "invalid_arguments" }), is_error: !ok };
  }

  private run(name: string, raw: unknown): unknown {
    if (this.optedOut && name !== "escalar_al_dueno") return;
    switch (name) {
      case "ver_ficha": return empty.safeParse(raw).success
        ? { tipo: "datos_del_cliente_sin_verificar", datos: this.scope } : undefined;
      case "actualizar_ficha": {
        const input = patch.safeParse(raw);
        if (!input.success) return;
        this.updates.push(input.data);
        return { ok: true };
      }
      case "avanzar_etapa": {
        const input = z.strictObject({ etapa: z.enum(["contactado", "demo_agendada"]) }).safeParse(raw);
        if (!input.success || !["nuevo", "contactado"].includes(this.scope.lead.stage)) return;
        if (this.stage !== "demo_agendada") this.stage = input.data.etapa;
        return { ok: true };
      }
      case "registrar_nota": {
        const input = z.strictObject({ nota: text(450) }).safeParse(raw);
        if (!input.success || this.notes.length >= notesPerRun) return;
        this.notes.push(input.data.nota);
        return { ok: true };
      }
      case "buscar_en_ayuda": {
        const input = z.strictObject({ consulta: text(180) }).safeParse(raw);
        if (!input.success) return;
        help ??= prepareHelp();
        return searchHelp(help, input.data.consulta, { limit: 3 }).map(({ entry, snippet, partial }) =>
          ({ titulo: entry.t, resumen: entry.m, fragmento: snippet.text, parcial: partial, guia: entry.b.slice(0, 2500) }));
      }
      case "escalar_al_dueno": {
        const input = z.strictObject({ codigo: z.enum(codes), nota: text(500) }).safeParse(raw);
        if (!input.success) return;
        this.escalation = input.data;
        return { ok: true };
      }
      case "no_contactar":
        if (!empty.safeParse(raw).success) return;
        this.optedOut = true;
        return { ok: true };
    }
  }

  async commit(tx: Tx, chatId: string, leadId: string, contactId: string, userId: string, now: Date) {
    // El comercial pudo completar la ficha durante la llamada al modelo.
    // Bloquear y volver a leer también entre parches del mismo turno.
    if (this.updates.length) {
      await tx.$queryRaw`SELECT id FROM "CrmLead" WHERE id = ${leadId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "CrmContact" WHERE id = ${contactId} AND "leadId" = ${leadId} FOR UPDATE`;
    }
    const conflicts = new Set<keyof z.infer<typeof patch>>();
    for (const fields of this.updates) {
      const current = await tx.crmContact.findUniqueOrThrow({ where: { id: contactId, leadId },
        select: { name: true, email: true, role: true, lead: { select: {
          name: true, waAutoNameHash: true, createdVia: true, countryCode: true, city: { select: { name: true } }, businessType: true, unitsCount: true,
        } } },
      });
      const lead = current.lead;
      const provisional = lead.createdVia === "whatsapp" && lead.waAutoNameHash === autoNameHash(lead.name);
      function fill<K extends keyof typeof fields>(key: K, previous: typeof fields[K]) {
        const value = fields[key];
        if (value == null) return;
        if (previous == null || String(previous).trim() === "") return value;
        if (String(value).toLowerCase() !== String(previous).trim().toLowerCase()) conflicts.add(key);
      }
      const cityName = fill("ciudad", lead.city?.name ?? null);
      const city = cityName ? await tx.crmCity.findFirst({
        where: { countryCode: lead.countryCode, name: { equals: cityName, mode: "insensitive" } },
        select: { id: true },
      }) : null;
      if (cityName && !city) conflicts.add("ciudad");
      await tx.crmLead.update({ where: { id: leadId }, data: {
        name: fill("negocio", provisional ? null : lead.name),
        waAutoNameHash: lead.waAutoNameHash && (!provisional || fields.negocio) ? null : undefined,
        cityId: city?.id, businessType: fill("tipo", lead.businessType),
        unitsCount: fill("sedes", lead.unitsCount),
      } });
      await tx.crmContact.update({ where: { id: contactId, leadId }, data: {
        name: fill("nombre", current.name), role: fill("cargo", current.role), email: fill("correo", current.email),
      } });
    }
    if (this.stage) await tx.crmLead.updateMany({
      where: { id: leadId, stage: { in: this.stage === "contactado" ? ["nuevo"] : ["nuevo", "contactado"] } },
      data: { stage: this.stage },
    });
    // El chat sigue bloqueado desde runNext. Reservar la primera plaza
    // para una sola discrepancia con etiquetas internas, nunca valores externos.
    const notes = conflicts.size ? [discrepancyNote(conflicts), ...this.notes] : this.notes;
    if (!notes.length) return;
    const start = new Date(+now - 5 * 3600_000);
    start.setUTCHours(5, 0, 0, 0);
    const used = await tx.crmActivity.count({ where: {
      type: "note", createdAt: { gte: start }, meta: { path: ["waAgentChatId"], equals: chatId },
    } });
    const remaining = Math.min(notesPerRun, notesPerDay - used);
    if (remaining <= 0) return;
    await tx.crmActivity.createMany({ data: notes.slice(0, remaining).map(content => ({
      leadId, userId, type: "note", content, createdAt: now, meta: { waAgentChatId: chatId },
    })) });
    await tx.crmLead.update({ where: { id: leadId }, data: { lastActivityAt: now } });
  }
}
