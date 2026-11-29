import { describe, expect, it, vi, beforeEach } from "vitest";
import { crmTools } from "./tools";
import { leadScope } from "../scope";

const { tx } = vi.hoisted(() => ({
  tx: {
    crmLead: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    crmContact: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    crmActivity: { create: vi.fn() },
    crmAppointment: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    auditEvent: { create: vi.fn() },
  },
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: { $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) },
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
};
const tools = crmTools(actor);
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
    ["crear_prospecto", { name: "Demo" }, tx.crmLead.create],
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
          diff: { clientId: actor.clientId, tool: name },
        }),
      });
    },
  );

  it("requires a reason to lose a lead", async () => {
    await expect(
      tools.get("cambiar_etapa")!.execute({ id, stage: "perdido" }),
    ).rejects.toThrow("invalid_operation");
    expect(tx.crmLead.update).not.toHaveBeenCalled();
  });
  it("returns a duplicate warning before writing", async () => {
    tx.crmLead.findMany.mockResolvedValue([{ id, name: "Demo" }]);
    expect(
      await tools.get("crear_prospecto")!.execute({ name: "Demo" }),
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
