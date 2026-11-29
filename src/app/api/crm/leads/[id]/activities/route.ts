import { addActivity } from "@/lib/crm/services/addActivity";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";

// ── POST /api/crm/leads/[id]/activities ─────────────────────────────────────

async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  const input = await req.json().catch(() => null);
  return db.$transaction(tx => addActivity(tx, ctx, id, input));
}

export const POST = secureApi(POSTHandler);
