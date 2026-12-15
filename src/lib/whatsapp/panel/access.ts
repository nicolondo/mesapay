import { db } from "@/lib/db";

// El buzón es del platform_admin que vinculó WhatsApp. Antes de que exista
// un dueño, cualquier platform_admin puede abrir el panel para vincularlo.
export function canAccessPanel(input: { role: string | null | undefined; userId: string | null | undefined; ownerUserId: string | null }) {
  if (!input.userId || input.role !== "platform_admin") return false;
  return input.ownerUserId === null || input.ownerUserId === input.userId;
}

export async function panelOwnerId(): Promise<string | null> {
  // Lectura sin crear la fila: la navegación no debe escribir.
  const row = await db.waConnection.findUnique({ where: { id: "platform" }, select: { ownerUserId: true } });
  return row?.ownerUserId ?? null;
}

export async function hasPanelAccess(role: string | null | undefined, userId: string | null | undefined) {
  if (role !== "platform_admin" || !userId) return false;
  return canAccessPanel({ role, userId, ownerUserId: await panelOwnerId() });
}
