import { needsFirstPassword } from "@/lib/dinerPassword";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { createDinerSession } from "@/lib/dinerSession";
import { requireTenantDiner } from "@/lib/dinerTenant";

const schema = z.object({
  currentPassword: z.string().max(200).optional(),
  newPassword: z.string().min(8).max(120),
});

/**
 * POST /api/tenant/[slug]/diner/password — cambio de contraseña del
 * comensal en ese comercio.
 *
 * Al cambiar la clave se revocan TODAS las sesiones y se abre una nueva
 * para este dispositivo. Es la promesa que un JWT eterno no puede cumplir:
 * "cambié la contraseña" tiene que sacar de la cuenta al celular que se
 * perdió, no solo pedir una clave nueva la próxima vez.
 */
async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const ctx = await requireTenantDiner(slug);
  if (!ctx) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const diner = await db.diner.findUnique({
    where: { id: ctx.diner.id, restaurantId: ctx.restaurantId },
    select: { id: true, restaurantId: true, passwordHash: true },
  });
  if (!diner) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { currentPassword } = parsed.data;
  if (!needsFirstPassword(diner.passwordHash) &&
      (!currentPassword || !await bcrypt.compare(currentPassword, diner.passwordHash))) {
    return NextResponse.json({ error: "wrong_password" }, { status: 400 });
  }

  // Mismo mecanismo de hashing que el resto del repo.
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 10);
  // Dos sesiones no pueden definir la primera clave a la vez.
  const updated = await db.$transaction(async tx => {
    const result = await tx.diner.updateMany({
      where: {
        id: diner.id, restaurantId: ctx.restaurantId, disabledAt: null, passwordHash: diner.passwordHash,
        sessions: { some: { id: ctx.diner.sessionId, revokedAt: null } },
      },
      data: { passwordHash },
    });
    if (!result.count) return false;
    await tx.dinerSession.updateMany({
      where: { dinerId: diner.id, revokedAt: null }, data: { revokedAt: new Date() },
    });
    return true;
  });
  if (!updated) {
    return NextResponse.json({ error: "wrong_password" }, { status: 400 });
  }

  if (!await createDinerSession({ ...diner, passwordHash }, req.headers.get("user-agent"))) {
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  return NextResponse.json({ ok: true });
}

export const POST = secureApi(POSTHandler);
