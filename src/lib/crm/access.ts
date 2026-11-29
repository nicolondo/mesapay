/**
 * CRM server-side access context helper.
 *
 * Call getCrmContext() at the top of every CRM route.
 * Returns null if the caller has no CRM role → respond 403.
 */
import type { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { crmVisibleUserIds } from "./scope";

export const CRM_ROLES = new Set([
  "comercial",
  "gerente_comercial",
  "platform_admin",
]);

export interface CrmContext {
  userId: string;
  role: string;
  countryCode: string | null; // null for admin (no restriction)
  /** User IDs whose leads are visible. null = no filter (platform_admin). */
  visibleUserIds: string[] | null;
}

/**
 * Authenticates the request and returns CRM scope context.
 * Returns null if:
 *   - Not authenticated.
 *   - User has no CRM role (not comercial / gerente_comercial / platform_admin).
 */
export async function getCrmContext(): Promise<CrmContext | null> {
  const session = await auth();
  return session?.user?.id ? resolveCrmContext(session.user.id) : null;
}

export async function resolveCrmContext(userId: string, client: Prisma.TransactionClient = db): Promise<CrmContext | null> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, countryCode: true, disabledAt: true },
  });
  if (!user || user.disabledAt || !CRM_ROLES.has(user.role)) return null;
  const team = user.role === "gerente_comercial"
    ? await client.user.findMany({ where: { managerId: userId }, select: { id: true } })
    : [];
  return {
    userId, role: user.role, countryCode: user.countryCode,
    visibleUserIds: crmVisibleUserIds(user, team.map(member => member.id)),
  };
}
