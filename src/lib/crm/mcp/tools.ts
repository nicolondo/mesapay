import type { Locale } from "@/i18n/config";
import type { ObserveChanges } from "../services/changes";
import { isDeepStrictEqual } from "node:util";
import type english from "../../../../messages/crm-mcp/en.json";
type ToolCopy = typeof english;
import { leadOrigin, leadOrigins, originFilter } from "../leadOrigin";
import { leadTextFilter } from "../services/leadFilter";
import { z } from "zod";
import { CrmStage, type Prisma } from "@prisma/client";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { db } from "@/lib/db";
import type { CrmContext } from "../access";
import { leadScope } from "../scope";
import { createLead, createLeadSchema } from "../services/createLead";
import { editLead, editLeadSchema } from "../services/editLead";
import { addContact, addContactSchema } from "../services/addContact";
import { editContact, editContactSchema } from "../services/editContact";
import { addActivity, logActivitySchema } from "../services/addActivity";
import {
  createAppointment,
  createAppointmentSchema,
} from "../services/createAppointment";
import {
  editAppointment,
  editAppointmentSchema,
} from "../services/editAppointment";

type Actor = {
  ctx: CrmContext;
  email: string;
  clientId: string;
  grantId: string;
  locale: Locale;
};
type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(128);
const page = {
  offset: z.number().int().min(0).max(1000000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
};
const stage = z.nativeEnum(CrmStage);
const due = z.enum(["vencida", "hoy"]);
function dueFilter(value: z.infer<typeof due>) {
  // Bogotá (UTC-5) throughout the year, as in the MESAPAY admin panel.
  const start = new Date(
    Math.floor((Date.now() - 5 * 3600000) / 86400000) * 86400000 + 5 * 3600000,
  );
  return value === "vencida"
    ? { lt: start }
    : { gte: start, lt: new Date(start.getTime() + 86400000) };
}

async function writeWithRetry<T>(action: (tx: Tx) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(action, { isolationLevel: "Serializable" });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : undefined;
      if (attempt >= 2 || (code !== "P2034" && code !== "40001")) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 10 * (attempt + 1) + Math.random() * 20),
      );
    }
  }
}

