import type { Prisma } from "@prisma/client";
import type { CrmContext } from "../access";

export function leadTextFilter(query?: string): Prisma.CrmLeadWhereInput {
  const term = query?.trim();
  if (!term) return {};
  const phone = term.replace(/\D/g, "");
  return {
    OR: [
      { name: { contains: term, mode: "insensitive" } },
      { contacts: { some: { name: { contains: term, mode: "insensitive" } } } },
      ...(phone.length >= 3
        ? [{ contacts: { some: { phone: { contains: phone } } } }]
        : []),
    ],
  };
}

export function assignmentError(
  ctx: CrmContext,
  current: string,
  requested?: string,
) {
  if (!requested || requested === current || ctx.role === "platform_admin")
    return null;
  if (ctx.role !== "gerente_comercial") return "cannot_reassign";
  return ctx.visibleUserIds?.includes(requested)
    ? null
    : "assignee_not_in_scope";
}
