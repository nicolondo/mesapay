import { beforeEach, describe, expect, it, vi } from "vitest";
import * as csvImport from "./import/route";
import * as leads from "./leads/route";
import * as lead from "./leads/[id]/route";
import * as contacts from "./leads/[id]/contacts/route";
import * as contact from "./contacts/[id]/route";
import * as activities from "./leads/[id]/activities/route";
import * as appointments from "./appointments/route";
import * as appointment from "./appointments/[id]/route";
import type { CrmContext } from "@/lib/crm/access";

const { tx, context, audit } = vi.hoisted(() => ({
  tx: {
    crmLead: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      groupBy: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    crmContact: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    crmActivity: { create: vi.fn() },
    crmAppointment: {
      create: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  },
  context: vi.fn<() => Promise<CrmContext | null>>(),
  audit: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: { ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) },
}));
vi.mock("@/lib/crm/access", () => ({ getCrmContext: context }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: audit }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveContext: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: async () => true }));
const rep = {
  userId: "rep",
  role: "comercial",
  countryCode: "CO",
  visibleUserIds: ["rep"],
};
const id = "lead",
  param = { params: Promise.resolve({ id }) };
const req = (path: string, method = "GET", body?: unknown) =>
  new Request("http://localhost/api/crm/" + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const startsAt = "2026-11-28T13:00:00Z";
beforeEach(() => {
  vi.resetAllMocks();
  context.mockResolvedValue(rep);
  tx.crmLead.findFirst.mockResolvedValue({
    id,
    assignedToUserId: "rep",
    countryCode: "CO",
    stage: "nuevo",
  });
  tx.crmContact.findFirst.mockResolvedValue({
    id: "contact",
    leadId: id,
    lead: { countryCode: "CO" },
  });
  tx.crmAppointment.findFirst.mockResolvedValue({ id: "appointment" });
});
describe("web CRM routes", () => {
  it("assigns the web channel on the server and validates the optional data source", async () => {
    const post = (body: object) => leads.POST(req("leads", "POST", { name: "Demo", ...body }));
    expect((await post({ createdVia: "mcp", dataSource: "apollo" })).status).toBe(201);
    expect(tx.crmLead.create.mock.calls[0][0].data).toMatchObject({ createdVia: "manual", dataSource: "apollo" });
    expect((await post({ dataSource: "unknown" })).status).toBe(400);
    expect((await post({})).status).toBe(201);
    expect(tx.crmLead.create.mock.lastCall![0].data.dataSource).toBe("other");
    await lead.PATCH(req("leads/lead", "PATCH", { createdVia: "import", dataSource: "referral" }), param);
    expect(tx.crmLead.update.mock.lastCall![0].data).toEqual({ dataSource: "referral" });
  });

  it("assigns the import channel even if the CSV contains another channel", async () => {
    tx.crmLead.findMany.mockResolvedValue([]);
    const result = await csvImport.POST(req("import", "POST", { csv: "nombre,createdVia\nDemo,mcp" }));
    expect(await result.json()).toMatchObject({ created: 1 });
    expect(tx.crmLead.create.mock.lastCall![0].data).toMatchObject({ createdVia: "import", source: "csv" });
  });

  it("keeps checkDupes read-only and normalizes the contact phone", async () => {
    tx.crmLead.findMany
      .mockResolvedValueOnce([{ id, name: "Demo" }])
      .mockResolvedValueOnce([]);
    const result = await leads.POST(
      req("leads?checkDupes=1", "POST", {
        name: "Demo",
        contact: { name: "Person", phone: "300 123 4567" },
      }),
    );
    expect(await result.json()).toEqual({ dupes: [{ id, name: "Demo" }] });
    expect(tx.crmLead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assignedToUserId: { in: ["rep"] },
          contacts: { some: { phone: "+573001234567" } },
        },
      }),
    );
    expect(tx.crmLead.create).not.toHaveBeenCalled();
  });
  it("filters rows by stage, counts all visible stages and enforces assignee visibility", async () => {
    tx.crmLead.findMany.mockResolvedValue([]);
    tx.crmLead.groupBy.mockResolvedValue([
      { stage: "nuevo", _count: { stage: 2 } },
    ]);
    const result = await leads.GET(
      req("leads?stage=contactado&counts=1&q=demo&assignedTo=rep&origin=ai_web"),
    );
    expect((await result.json()).stageCounts).toMatchObject({
      total: 2,
      nuevo: 2,
      contactado: 0,
    });
    const where = tx.crmLead.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      stage: "contactado",
      assignedToUserId: "rep",
      OR: expect.any(Array),
      createdVia: "mcp", dataSource: { not: "apollo" },
    });
    expect(tx.crmLead.groupBy.mock.calls[0][0].where).toEqual({
      assignedToUserId: "rep",
      OR: where.OR,
      createdVia: "mcp", dataSource: { not: "apollo" },
    });
    expect((await leads.GET(req("leads?assignedTo=other"))).status).toBe(403);
  });
  it("requires a loss reason and records the previous stage on transition", async () => {
    const change = (body: unknown) =>
      lead.PATCH(req("leads/lead", "PATCH", body), param);
    expect(await (await change({ stage: "perdido" })).json()).toEqual({
      error: "lostReason_required",
    });
    expect(tx.crmLead.update).not.toHaveBeenCalled();
    expect(
      (await change({ stage: "perdido", lostReason: "Budget" })).status,
    ).toBe(200);
    expect(tx.crmActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        leadId: id,
        type: "stage_change",
        meta: { from: "nuevo", to: "perdido" },
      }),
    });
  });
  it.each([
    ["comercial", ["rep"], "other", 403],
    ["gerente_comercial", ["rep", "report"], "other", 403],
    ["gerente_comercial", ["rep", "report"], "report", 200],
    ["platform_admin", null, "other", 200],
  ] as const)(
    "preserves reassignment for %s to %s",
    async (role, visible, assignedToUserId, status) => {
      context.mockResolvedValue({
        ...rep,
        role,
        visibleUserIds: visible ? [...visible] : null,
      });
      const res = await lead.PATCH(
        req("leads/lead", "PATCH", { assignedToUserId }),
        param,
      );
      expect(res.status).toBe(status);
      if (status === 200)
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "crm.lead.reassign",
            diff: {
              before: { assignedToUserId: "rep" },
              after: { assignedToUserId },
            },
          }),
        );
      else expect(tx.crmLead.update).not.toHaveBeenCalled();
    },
  );
  it("validates contacts and clears other primary contacts on creation and editing", async () => {
    const add = (data: unknown) =>
      contacts.POST(req("leads/lead/contacts", "POST", data), param);
    expect((await add({ name: "" })).status).toBe(400);
    expect(
      (await add({ name: "Person", phone: "3001234567", isPrimary: true }))
        .status,
    ).toBe(201);
    expect(tx.crmContact.updateMany).toHaveBeenCalledWith({
      where: { leadId: id },
      data: { isPrimary: false },
    });
    expect(tx.crmContact.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        phone: "+573001234567",
        isPrimary: true,
      }),
    });
    expect(
      (
        await contact.PATCH(
          req("contacts/contact", "PATCH", { isPrimary: true, phone: null }),
          { params: Promise.resolve({ id: "contact" }) },
        )
      ).status,
    ).toBe(200);
    expect(tx.crmContact.updateMany).toHaveBeenCalledWith({
      where: { leadId: id, id: { not: "contact" } },
      data: { isPrimary: false },
    });
    expect(tx.crmContact.update).toHaveBeenCalledWith({
      where: { id: "contact" },
      data: { isPrimary: true, phone: null },
    });
  });
  it("preserves web activity validation and next-action updates", async () => {
    const add = (data: unknown) =>
      activities.POST(req("leads/lead/activities", "POST", data), param);
    expect((await add({ type: "email" })).status).toBe(400);
    expect((await add({ type: "call", nextActionAt: startsAt })).status).toBe(
      201,
    );
    expect(tx.crmLead.update).toHaveBeenCalledWith({
      where: { id },
      data: {
        lastActivityAt: expect.any(Date),
        nextActionAt: new Date(startsAt),
      },
    });
  });
  it("creates a one-hour appointment, logs activity, filters by date and permits a status update", async () => {
    const add = (data: unknown) =>
      appointments.POST(req("appointments", "POST", data));
    expect((await add({ leadId: id, title: "Demo" })).status).toBe(400);
    expect((await add({ leadId: id, title: "Demo", startsAt })).status).toBe(
      201,
    );
    expect(tx.crmAppointment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "rep",
        endsAt: new Date(Date.parse(startsAt) + 3600000),
      }),
    });
    expect(tx.crmActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ leadId: id, type: "appointment" }),
    });
    expect(
      (await appointments.GET(req("appointments?from=" + startsAt))).status,
    ).toBe(200);
    expect(tx.crmAppointment.findMany.mock.calls[0][0].where).toEqual({
      userId: { in: ["rep"] },
      startsAt: { gte: new Date(startsAt) },
    });
    expect(
      (
        await appointment.PATCH(
          req("appointments/apt", "PATCH", { status: "done" }),
          param,
        )
      ).status,
    ).toBe(200);
    expect(tx.crmAppointment.update).toHaveBeenCalledWith({
      where: { id },
      data: { status: "done" },
    });
  });
});
