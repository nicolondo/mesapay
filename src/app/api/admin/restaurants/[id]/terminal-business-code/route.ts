import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { businessCodeProblem, maskBusinessCode } from "@/lib/payments/businessCode";
import { recordAuditEvent } from "@/lib/auditLog";

const schema = z.object({
  businessCode: z
    .string()
    .trim()
    .max(64)
    .nullable()
    .transform((v) => (v ? v : null)),
});

/**
 * Platform-admin override for a restaurant's Cloud Terminal business code
 * (Llave Privada Card Present). Same validation as the operator route; never
 * returns the full secret — only `{ ok, masked }`.
 */
async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user || session.user.role !== "platform_admin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const { id } = await params;
  const rest = await db.restaurant.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      kushkiMerchantId: true,
      kushkiPublicKey: true,
      cloudTerminalBusinessCode: true,
    },
  });
  if (!rest) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const code = parsed.data.businessCode;
  if (code) {
    const problem = businessCodeProblem(code, rest);
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }
  }

  const hadCode = !!rest.cloudTerminalBusinessCode?.trim();

  await db.restaurant.update({
    where: { id },
    data: { cloudTerminalBusinessCode: code },
  });

  await recordAuditEvent({
    kind: "restaurant.terminal_business_code.update",
    restaurantId: id,
    target: { type: "restaurant", id },
    summary: code
      ? `Cambió la llave del datáfono del comercio "${rest.name}"`
      : `Borró la llave del datáfono del comercio "${rest.name}"`,
    diff: {
      before: { configured: hadCode },
      after: { configured: !!code },
    },
  });

  return NextResponse.json(
    { ok: true, masked: maskBusinessCode(code) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const POST = secureApi(POSTHandler);