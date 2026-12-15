import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi, beforeEach } from "vitest";
import es from "../../../../messages/crm-mcp/es.json";
import { crmServer, crmTools } from "./tools";
import { leadScope } from "../scope";

const { tx } = vi.hoisted(() => ({
  tx: {
    crmLead: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    user: { findFirst: vi.fn(), findMany: vi.fn() },
    crmCountry: { findMany: vi.fn() },
    crmCity: { findMany: vi.fn() },
    crmContact: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    crmActivity: { create: vi.fn() },
    crmAppointment: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditEvent: { create: vi.fn() },
  },
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: { ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) },
}));
const actor = {
  ctx: {
    userId: "seller",
    role: "comercial",
    countryCode: "CO",
    visibleUserIds: ["seller"],
  },
  email: "sales@example.invalid",
  clientId: "client",
  grantId: "grant",
  locale: "es" as const,
};
const tools = crmTools(actor, es);
const id = "subject",
  startsAt = "2026-11-28T12:00:00Z",
  endsAt = "2026-11-28T13:00:00Z";

beforeEach(() => {
  vi.resetAllMocks();
  tx.crmLead.findMany.mockResolvedValue([]);
  tx.crmLead.findFirst.mockResolvedValue({
    id,
    stage: "nuevo",
    assignedToUserId: "seller",
  });
  tx.crmLead.create.mockResolvedValue({ id });
  tx.crmContact.findFirst.mockResolvedValue({
    id,
    leadId: "lead",
    lead: { countryCode: "CO" },
  });
  tx.crmAppointment.findFirst.mockResolvedValue({ id });
});
describe("CRM connector mutations", () => {
  it.each([
    ["crear_prospecto", { name: "Demo", dataSource: "web_research" }, tx.crmLead.create],
    ["editar_prospecto", { id, priority: "a" }, tx.crmLead.update],
    ["cambiar_etapa", { id, stage: "contactado" }, tx.crmActivity.create],
    ["agregar_contacto", { id, name: "Contacto" }, tx.crmContact.create],
    ["editar_contacto", { id, name: "Contacto" }, tx.crmContact.update],
    [
      "registrar_actividad",
      { id, type: "email", content: "Seguimiento" },
      tx.crmActivity.create,
    ],
    [
      "crear_cita",
      { leadId: id, title: "Demo", startsAt },
      tx.crmAppointment.create,
    ],
    ["reagendar_cita", { id, startsAt, endsAt }, tx.crmAppointment.update],
    ["cancelar_cita", { id }, tx.crmAppointment.update],
    ["completar_cita", { id }, tx.crmAppointment.update],
  ] as const)(
    "%s performs the mutation and audits the OAuth client",
    async (name, input, write) => {
      await tools.get(name)!.execute(input);
      expect(write).toHaveBeenCalledOnce();
      expect(tx.auditEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: "seller",
          diff: expect.objectContaining({
            clientId: actor.clientId,
            tool: name,
            fields: expect.any(Array),
          }),
        }),
      });
    },
  );

  it("requires a valid data source and owns the creation channel", async () => {
    const create = tools.get("crear_prospecto")!;
    for (const invalid of [{}, { dataSource: "typo" }, { createdVia: "manual", dataSource: "apollo" }]) {
      await expect(create.execute({ name: "Test", ...invalid })).rejects.toThrow("invalid_arguments");
    }
    expect(tx.crmLead.create).not.toHaveBeenCalled();
    await create.execute({ name: "Test", dataSource: "directory" });
    expect(tx.crmLead.create.mock.lastCall![0].data).toMatchObject({ createdVia: "mcp", dataSource: "directory" });
    await tools.get("editar_prospecto")!.execute({ id, dataSource: "apollo" });
    expect(tx.crmLead.update.mock.lastCall![0].data).toEqual({ dataSource: "apollo" });
    await expect(tools.get("editar_prospecto")!.execute({ id, createdVia: "manual" })).rejects.toThrow("invalid_arguments");
  });

  it("includes the server-set createdVia in the new lead's audit fields", async () => {
    tx.crmLead.create.mockImplementationOnce(({ data }) => ({ id, ...data }));
    await tools.get("crear_prospecto")!.execute({ name: "Demo", dataSource: "web_research" });
    expect(tx.crmLead.create.mock.lastCall![0]).not.toHaveProperty("select");
    expect(tx.auditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: "crm.mcp.write",
        diff: expect.objectContaining({
          tool: "crear_prospecto", resourceId: id, fields: expect.arrayContaining(["createdVia"]),
        }),
      }),
    });
  });

  it("filters within scope and returns origin in search and detail", async () => {
    const row = { id, createdVia: "mcp", dataSource: "apollo" };
    tx.crmLead.findMany.mockResolvedValue([row]);
    tx.crmLead.findFirst.mockResolvedValue(row);
    expect(await tools.get("buscar_prospectos")!.execute({ origen: "apollo" })).toEqual([{ ...row, origen: "apollo" }]);
    expect(tx.crmLead.findMany.mock.lastCall![0].where.AND).toEqual([
      { assignedToUserId: { in: ["seller"] } }, expect.objectContaining({ dataSource: "apollo", createdVia: { in: ["manual", "mcp"] } }),
    ]);
    expect(await tools.get("ver_prospecto")!.execute({ id })).toMatchObject({ ...row, origen: "apollo" });
  });

  it("omits the automatic lastActivityAt timestamp from the stage audit", async () => {
    await tools.get("cambiar_etapa")!.execute({ id, stage: "contactado" });
    expect(
      tx.crmLead.update.mock.calls[0][0].data.lastActivityAt,
    ).toBeInstanceOf(Date);
    expect(tx.auditEvent.create.mock.calls[0][0].data.diff.fields).toEqual([
      "stage",
    ]);
  });

  it("requires a reason to lose a lead", async () => {
    await expect(
      tools.get("cambiar_etapa")!.execute({ id, stage: "perdido" }),
    ).rejects.toThrow("invalid_operation");
    expect(tx.crmLead.update).not.toHaveBeenCalled();
  });
  it("returns a duplicate warning before writing", async () => {
    tx.crmLead.findMany.mockResolvedValue([{ id, name: "Demo" }]);
    expect(
      await tools.get("crear_prospecto")!.execute({ name: "Demo", dataSource: "web_research" }),
    ).toHaveProperty("dupes.0.id", id);
    expect(tx.crmLead.create).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });
  it("applies the same scope to guessed IDs and reads", async () => {
    tx.crmLead.findFirst.mockResolvedValue(null);
    tx.crmContact.findFirst.mockResolvedValue(null);
    tx.crmAppointment.findFirst.mockResolvedValue(null);
    for (const name of [
      "ver_prospecto",
      "editar_prospecto",
      "editar_contacto",
      "cancelar_cita",
    ]) {
      await expect(tools.get(name)!.execute({ id })).rejects.toThrow(
        "not_found",
      );
    }
    const scope = { assignedToUserId: { in: ["seller"] } };
    expect(tx.crmLead.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id, ...scope } }),
    );
    expect(tx.crmContact.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id, lead: scope } }),
    );
    expect(tx.crmAppointment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id, lead: scope, userId: { in: ["seller"] } },
      }),
    );
    expect(leadScope({ visibleUserIds: null })).toEqual({});
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });
});

