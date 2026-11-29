import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";

export const createAppointmentSchema = z.object({
  leadId: z.string().min(1),
  title: z.string().min(1).max(200),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime().optional(),
  notes: z.string().optional(),
});

export async function createAppointment(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  input: unknown,
) {
  const body = input;
  const parsed = createAppointmentSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const { leadId, title, startsAt, endsAt, notes } = parsed.data;

  // Verify lead is within scope.
  const lead = await tx.crmLead.findFirst({
    where: {
      id: leadId,
      ...(ctx.visibleUserIds !== null
        ? { assignedToUserId: { in: ctx.visibleUserIds } }
        : {}),
    },
    select: { id: true, name: true },
  });
  if (!lead) {
    return NextResponse.json({ error: "lead_not_found" }, { status: 404 });
  }

  // Compute endsAt (default: startsAt + 60min).
  const starts = new Date(startsAt);
  const ends = endsAt
    ? new Date(endsAt)
    : new Date(starts.getTime() + 60 * 60 * 1000);

  // Create appointment + activity in a transaction.
  const [appointment] = await Promise.all([
    tx.crmAppointment.create({
      data: {
        leadId,
        userId: ctx.userId,
        title,
        startsAt: starts,
        endsAt: ends,
        notes,
        status: "scheduled",
      },
    }),
    tx.crmActivity.create({
      data: {
        leadId,
        userId: ctx.userId,
        type: "appointment",
        content: `Cita: ${title} ${starts.toISOString().slice(0, 10)}`,
      },
    }),
    tx.crmLead.update({
      where: { id: leadId },
      data: { lastActivityAt: new Date() },
    }),
  ]);

  return NextResponse.json({ appointment }, { status: 201 });
}
