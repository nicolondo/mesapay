import type { ObserveChanges } from "./changes";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";
import { leadScope } from "../scope";

export const editAppointmentSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  startsAt: z.string().datetime().optional(),
  endsAt: z.string().datetime().optional(),
  notes: z.string().optional(),
  status: z.enum(["scheduled", "done", "cancelled"]).optional(),
});

export async function editAppointment(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  id: string,
  input: unknown,
  checkLead = true,
  observe?: ObserveChanges,
) {
  // Verify appointment belongs to a user in scope.
  const existing = await tx.crmAppointment.findFirst({
    where: {
      id,
      ...(checkLead ? { lead: leadScope(ctx) } : {}),
      ...(ctx.visibleUserIds !== null
        ? { userId: { in: ctx.visibleUserIds } }
        : {}),
    },
    select: observe ? undefined : { id: true },
  });
  if (!existing) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const body = input;
  const parsed = editAppointmentSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const data = parsed.data;

  const updates = {
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.startsAt !== undefined
      ? { startsAt: new Date(data.startsAt) }
      : {}),
    ...(data.endsAt !== undefined ? { endsAt: new Date(data.endsAt) } : {}),
    ...(data.notes !== undefined ? { notes: data.notes } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
  };
  observe?.(existing, updates);
  const updated = await tx.crmAppointment.update({
    where: { id },
    data: updates,
  });
  return NextResponse.json({ appointment: updated });
}