export function crmTools(actor: Actor, copy: ToolCopy) {
  const { ctx } = actor;
  const scope = leadScope(ctx);
  const users =
    ctx.visibleUserIds === null ? {} : { id: { in: ctx.visibleUserIds } };
  const appointmentScope =
    ctx.visibleUserIds === null ? {} : { userId: { in: ctx.visibleUserIds } };
  const tools = new Map<
    string,
    {
      description: string;
      schema: z.ZodObject;
      write: boolean;
      execute: (input: unknown) => Promise<unknown>;
    }
  >();
  function register<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    write: boolean,
    action: (
      tx: Tx,
      input: z.output<S>,
      observe: ObserveChanges,
    ) => Promise<unknown>,
  ) {
    tools.set(name, {
      description,
      schema,
      write,
      async execute(input) {
        console.info("[crm-mcp] tool", {
          grantId: actor.grantId,
          userId: ctx.userId,
          tool: name,
        });
        const parsed = schema.strict().safeParse(input);
        if (!parsed.success) throw new Error("invalid_arguments");
        const inputData = parsed.data as z.output<S>;
        if (!write) return action(db, inputData, () => {});
        return writeWithRetry(async (tx) => {
          let changedFields: string[] | undefined;
          const result = await action(tx, inputData, (before, updates) => {
            changedFields = Object.keys(updates).filter(
              (key) => !isDeepStrictEqual(before[key], updates[key]),
            );
          });
          if (!(result instanceof Response)) return result;
          const data = await result.json();
          if (!result.ok)
            throw new Error(
              result.status === 404 ? "not_found" : "invalid_operation",
            );
          if (!data.dupes) {
            const created =
              data.lead ?? data.contact ?? data.activity ?? data.appointment;
            const resourceId = created?.id ?? parsed.data.id;
            // Keep the full created lead until crm_legacy_mcp_origin is retired.
            // A partial select can omit createdVia, which marks this as a new writer in diff.fields.
            const fields = (
              changedFields ?? Object.keys(created ?? parsed.data)
            ).filter(
              (key) =>
                !["id", "createdAt", "updatedAt"].includes(key) &&
                (key !== "lastActivityAt" || key in parsed.data),
            );

            await tx.auditEvent.create({
              data: {
                actorUserId: ctx.userId,
                actorEmail: actor.email,
                actorRole: ctx.role,
                kind: "crm.mcp.write",
                summary: name,
                targetType: "crm",
                targetId: resourceId,
                diff: {
                  clientId: actor.clientId,
                  tool: name,
                  resourceId,
                  fields,
                },
              },
            });
          }
          return data;
        });
      },
    });
  }
  register(
    "resumen_embudo",
    copy.tools.resumen_embudo,
    z.object({}),
    false,
    async (tx) => {
      const [groups, vencidas, hoy] = await Promise.all([
        tx.crmLead.groupBy({ by: ["stage"], where: scope, _count: true }),
        tx.crmLead.count({
          where: { ...scope, nextActionAt: dueFilter("vencida") },
        }),
        tx.crmLead.count({
          where: { ...scope, nextActionAt: dueFilter("hoy") },
        }),
      ]);
      return {
        etapas: Object.fromEntries(
          Object.values(CrmStage).map((s) => [
            s,
            groups.find((g) => g.stage === s)?._count ?? 0,
          ]),
        ),
        vencidas,
        hoy,
      };
    },
  );
  register(
    "buscar_prospectos",
    copy.tools.buscar_prospectos,
    z.object({
      ...page,
      texto: z.string().max(200).optional(),
      etapa: stage.optional(),
      prioridad: z.enum(["a", "b", "c"]).optional(),
      pais: z.string().length(2).optional(),
      ciudadId: id.optional(),
      asignadoId: id.optional(),
      proximaAccion: due.optional(),
      origen: z.enum(leadOrigins).optional(),
    }),
    false,
    async (tx, p) => {
      const leads = await tx.crmLead.findMany({
        where: {
          AND: [
            scope,
            {
              stage: p.etapa,
              priority: p.prioridad,
              countryCode: p.pais,
              cityId: p.ciudadId,
              assignedToUserId: p.asignadoId,
              nextActionAt: p.proximaAccion
                ? dueFilter(p.proximaAccion)
                : undefined,
              ...leadTextFilter(p.texto),
              ...originFilter(p.origen),
            },
          ],
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        skip: p.offset,
        take: p.limit,
        select: {
          id: true,
          name: true,
          countryCode: true,
          stage: true,
          priority: true,
          nextActionAt: true,
          assignedToUserId: true,
          createdVia: true,
          dataSource: true,
        },
      });
      return leads.map(lead => ({ ...lead, origen: leadOrigin(lead) }));
    },
  );
  register(
    "ver_prospecto",
    copy.tools.ver_prospecto,
    z.object({ id, ...page }),
    false,
    async (tx, p) => {
      const window = { skip: p.offset, take: p.limit };
      const row = await tx.crmLead.findFirst({
        where: { id: p.id, ...scope },
        include: {
          contacts: { ...window, orderBy: { id: "asc" } },
          activities: {
            ...window,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          },
          appointments: {
            ...window,
            where: appointmentScope,
            orderBy: [{ startsAt: "desc" }, { id: "asc" }],
          },
        },
      });
      if (!row) throw new Error("not_found");
      return { ...row, origen: leadOrigin(row) };
    },
  );
  register(
    "listar_citas",
    copy.tools.listar_citas,
    z.object({ desde: z.iso.datetime(), hasta: z.iso.datetime(), ...page }),
    false,
    async (tx, p) =>
      tx.crmAppointment.findMany({
        where: {
          lead: scope,
          ...appointmentScope,
          startsAt: { gte: p.desde, lte: p.hasta },
        },
        skip: p.offset,
        take: p.limit,
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      }),
  );
  register(
    "listar_equipo",
    copy.tools.listar_equipo,
    z.object(page),
    false,
    async (tx, p) =>
      tx.user.findMany({
        where: {
          ...users,
          disabledAt: null,
          role: { in: ["gerente_comercial", "comercial"] },
        },
        select: { id: true, name: true, countryCode: true },
        orderBy: { id: "asc" },
        skip: p.offset,
        take: p.limit,
      }),
  );
  register(
    "listar_catalogos",
    copy.tools.listar_catalogos,
    z.object({ ...page, pais: z.string().length(2).optional() }),
    false,
    async (tx, p) => ({
      etapas: Object.values(CrmStage),
      paises: await tx.crmCountry.findMany({
        where: { enabled: true, code: ctx.countryCode ?? undefined },
        select: { code: true, name: true },
        orderBy: { code: "asc" },
        skip: p.offset,
        take: p.limit,
      }),
      ciudades: p.pais
        ? await tx.crmCity.findMany({
            where: {
              countryCode: p.pais,
              country: { enabled: true, code: ctx.countryCode ?? undefined },
            },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
            skip: p.offset,
            take: p.limit,
          })
        : [],
    }),
  );

  async function references(
    tx: Tx,
    p: { assignedToUserId?: string; cityId?: string | null },
    country?: string,
  ) {
    if (
      p.assignedToUserId &&
      p.assignedToUserId !== ctx.userId &&
      !(await tx.user.findFirst({
        where: {
          AND: [
            users,
            {
              id: p.assignedToUserId,
              disabledAt: null,
              role: { in: ["comercial", "gerente_comercial"] },
            },
          ],
        },
        select: { id: true },
      }))
    )
      throw new Error("not_found");
    if (
      p.cityId &&
      !(await tx.crmCity.findFirst({
        where: {
          id: p.cityId,
          countryCode: ctx.countryCode ?? country,
          country: { enabled: true },
        },
        select: { id: true },
      }))
    )
      throw new Error("not_found");
  }
  register(
    "crear_prospecto",
    copy.tools.crear_prospecto,
    createLeadSchema.required({ dataSource: true }),
    true,
    async (tx, p) => {
      await references(tx, p, p.countryCode);
      return createLead(tx, ctx, p, "mcp", "prevent");
    },
  );
  register(
    "editar_prospecto",
    copy.tools.editar_prospecto,
    editLeadSchema.omit({ stage: true, lostReason: true }).extend({ id }),
    true,
    async (tx, p, observe) => {
      if (p.cityId) {
        const lead = await tx.crmLead.findFirst({
          where: { ...scope, id: p.id },
          select: { countryCode: true },
        });
        if (!lead) throw new Error("not_found");
        await references(tx, p, lead.countryCode);
      } else await references(tx, p);
      return editLead(
        tx,
        ctx,
        p.id,
        p,
        async (event) => {
          await tx.auditEvent.create({
            data: {
              actorUserId: ctx.userId,
              actorEmail: actor.email,
              actorRole: ctx.role,
              kind: event.kind,
              // The web summary includes the prospect name. Keep it out of the audit.
              summary: event.kind,
              targetType: "crm_lead",
              targetId: p.id,
              diff: {
                ...event.diff,
                clientId: actor.clientId,
                grantId: actor.grantId,
              },
            },
          });
        },
        observe,
      );
    },
  );
  register(
    "cambiar_etapa",
    copy.tools.cambiar_etapa,
    z.object({
      id,
      stage: editLeadSchema.shape.stage.unwrap(),
      lostReason: z.string().trim().min(1).max(500).optional(),
    }),
    true,
    async (tx, p, observe) => {
      if (p.stage === "perdido" && !p.lostReason)
        throw new Error("invalid_operation");
      return editLead(tx, ctx, p.id, p, undefined, observe);
    },
  );
  register(
    "agregar_contacto",
    copy.tools.agregar_contacto,
    addContactSchema.extend({ id }),
    true,
    (tx, p) => addContact(tx, ctx, p.id, p),
  );
  register(
    "editar_contacto",
    copy.tools.editar_contacto,
    editContactSchema.extend({ id }),
    true,
    (tx, p, observe) => editContact(tx, ctx, p.id, p, observe),
  );
  register(
    "registrar_actividad",
    copy.tools.registrar_actividad,
    logActivitySchema.extend({ id }),
    true,
    (tx, p) => addActivity(tx, ctx, p.id, p, true),
  );
  register(
    "crear_cita",
    copy.tools.crear_cita,
    createAppointmentSchema,
    true,
    (tx, p) => {
      if (p.endsAt && new Date(p.endsAt) <= new Date(p.startsAt))
        throw new Error("invalid_arguments");
      return createAppointment(tx, ctx, p);
    },
  );
  register(
    "reagendar_cita",
    copy.tools.reagendar_cita,
    editAppointmentSchema
      .pick({ startsAt: true, endsAt: true })
      .required()
      .extend({ id }),
    true,
    (tx, p, observe) => {
      if (new Date(p.endsAt) <= new Date(p.startsAt))
        throw new Error("invalid_arguments");
      return editAppointment(
        tx,
        ctx,
        p.id,
        { ...p, status: "scheduled" },
        true,
        observe,
      );
    },
  );
  for (const [name, description, status] of [
    ["cancelar_cita", copy.tools.cancelar_cita, "cancelled"],
    ["completar_cita", copy.tools.completar_cita, "done"],
  ]) {
    register(name, description, z.object({ id }), true, (tx, p, observe) =>
      editAppointment(tx, ctx, p.id, { status }, true, observe),
    );
  }
  return tools;
}

export async function crmServer(actor: Actor) {
  const copy: ToolCopy = (
    await import(`../../../../messages/crm-mcp/${actor.locale}.json`)
  ).default;
  const tools = crmTools(actor, copy);
  const server = new Server(
    { name: "mesapay-crm", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions: copy.instructions },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Array.from(tools, ([name, t]) => ({
      name,
      description: t.description,
      inputSchema: {
        ...z.toJSONSchema(t.schema, { io: "input" }),
        type: "object" as const,
      },
      annotations: { readOnlyHint: !t.write },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const tool = tools.get(req.params.name);
      if (!tool) throw new Error("unknown_tool");
      const result = await tool.execute(req.params.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const known = [
        "unknown_tool",
        "not_found",
        "invalid_operation",
        "invalid_arguments",
      ];
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              error instanceof Error && known.includes(error.message)
                ? error.message
                : "operation_failed",
          },
        ],
      };
    }
  });
  return server;
}
