import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";
import { leadScope } from "../scope";

export const addActivitySchema = z.object({
  type: z.enum(["note", "call", "whatsapp", "visit"]),
  content: z.string().max(5000).optional(),
  nextActionAt: z.string().datetime().optional(),
});
export const logActivitySchema = addActivitySchema.extend({
  type: z.enum(["note", "call", "whatsapp", "visit", "email"]),
});

export async function addActivity(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  id: string,
  input: unknown,
  allowEmail = false,
) {
  const lead = await tx.crmLead.findFirst({ where: { id, ...leadScope(ctx) } });
  if (!lead) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = (allowEmail ? logActivitySchema : addActivitySchema).safeParse(
    input,
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const { type, content, nextActionAt } = parsed.data;
  const now = new Date();

  const activity = await tx.crmActivity.create({
    data: {
      leadId: id,
      userId: ctx.userId,
      type,
      content: content ?? "",
    },
  });

  // Update lead.lastActivityAt (and optionally nextActionAt).
  await tx.crmLead.update({
    where: { id },
    data: {
      lastActivityAt: now,
      ...(nextActionAt !== undefined
        ? { nextActionAt: new Date(nextActionAt) }
        : {}),
    },
  });

  return NextResponse.json({ activity }, { status: 201 });
}