it("rejects out-of-scope assignees before editing", async () => {
  tx.user.findFirst.mockResolvedValue(null);
  await expect(
    tools.get("editar_prospecto")!.execute({ id, assignedToUserId: "other" }),
  ).rejects.toThrow("not_found");
  expect(tx.user.findFirst.mock.calls[0][0].where.AND[0]).toEqual({
    id: { in: ["seller"] },
  });
  expect(tx.crmLead.update).not.toHaveBeenCalled();
});

it("scopes CRM reads to the grant's team and country", async () => {
  await tools.get("buscar_prospectos")!.execute({ asignadoId: "other" });
  expect(tx.crmLead.findMany.mock.calls[0][0].where.AND[0]).toEqual({
    assignedToUserId: { in: ["seller"] },
  });
  await tools.get("listar_citas")!.execute({ desde: startsAt, hasta: endsAt });
  expect(tx.crmAppointment.findMany.mock.calls[0][0].where).toMatchObject({
    userId: { in: ["seller"] },
    lead: { assignedToUserId: { in: ["seller"] } },
  });
  await tools.get("listar_equipo")!.execute({});
  expect(tx.user.findMany.mock.calls[0][0].where).toMatchObject({
    id: { in: ["seller"] },
    disabledAt: null,
  });
  await tools.get("listar_catalogos")!.execute({ pais: "MX" });
  expect(tx.crmCountry.findMany.mock.calls[0][0].where).toEqual({
    code: "CO",
    enabled: true,
  });
  expect(tx.crmCity.findMany.mock.calls[0][0].where).toEqual({
    countryCode: "MX",
    country: { code: "CO", enabled: true },
  });
});

