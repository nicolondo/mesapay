// Mesero scope — resolves which tables a given session can see.
//
// In a restaurant with multiple meseros, each one handles a section
// (e.g. tables 1–10, or non-contiguous 1/3/5). They shouldn't see
// orders / cobros / mesas for tables that aren't theirs — the noise
// distracts them from their own customers.
//
// Storage: `User.assignedTableNumbers Int[]`. Empty array = no scope
// applied = sees everything. Only the `mesero` role honours the
// scope; operator/admin/kitchen/bar/terminal always see the whole
// restaurant.

import { auth } from "@/auth";
import { db } from "@/lib/db";
// El tipo y el filtro puro viven aparte para poder probarlos contra la
// base sin arrastrar next-auth; se re-exportan para no tocar a nadie.
export { meseroTableWhere, type MeseroScope } from "@/lib/tables/meseroTableFilter";
import type { MeseroScope } from "@/lib/tables/meseroTableFilter";


const NO_SCOPE: MeseroScope = {
  scoped: false,
  tableNumbers: null,
  hideManual: false,
};

/**
 * Read the current session and return the scope to apply to queries
 * that surface table-bound data. Safe to call from server components.
 */
export async function getMeseroScope(): Promise<MeseroScope> {
  const session = await auth();
  const role = session?.user?.role;
  const userId = session?.user?.id;
  if (!session?.user || !userId || role !== "mesero") {
    return NO_SCOPE;
  }
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { assignedTableNumbers: true },
  });
  const nums = user?.assignedTableNumbers ?? [];
  if (nums.length === 0) {
    return { scoped: false, tableNumbers: null, hideManual: true };
  }
  return { scoped: true, tableNumbers: nums, hideManual: true };
}

