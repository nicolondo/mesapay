import { createAppointment } from "@/lib/crm/services/createAppointment";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";

export const dynamic = "force-dynamic";

// ── GET /api/crm/appointments?from=ISO&to=ISO ─────────────────────────────
async function GETHandler(req: Request) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const url = new URL(req.url);
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");

  const from = fromParam ? new Date(fromParam) : undefined;
  const to = toParam ? new Date(toParam) : undefined;

  // Build userId filter based on scope.
  const userFilter =
    ctx.visibleUserIds !== null
      ? { userId: { in: ctx.visibleUserIds } }
      : {};

  const startsAtFilter: Record<string, Date> = {};
  if (from) startsAtFilter.gte = from;
  if (to) startsAtFilter.lte = to;

  const appointments = await db.crmAppointment.findMany({
    where: {
      ...userFilter,
      ...(Object.keys(startsAtFilter).length > 0
        ? { startsAt: startsAtFilter }
        : {}),
    },
    orderBy: { startsAt: "asc" },
    select: {
      id: true,
      title: true,
      startsAt: true,
      endsAt: true,
      notes: true,
      status: true,
      remindedAt: true,
      leadId: true,
      userId: true,
      lead: { select: { id: true, name: true } },
      user: { select: { id: true, name: true, email: true } },
    },
  });

  return NextResponse.json({ appointments });
}

// ── POST /api/crm/appointments ────────────────────────────────────────────
async function POSTHandler(req: Request) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const input = await req.json().catch(() => null);
  return db.$transaction(tx => createAppointment(tx, ctx, input));
}

export const GET = secureApi(GETHandler);

export const POST = secureApi(POSTHandler);
