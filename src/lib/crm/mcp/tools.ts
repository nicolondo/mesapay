import es from "../../../../messages/es.json";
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

type Actor = { ctx: CrmContext; email: string; clientId: string };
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

export function crmTools(actor: Actor) {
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
    action: (tx: Tx, input: z.output<S>) => Promise<unknown>,
  ) {
    tools.set(name, {
      description,
      schema,
      write,
      async execute(input) {
        const parsed = schema.strict().safeParse(input);
        if (!parsed.success) throw new Error("invalid_arguments");
        return db.$transaction(
          async (tx) => {
            const result = await action(tx, parsed.data as z.output<S>);
            if (!(result instanceof Response)) return result;
            const data = await result.json();
            if (!result.ok)
              throw new Error(
                result.status === 404 ? "not_found" : "invalid_operation",
              );
            if (write && !data.dupes) {
              await tx.auditEvent.create({
                data: {
                  actorUserId: ctx.userId,
                  actorEmail: actor.email,
                  actorRole: ctx.role,
                  kind: "crm.mcp.write",
                  summary: name,
                  targetType: "crm",
                  targetId:
                    data.lead?.id ??
                    data.contact?.id ??
                    data.activity?.id ??
                    data.appointment?.id ??
                    (typeof parsed.data.id === "string"
                      ? parsed.data.id
                      : null),
                  diff: { clientId: actor.clientId, tool: name },
                },
              });
            }
            return data;
          },
          { isolationLevel: "Serializable" },
        );
      },
    });
  }
  register(
    "resumen_embudo",
    es.crmConnector.tools.resumen_embudo,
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
    es.crmConnector.tools.buscar_prospectos,
    z.object({
      ...page,
      texto: z.string().max(200).optional(),
      etapa: stage.optional(),
      prioridad: z.enum(["a", "b", "c"]).optional(),
      pais: z.string().length(2).optional(),
      ciudadId: id.optional(),
      asignadoId: id.optional(),
      proximaAccion: due.optional(),
    }),
    false,
    async (tx, p) =>
      tx.crmLead.findMany({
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
        },
      }),
  );
  register(
    "ver_prospecto",
    es.crmConnector.tools.ver_prospecto,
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
      return row;
    },
  );
  register(
    "listar_citas",
    es.crmConnector.tools.listar_citas,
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
    es.crmConnector.tools.listar_equipo,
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
    es.crmConnector.tools.listar_catalogos,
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
    es.crmConnector.tools.crear_prospecto,
    createLeadSchema,
    true,
    async (tx, p) => {
      await references(tx, p, p.countryCode);
      return createLead(tx, ctx, p, "prevent");
    },
  );
  register(
    "editar_prospecto",
    es.crmConnector.tools.editar_prospecto,
    editLeadSchema.omit({ stage: true, lostReason: true }).extend({ id }),
    true,
    async (tx, p) => {
      if (p.cityId) {
        const lead = await tx.crmLead.findFirst({
          where: { ...scope, id: p.id },
          select: { countryCode: true },
        });
        if (!lead) throw new Error("not_found");
        await references(tx, p, lead.countryCode);
      } else await references(tx, p);
      return editLead(tx, ctx, p.id, p);
    },
  );
  register(
    "cambiar_etapa",
    es.crmConnector.tools.cambiar_etapa,
    z.object({
      id,
      stage: editLeadSchema.shape.stage.unwrap(),
      lostReason: z.string().trim().min(1).max(500).optional(),
    }),
    true,
    async (tx, p) => {
      if (p.stage === "perdido" && !p.lostReason)
        throw new Error("invalid_operation");
      return editLead(tx, ctx, p.id, p);
    },
  );
  register(
    "agregar_contacto",
    es.crmConnector.tools.agregar_contacto,
    addContactSchema.extend({ id }),
    true,
    (tx, p) => addContact(tx, ctx, p.id, p),
  );
  register(
    "editar_contacto",
    es.crmConnector.tools.editar_contacto,
    editContactSchema.extend({ id }),
    true,
    (tx, p) => editContact(tx, ctx, p.id, p),
  );
  register(
    "registrar_actividad",
    es.crmConnector.tools.registrar_actividad,
    logActivitySchema.extend({ id }),
    true,
    (tx, p) => addActivity(tx, ctx, p.id, p, true),
  );
  register(
    "crear_cita",
    es.crmConnector.tools.crear_cita,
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
    es.crmConnector.tools.reagendar_cita,
    editAppointmentSchema
      .pick({ startsAt: true, endsAt: true })
      .required()
      .extend({ id }),
    true,
    (tx, p) => {
      if (new Date(p.endsAt) <= new Date(p.startsAt))
        throw new Error("invalid_arguments");
      return editAppointment(tx, ctx, p.id, { ...p, status: "scheduled" });
    },
  );
  for (const [name, description, status] of [
    ["cancelar_cita", es.crmConnector.tools.cancelar_cita, "cancelled"],
    ["completar_cita", es.crmConnector.tools.completar_cita, "done"],
  ]) {
    register(name, description, z.object({ id }), true, (tx, p) =>
      editAppointment(tx, ctx, p.id, { status }),
    );
  }
  return tools;
}

export function crmServer(actor: Actor) {
  const tools = crmTools(actor);
  const server = new Server(
    { name: "mesapay-crm", version: "1.0.0" },
    { capabilities: { tools: {} }, instructions: es.crmConnector.instructions },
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
