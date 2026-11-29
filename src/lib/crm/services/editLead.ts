import { dataSources } from "../leadOrigin";
import { assignmentError } from "./leadFilter";
import { NextResponse } from "next/server";
import { unitNamesSchema } from "./leadFields";
import { z } from "zod";
import type { Prisma, CrmStage } from "@prisma/client";
import type { CrmContext } from "../access";
import type { ObserveChanges } from "./changes";
type Reassignment = {
  kind: "crm.lead.reassign";
  summary: string;
  diff: {
    before: { assignedToUserId: string };
    after: { assignedToUserId: string };
  };
};
import { leadScope } from "../scope";

// R2: "ganado" is only reachable via /convert; exclude it from direct PATCH.
const VALID_STAGES: CrmStage[] = [
  "nuevo",
  "contactado",
  "demo_agendada",
  "demo_realizada",
  "propuesta_enviada",
  "negociacion",
  "perdido",
];

export const editLeadSchema = z.object({
  name: z.string().min(1).max(300).optional(),
  cityId: z.string().nullable().optional(),
  address: z.string().max(400).nullable().optional(),
  zone: z.string().max(200).nullable().optional(),
  businessType: z.string().max(200).nullable().optional(),
  priority: z.enum(["a", "b", "c"]).optional(),
  dataSource: z.enum(dataSources).optional(),
  source: z.string().max(100).nullable().optional(),
  planProposed: z.string().max(100).nullable().optional(),
  unitsCount: z.number().int().positive().nullable().optional(),
  unitNames: unitNamesSchema,
  notes: z.string().max(5000).nullable().optional(),
  stage: z.enum(VALID_STAGES as [CrmStage, ...CrmStage[]]).optional(),
  lostReason: z.string().max(500).optional(),
  nextActionAt: z.string().datetime().nullable().optional(),
  assignedToUserId: z.string().optional(),
});

export async function editLead(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  id: string,
  input: unknown,
  onReassign?: (event: Reassignment) => void | Promise<void>,
  observe?: ObserveChanges,
) {
  const lead = await tx.crmLead.findFirst({ where: { id, ...leadScope(ctx) } });
  if (!lead) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = editLeadSchema.safeParse(input);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const body = parsed.data;

  // Stage change validation.
  if (body.stage === "perdido") {
    // R6: Require lostReason whenever stage is/becomes perdido without one already set.
    if (!body.lostReason && !lead.lostReason) {
      return NextResponse.json(
        { error: "lostReason_required" },
        { status: 400 },
      );
    }
  }

  // Reassign check: only gerente (within team) or admin.
  const error = assignmentError(
    ctx,
    lead.assignedToUserId,
    body.assignedToUserId,
  );
  if (error) return NextResponse.json({ error }, { status: 403 });
  const assignedToUserId = body.assignedToUserId || lead.assignedToUserId;

  const now = new Date();

  // Build update data.
  const updateData: Record<string, unknown> = {};
  if (body.name !== undefined) updateData.name = body.name;
  if (body.cityId !== undefined) updateData.cityId = body.cityId;
  if (body.address !== undefined) updateData.address = body.address;
  if (body.zone !== undefined) updateData.zone = body.zone;
  if (body.businessType !== undefined)
    updateData.businessType = body.businessType;
  if (body.priority !== undefined) updateData.priority = body.priority;
  if (body.dataSource !== undefined) updateData.dataSource = body.dataSource;
  if (body.source !== undefined) updateData.source = body.source;
  if (body.planProposed !== undefined)
    updateData.planProposed = body.planProposed;
  if (body.unitNames !== undefined) {
    // When unitNames is provided apply auto-count rule:
    // non-empty list → override unitsCount; empty list → leave unitsCount as separately provided.
    updateData.unitNames = body.unitNames;
    if (body.unitNames.length > 0) {
      updateData.unitsCount = body.unitNames.length;
    } else if (body.unitsCount !== undefined) {
      // Empty list + explicit unitsCount in same request → honour the explicit value.
      updateData.unitsCount = body.unitsCount;
    }
    // Empty list without explicit unitsCount → leave unitsCount untouched (don't set it).
  } else if (body.unitsCount !== undefined) {
    // No unitNames in request → honour manual unitsCount as before.
    updateData.unitsCount = body.unitsCount;
  }
  if (body.notes !== undefined) updateData.notes = body.notes;
  if (body.stage !== undefined) updateData.stage = body.stage;
  if (body.lostReason !== undefined) updateData.lostReason = body.lostReason;
  if (body.nextActionAt !== undefined)
    updateData.nextActionAt = body.nextActionAt
      ? new Date(body.nextActionAt)
      : null;
  if (assignedToUserId !== lead.assignedToUserId)
    updateData.assignedToUserId = assignedToUserId;

  // If stage changed, record a stage_change activity and bump lastActivityAt.
  const stageChanged = body.stage && body.stage !== lead.stage;
  if (stageChanged) {
    updateData.lastActivityAt = now;
  }

  observe?.(lead, updateData);
  await tx.crmLead.update({ where: { id }, data: updateData });

  if (stageChanged) {
    await tx.crmActivity.create({
      data: {
        leadId: id,
        userId: ctx.userId,
        type: "stage_change",
        content: `etapa: ${lead.stage} → ${body.stage!}`,
        meta: { from: lead.stage, to: body.stage },
      },
    });
  }

  // Audit reassign.
  if (onReassign && assignedToUserId !== lead.assignedToUserId) {
    await onReassign({
      kind: "crm.lead.reassign",
      summary: `Reasignó lead "${lead.name}" (${id}) → usuario ${assignedToUserId}`,
      diff: {
        before: { assignedToUserId: lead.assignedToUserId },
        after: { assignedToUserId },
      },
    });
  }

  return NextResponse.json({ ok: true });
}
