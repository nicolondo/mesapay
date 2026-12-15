import { editLead } from "@/lib/crm/services/editLead";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";
import { loadLeadDetail } from "@/lib/crm/leadDetail";
import { recordAuditEvent, type RecordAuditArgs } from "@/lib/auditLog";
import { deleteLeadLockingChats } from "@/lib/crm/deleteWithWhatsapp";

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
  // Misma forma que la página de la ficha (src/lib/crm/leadDetail.ts): la
  // pantalla se revalida sola por acá cuando vuelve a abrirse.
  const detail = await loadLeadDetail(db, id, ctx.visibleUserIds);
  if (!detail) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { lead, contacts, activities, appointments } = detail;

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
  // Its WhatsApp chats are locked first (same lock order as WhatsApp).
  await deleteLeadLockingChats(id);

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