it("audits before/after assignment and changed keys, omitting note contents", async () => {
  tx.user.findFirst.mockResolvedValue({ id: "other" });
  const adminTools = crmTools(
    {
      ...actor,
      ctx: { ...actor.ctx, role: "platform_admin", visibleUserIds: null },
    },
    es,
  );
  await adminTools
    .get("editar_prospecto")!
    .execute({ id, assignedToUserId: "other", notes: "private" });
  expect(tx.auditEvent.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      kind: "crm.lead.reassign",
      diff: expect.objectContaining({
        before: { assignedToUserId: "seller" },
        after: { assignedToUserId: "other" },
      }),
    }),
  });
  expect(tx.auditEvent.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      kind: "crm.mcp.write",
      diff: expect.objectContaining({
        resourceId: id,
        fields: ["notes", "assignedToUserId"],
      }),
    }),
  });
  expect(JSON.stringify(tx.auditEvent.create.mock.calls)).not.toContain(
    "private",
  );
});

it("retries serialization conflicts only up to three attempts", async () => {
  const conflict = Object.assign(new Error("conflict"), { code: "P2034" });
  tx.crmLead.update.mockRejectedValueOnce(conflict).mockResolvedValue({});
  await tools.get("editar_prospecto")!.execute({ id, priority: "a" });
  expect(tx.crmLead.update).toHaveBeenCalledTimes(2);
  tx.crmLead.update.mockClear().mockRejectedValue(conflict);
  await expect(
    tools.get("editar_prospecto")!.execute({ id, priority: "a" }),
  ).rejects.toThrow("conflict");
  expect(tx.crmLead.update).toHaveBeenCalledTimes(3);
});

it.each(["es", "en", "pt"] as const)(
  "exposes all 16 JSON schemas and instructions in %s via ListTools",
  async (locale) => {
    const server = await crmServer({ ...actor, locale });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      const listed = await client.listTools();
      const copy = (await import(`../../../../messages/crm-mcp/${locale}.json`))
        .default;
      expect(Object.keys(copy).sort()).toEqual(Object.keys(es).sort());
      expect(Object.keys(copy.tools).sort()).toEqual(
        Object.keys(es.tools).sort(),
      );
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        Object.keys(copy.tools).sort(),
      );
      expect(client.getInstructions()).toEqual(expect.stringMatching(/\S/));
      expect(client.getInstructions()).toBe(copy.instructions);
      expect(listed.tools).toHaveLength(16);
      const schema = listed.tools.find(t => t.name === "crear_prospecto")!.inputSchema;
      expect(schema.required).toContain("dataSource");
      expect(schema.properties).not.toHaveProperty("createdVia");
      for (const tool of listed.tools) {
        expect(tool.description).toEqual(expect.stringMatching(/\S/));
        expect(tool.description).toBe(copy.tools[tool.name]);
        expect(tool.inputSchema.type).toBe("object");
      }
    } finally {
      await client.close();
      await server.close();
    }
  },
);
