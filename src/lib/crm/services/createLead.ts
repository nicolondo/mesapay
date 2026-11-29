import { dataSources } from "../leadOrigin";
import { assignmentError } from "./leadFilter";
import { NextResponse } from "next/server";
import { unitNamesSchema } from "./leadFields";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";
import { normalizePhone } from "../phone";
import { normalizeLeadName } from "../dupes";

const contactSchema = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().max(40).optional(),
  email: z.string().email().optional().or(z.literal("")),
  role: z.string().max(100).optional(),
});

export const createLeadSchema = z.object({
  name: z.string().min(1).max(300),
  countryCode: z.string().length(2).toUpperCase().optional(),
  cityId: z.string().optional(),
  address: z.string().max(400).optional(),
  zone: z.string().max(200).optional(),
  businessType: z.string().max(200).optional(),
  priority: z.enum(["a", "b", "c"]).optional(),
  dataSource: z.enum(dataSources).optional(),
  source: z.string().max(100).optional(),
  planProposed: z.string().max(100).optional(),
  unitsCount: z.number().int().positive().optional(),
  unitNames: unitNamesSchema,
  notes: z.string().max(5000).optional(),
  contact: contactSchema.optional(),
  assignedToUserId: z.string().optional(),
});

export async function createLead(
  tx: Prisma.TransactionClient,
  ctx: CrmContext,
  input: unknown,
  createdVia: "manual" | "mcp",
  duplicates: "skip" | "only" | "prevent",
) {
  const parsed = createLeadSchema.safeParse(input);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const body = parsed.data;

  // Determine country.
  let countryCode: string;
  if (ctx.countryCode) {
    // comercial/gerente with a country: forced server-side.
    countryCode = ctx.countryCode;
  } else if (body.countryCode) {
    countryCode = body.countryCode;
  } else {
    return NextResponse.json({ error: "missing_country" }, { status: 400 });
  }

  // Determine assignedTo.
  const error = assignmentError(ctx, ctx.userId, body.assignedToUserId);
  if (error) return NextResponse.json({ error }, { status: 403 });
  const assignedToUserId = body.assignedToUserId || ctx.userId;

  // Normalize contact phone.
  let normalizedPhone: string | null = null;
  if (body.contact?.phone) {
    normalizedPhone = normalizePhone(body.contact.phone, countryCode);
  }

  // Duplicate check mode: return potential dupes without creating.
  if (duplicates !== "skip") {
    const normalized = normalizeLeadName(body.name);
    const scopeFilter: Prisma.CrmLeadWhereInput =
      ctx.visibleUserIds !== null
        ? { assignedToUserId: { in: ctx.visibleUserIds } }
        : {};

    // Name-based dupes: fetch and filter by normalized name.
    const nameCandidates = await tx.crmLead.findMany({
      where: {
        ...scopeFilter,
        name: {
          contains: normalized.split(" ")[0] ?? body.name,
          mode: "insensitive",
        },
      },
      take: 20,
      select: { id: true, name: true, countryCode: true, stage: true },
    });
    const nameDupes = nameCandidates.filter(
      (l) => normalizeLeadName(l.name) === normalized,
    );

    // Phone-based dupes.
    const phoneDupes = normalizedPhone
      ? await tx.crmLead.findMany({
          where: {
            ...scopeFilter,
            contacts: { some: { phone: normalizedPhone } },
          },
          take: 5,
          select: { id: true, name: true, countryCode: true, stage: true },
        })
      : [];

    const seen = new Set<string>();
    const dupes = [...nameDupes, ...phoneDupes].filter((l) => {
      if (seen.has(l.id)) return false;
      seen.add(l.id);
      return true;
    });

    if (dupes.length || duplicates === "only")
      return NextResponse.json({ dupes: dupes.slice(0, 5) });
  }

  // Auto-count rule: when unitNames provided and non-empty, override unitsCount.
  const resolvedUnitNames = body.unitNames ?? [];
  const resolvedUnitsCount =
    resolvedUnitNames.length > 0
      ? resolvedUnitNames.length
      : (body.unitsCount ?? null);

  // Create the lead (+ optional contact) in a transaction.
  const lead = await tx.crmLead.create({
    data: {
      name: body.name,
      countryCode,
      cityId: body.cityId ?? null,
      address: body.address ?? null,
      zone: body.zone ?? null,
      businessType: body.businessType ?? null,
      priority: body.priority ?? "b",
      createdVia,
      dataSource: body.dataSource ?? "other",
      source: body.source ?? null,
      planProposed: body.planProposed ?? null,
      unitsCount: resolvedUnitsCount,
      unitNames: resolvedUnitNames,
      notes: body.notes ?? null,
      assignedToUserId,
      createdByUserId: ctx.userId,
    },
  });

  if (body.contact) {
    await tx.crmContact.create({
      data: {
        leadId: lead.id,
        name: body.contact.name,
        phone: normalizedPhone,
        email: body.contact.email || null,
        role: body.contact.role ?? null,
        isPrimary: true,
      },
    });
  }

  return NextResponse.json({ lead }, { status: 201 });
}
