import { leadTextFilter } from "@/lib/crm/services/leadFilter";
import { originFilter, parseLeadOrigin } from "@/lib/crm/leadOrigin";
import { leadScope } from "@/lib/crm/scope";
import { createLead } from "@/lib/crm/services/createLead";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";
import type { Prisma, CrmStage } from "@prisma/client";

// ── GET /api/crm/leads ──────────────────────────────────────────────────────

const ALL_STAGES: CrmStage[] = [
  "nuevo",
  "contactado",
  "demo_agendada",
  "demo_realizada",
  "propuesta_enviada",
  "negociacion",
  "ganado",
  "perdido",
];

async function GETHandler(req: Request) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { searchParams } = new URL(req.url);
  const stage = searchParams.get("stage") as CrmStage | null;
  const q = searchParams.get("q") ?? "";
  const assignedTo = searchParams.get("assignedTo") ?? "";
  const cursor = searchParams.get("cursor") ?? undefined;
  const includeCounts = searchParams.get("counts") === "1";

  // Build the where clause.
  const origin = parseLeadOrigin(searchParams.get("origin"));
  const countsWhere: Prisma.CrmLeadWhereInput = { ...leadScope(ctx), ...leadTextFilter(q), ...originFilter(origin) };

  // assignedTo filter: must be within visible scope.
  if (assignedTo) {
    if (
      ctx.visibleUserIds !== null &&
      !ctx.visibleUserIds.includes(assignedTo)
    ) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    countsWhere.assignedToUserId = assignedTo;
  }

  const leads = await db.crmLead.findMany({
    where: { ...countsWhere, ...(stage ? { stage } : {}) },
    take: 30,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    orderBy: [
      { lastActivityAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
    ],
    select: {
      id: true,
      name: true,
      countryCode: true,
      stage: true,
      priority: true,
      createdVia: true,
      dataSource: true,
      lastActivityAt: true,
      nextActionAt: true,
      createdAt: true,
      unitsCount: true,
      unitNames: true,
      city: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, email: true } },
      contacts: {
        where: { isPrimary: true },
        select: { id: true, name: true, phone: true, email: true },
        take: 1,
      },
    },
  });

  const nextCursor =
    leads.length === 30 ? leads[leads.length - 1].id : undefined;

  if (!includeCounts) {
    return NextResponse.json({ leads, nextCursor });
  }

  // counts=1: compute stage counts for the current scope+assignedTo (ignoring
  // the stage filter so counts reflect all stages for the current view).

  const stageGroups = await db.crmLead.groupBy({
    by: ["stage"],
    where: countsWhere,
    _count: { stage: true },
  });

  const stageCounts: Record<string, number> = {};
  for (const row of stageGroups) {
    stageCounts[row.stage] = row._count.stage;
  }
  for (const s of ALL_STAGES) {
    stageCounts[s] ??= 0;
  }
  const total = Object.values(stageCounts).reduce((a, b) => a + b, 0);

  return NextResponse.json({ leads, nextCursor, stageCounts: { total, ...stageCounts } });
}

// ── POST /api/crm/leads ─────────────────────────────────────────────────────

async function POSTHandler(req: Request) {
  const ctx = await getCrmContext();
  if (!ctx) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const input = await req.json().catch(() => null);
  return db.$transaction(tx => createLead(tx, ctx, input, "manual", new URL(req.url).searchParams.get("checkDupes") === "1" ? "only" : "skip"));
}

export const GET = secureApi(GETHandler);

export const POST = secureApi(POSTHandler);
