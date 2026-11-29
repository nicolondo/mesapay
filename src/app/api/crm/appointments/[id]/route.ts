import { editAppointment } from "@/lib/crm/services/editAppointment";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";

export const dynamic = "force-dynamic";

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  const input = await req.json().catch(() => null);
  return db.$transaction(tx => editAppointment(tx, ctx, id, input, false));
}

export const PATCH = secureApi(PATCHHandler);
