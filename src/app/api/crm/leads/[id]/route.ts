import { editLead } from "@/lib/crm/services/editLead";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";
import { recordAuditEvent, type RecordAuditArgs } from "@/lib/auditLog";

// ── Helper: scope check ──────────────────────────────────────────────────────

async function getLeadInScope(id: string, visibleUserIds: string[] | null) {
  const lead = await db.crmLead.findUnique({ where: { id } });
  if (!lead) return null;
  if (
    visibleUserIds !== null &&
    !visibleUserIds.includes(lead.assignedToUserId)
  ) {
    return null; // not in scope
  }
  return lead;
}

// ── GET /api/crm/leads/[id] ──────────────────────────────────────────────────

async function GETHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { id } = await params;
  const lead = await getLeadInScope(id, ctx.visibleUserIds);
  if (!lead) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const [contacts, activities, appointments] = await Promise.all([
    db.crmContact.findMany({ where: { leadId: id } }),
    db.crmActivity.findMany({
      where: { leadId: id },
      orderBy: { createdAt: "desc" },
      take: 30,
      include: { user: { select: { id: true, name: true, email: true } } },
    }),
    db.crmAppointment.findMany({
      where: { leadId: id, startsAt: { gte: new Date() } },
      orderBy: { startsAt: "asc" },
    }),
  ]);

  return NextResponse.json({ lead, contacts, activities, appointments });
}

// ── PATCH /api/crm/leads/[id] ────────────────────────────────────────────────

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  const input = await req.json().catch(() => null);
  let reassignment: RecordAuditArgs | undefined;
  const response = await db.$transaction(tx => editLead(tx, ctx, id, input, event => { reassignment = event; }));
  if (reassignment) await recordAuditEvent(reassignment);
  return response;
}

// ── DELETE /api/crm/leads/[id] ───────────────────────────────────────────────

async function DELETEHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { id } = await params;
  const lead = await getLeadInScope(id, ctx.visibleUserIds);
  if (!lead) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // Guard: converted leads (restaurantId set) or won leads cannot be deleted.
  if (lead.restaurantId !== null || lead.stage === "ganado") {
    return NextResponse.json({ error: "converted_lead" }, { status: 409 });
  }

  // All children (CrmContact, CrmActivity, CrmAppointment) cascade automatically.
  await db.crmLead.delete({ where: { id } });

  await recordAuditEvent({
    kind: "crm.lead.delete",
    summary: `Eliminó lead "${lead.name}" (${id})`,
    target: { type: "crm_lead", id },
  });

  return NextResponse.json({ ok: true });
}

export const GET = secureApi(GETHandler);

export const PATCH = secureApi(PATCHHandler);

export const DELETE = secureApi(DELETEHandler);
