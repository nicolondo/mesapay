import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";
import { normalizePhone } from "../phone";
import { leadScope } from "../scope";

export const addContactSchema = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().max(40).optional(),
  email: z.string().email().optional().or(z.literal("")),
  role: z.string().max(100).optional(),
  isPrimary: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
});

export async function addContact(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  id: string,
  input: unknown,
) {
  const lead = await tx.crmLead.findFirst({ where: { id, ...leadScope(ctx) } });
  if (!lead) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = addContactSchema.safeParse(input);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const body = parsed.data;
  const countryCode = ctx.countryCode ?? lead.countryCode;
  const phone = body.phone ? normalizePhone(body.phone, countryCode) : null;

  const isPrimary = body.isPrimary ?? false;

  // If this is primary, unset all other primaries.
  if (isPrimary) {
    await tx.crmContact.updateMany({
      where: { leadId: id },
      data: { isPrimary: false },
    });
  }
  const contact = await tx.crmContact.create({
    data: {
      leadId: id,
      name: body.name,
      phone,
      email: body.email || null,
      role: body.role ?? null,
      isPrimary,
      notes: body.notes ?? null,
    },
  });

  return NextResponse.json({ contact }, { status: 201 });
}
