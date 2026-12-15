import { editContact } from "@/lib/crm/services/editContact";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";
import { deleteContactLockingChats } from "@/lib/crm/deleteWithWhatsapp";

// ── Helper: resolve contact + scope check ────────────────────────────────────

async function getContactInScope(
  contactId: string,
  visibleUserIds: string[] | null,
) {
  const contact = await db.crmContact.findUnique({
    where: { id: contactId },
    include: {
      lead: { select: { id: true, assignedToUserId: true, countryCode: true } },
    },
  });
  if (!contact) return null;
  if (
    visibleUserIds !== null &&
    !visibleUserIds.includes(contact.lead.assignedToUserId)
  ) {
    return null;
  }
  return contact;
}

// ── PATCH /api/crm/contacts/[id] ─────────────────────────────────────────────

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  const input = await req.json().catch(() => null);
  return db.$transaction(tx => editContact(tx, ctx, id, input));
}

// ── DELETE /api/crm/contacts/[id] ────────────────────────────────────────────

async function DELETEHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { id } = await params;
  const contact = await getContactInScope(id, ctx.visibleUserIds);
  if (!contact) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Its WhatsApp chats are locked first (same lock order as WhatsApp).
  await deleteContactLockingChats(id);
  return NextResponse.json({ ok: true });
}

export const PATCH = secureApi(PATCHHandler);

export const DELETE = secureApi(DELETEHandler);
